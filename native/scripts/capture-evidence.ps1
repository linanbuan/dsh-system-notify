<#
.SYNOPSIS
    DSH 系统弹窗 · 通知证据抓取脚本。

.DESCRIPTION
    1) 发送一条测试通知；
    2) 在随后的若干秒里轮询屏幕"通知横幅区域"和顶层窗口，尽量抓到横幅并截图；
    3) 无论如何都会把 AppNotificationManager 的 History 查询结果写成 JSON 证据。

    输出到 native/evidence/ ：
      banner-*.png           截到的横幅区域（抓不到时只有 baseline）
      history-winappsdk.json AppNotificationManager.GetAllAsync() 的原始输出
      history-legacy.json    ToastNotificationManager.History 的原始输出
      capture-summary.json   本次抓取的时间线/窗口/结论

    说明：Windows 的勿扰（Do Not Disturb / 专注助手）和"全屏时静音通知"会自动抑制横幅，
    此时通知只会进入通知中心 —— 用 history JSON 作为证据即可。

.EXAMPLE
    pwsh -File native/scripts/capture-evidence.ps1
#>
[CmdletBinding()]
param(
    [string]$Configuration = 'Release',
    [string]$RequestPath,
    [int]$TimeoutSeconds = 12,
    # 截图默认写到临时目录：屏幕截图往往包含用户自己的桌面内容，不应直接进仓库。
    # 确认横幅截到了、且内容可以公开时，再手工复制到 native/evidence/ 下。
    [string]$ImageDir = (Join-Path $env:TEMP 'dsh-native-sink-evidence')
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nativeDir = Split-Path -Parent $scriptDir
$exe = Join-Path $nativeDir "bin\$Configuration\DshNotificationSink.exe"
$evidence = Join-Path $nativeDir 'evidence'
if (-not (Test-Path -LiteralPath $evidence)) { New-Item -ItemType Directory -Path $evidence | Out-Null }
if (-not (Test-Path -LiteralPath $ImageDir)) { New-Item -ItemType Directory -Path $ImageDir | Out-Null }

if (-not (Test-Path -LiteralPath $exe)) { throw "找不到 $exe，请先运行 native/build.ps1" }
if (-not $RequestPath) { $RequestPath = Join-Path $nativeDir 'samples\basic.json' }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Cap -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
'@

$global:capWindows = [System.Collections.Generic.List[string]]::new()
$callback = [Cap.Win+EnumWindowsProc]{
    param($hWnd, $lParam)
    if ([Cap.Win]::IsWindowVisible($hWnd) -and -not [Cap.Win]::IsIconic($hWnd)) {
        $sb = New-Object System.Text.StringBuilder 256
        [Cap.Win]::GetClassName($hWnd, $sb, 256) | Out-Null
        $cls = $sb.ToString()
        # 只认"通知横幅"相关的窗口：shell 宿主的 XAML 窗口，或类名里带 Toast/Notification。
        # 不能用 CoreWindow —— 输入法、系统设置等一堆 UWP 窗口都是这个类名，会误报。
        if ($cls -notmatch 'Toast|Notification' -and $cls -notmatch 'XamlExplorerHostIslandWindow') { return $true }

        [uint32]$procId = 0
        [Cap.Win]::GetWindowThreadProcessId($hWnd, [ref]$procId) | Out-Null
        $pname = ''
        try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { $pname = '?' }
        if ($pname -notmatch 'ShellExperienceHost|ShellHost|StartMenuExperienceHost|explorer' -and $cls -notmatch 'Toast|Notification') { return $true }

        $sb2 = New-Object System.Text.StringBuilder 512
        [Cap.Win]::GetWindowText($hWnd, $sb2, 512) | Out-Null
        $global:capWindows.Add("class=$cls pid=$procId process=$pname title=$($sb2.ToString())")
    }
    return $true
}

function Get-ShellWindows {
    $global:capWindows.Clear()
    [Cap.Win]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
    return $global:capWindows.ToArray()
}

function Save-BannerShot([string]$path) {
    $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $width = [Math]::Min(760, $screen.Width)
    $height = [Math]::Min(420, $screen.Height)
    $bmp = New-Object System.Drawing.Bitmap($width, $height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($screen.Right - $width, $screen.Bottom - $height, 0, 0, (New-Object System.Drawing.Size($width, $height)))
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
}

$timeline = New-Object System.Collections.Generic.List[string]
$baseline = Join-Path $ImageDir 'banner-00-baseline.png'
Save-BannerShot $baseline
$timeline.Add("$([DateTime]::Now.ToString('O')) baseline saved")

$process = Start-Process -FilePath $exe -ArgumentList @($RequestPath) -PassThru -WindowStyle Hidden
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$index = 1
$bannerFound = $false

while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
    $windows = Get-ShellWindows | Where-Object { $_ -notmatch 'title=\s*$' }
    $shot = Join-Path $ImageDir ("banner-{0:d2}.png" -f $index)
    Save-BannerShot $shot
    $timeline.Add(("{0} frame={1} shellWindows={2}" -f [DateTime]::Now.ToString('HH:mm:ss.fff'), $index, ($windows -join ' | ')))
    if ($windows.Count -gt 0) { $bannerFound = $true }
    $index++
    if ($process.HasExited -and $index -gt 6) { }
    if ($index -gt 24) { break }
}

$historyAppSdk = Join-Path $evidence 'history-winappsdk.json'
$historyLegacy = Join-Path $evidence 'history-legacy.json'
& $exe --history --limit 20 | Set-Content -LiteralPath $historyAppSdk -Encoding utf8
& $exe --history-legacy --limit 20 | Set-Content -LiteralPath $historyLegacy -Encoding utf8

$summary = [ordered]@{
    capturedAt = [DateTime]::Now.ToString('O')
    request = $RequestPath
    exe = $exe
    screen = "$([System.Windows.Forms.SystemInformation]::VirtualScreen)"
    imageDir = $ImageDir.Replace($env:TEMP, '%TEMP%')
    bannerWindowDetected = $bannerFound
    mayHaveBannerShot = ($bannerFound -and (Test-Path -LiteralPath (Join-Path $evidence 'banner-01.png')))
    note = if ($bannerFound) { '检测到 shell/xaml 窗口，请人工确认 banner-*.png 是否包含通知横幅' } else { '未检测到通知横幅窗口：系统可能处于勿扰/全屏静音状态，通知只进入通知中心（见 history-*.json）' }
    timeline = $timeline
}
$summary | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidence 'capture-summary.json') -Encoding utf8

Write-Host "JSON 证据已写入 $evidence"
Write-Host "截图像素写到 $ImageDir（默认不进仓库）"
Write-Host ("横幅窗口检测：{0}" -f $bannerFound)
Get-ChildItem -LiteralPath $evidence -File | Sort-Object Name | ForEach-Object { Write-Host ("  {0,-28} {1,10:N0} B" -f $_.Name, $_.Length) }
