<#
.SYNOPSIS
    DSH 系统弹窗 · Windows App SDK 原生发送端 —— 冷构建脚本。

.DESCRIPTION
    构建 native/NativeNotificationSink.csproj，产物写到 native/bin/<Configuration>/。
    - -Clean   先删除 bin/obj，模拟"全新机器上的第一次构建"
    - -Check   构建完跑一次 --selftest（检查 Windows App Runtime / AUMID / 通知开关）
    - -SmokeTest 构建完真实弹一条测试通知（会写 HKCU 的 AUMID 键）

    全部步骤都在普通用户权限下完成：不需要管理员、不需要 MSIX、不写系统级注册表。

.EXAMPLE
    pwsh -File native/build.ps1 -Clean -Check

.EXAMPLE
    pwsh -File native/build.ps1 -SmokeTest
#>
[CmdletBinding()]
param(
    [ValidateSet('Debug', 'Release')]
    [string]$Configuration = 'Release',

    [switch]$Clean,
    [switch]$NoRestore,
    [switch]$Check,
    [switch]$SmokeTest,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$project = Join-Path $root 'NativeNotificationSink.csproj'
$binDir = Join-Path $root "bin\$Configuration"
$exePath = Join-Path $binDir 'DshNotificationSink.exe'

function Write-Step([string]$message) {
    if (-not $Quiet) { Write-Host "==> $message" -ForegroundColor Cyan }
}

function Resolve-DotNet {
    $candidates = @()
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'dotnet\dotnet.exe') }
    $candidates += 'C:\Program Files\dotnet\dotnet.exe'
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }

    $cmd = Get-Command dotnet -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    throw '找不到 dotnet。请安装 .NET SDK 10.0 或更高版本（https://dotnet.microsoft.com/download）。'
}

$dotnet = Resolve-DotNet
Write-Step "dotnet: $dotnet ($(& $dotnet --version))"

if ($Clean) {
    Write-Step "清理 bin/ 与 obj/"
    foreach ($path in @((Join-Path $root 'bin'), (Join-Path $root 'obj'))) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()

if (-not $NoRestore) {
    Write-Step "dotnet restore"
    & $dotnet restore $project
    if ($LASTEXITCODE -ne 0) { throw "dotnet restore 失败（exit=$LASTEXITCODE）" }
}

Write-Step "dotnet build -c $Configuration"
& $dotnet build $project -c $Configuration --no-restore --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet build 失败（exit=$LASTEXITCODE）" }

$sw.Stop()

if (-not (Test-Path -LiteralPath $exePath)) {
    throw "构建完成但找不到产物：$exePath"
}

$files = Get-ChildItem -LiteralPath $binDir -Recurse -File
$totalMb = [math]::Round((($files | Measure-Object -Property Length -Sum).Sum / 1MB), 1)

Write-Host ''
Write-Host "构建成功：$exePath"
Write-Host ("构建耗时：{0:N1}s；产物 {1} 个文件，合计 {2} MB" -f ($sw.Elapsed.TotalSeconds), $files.Count, $totalMb)
Write-Host ''
Write-Host '最大的几个文件：'
$files | Sort-Object Length -Descending | Select-Object -First 6 |
    ForEach-Object { Write-Host ("  {0,-52} {1,8:N0} KB" -f $_.Name, ($_.Length / 1KB)) }

if ($Check) {
    Write-Host ''
    Write-Step '自检（--selftest）'
    & $exePath --selftest
    if ($LASTEXITCODE -ne 0) { throw "--selftest 失败（exit=$LASTEXITCODE）" }
}

if ($SmokeTest) {
    Write-Host ''
    Write-Step '冒烟测试：真实弹出一条通知'
    $request = Join-Path $root 'samples\basic.json'
    & $exePath $request
    if ($LASTEXITCODE -ne 0) { throw "冒烟测试失败（exit=$LASTEXITCODE）" }
    Write-Step '冒烟测试完成：如果没看到横幅，请检查 设置 > 系统 > 通知（以及勿扰模式）'
}
