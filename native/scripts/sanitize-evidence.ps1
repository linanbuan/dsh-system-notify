<#
.SYNOPSIS
    把 native/evidence/ 里证据 JSON 中的本机绝对路径替换成占位符，避免个人信息进仓库。

.DESCRIPTION
    证据 JSON 由 --selftest / --history / export-notification-db.py 生成，会带有本机的
    可执行文件路径、用户目录、Windows 通知数据库路径。提交前跑一次这个脚本做归一化：
      <repo>         仓库根目录（含中文目录名）
      %USERPROFILE%  当前用户目录（含 JSON 里被转义的 \\ 形式、以及 8.3 短名形式）
      %TEMP%         临时目录

.EXAMPLE
    pwsh -File native/scripts/sanitize-evidence.ps1
#>
[CmdletBinding()]
param(
    [string]$EvidenceDir
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nativeDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent $nativeDir

if (-not $EvidenceDir) { $EvidenceDir = Join-Path $nativeDir 'evidence' }
if (-not (Test-Path -LiteralPath $EvidenceDir)) { throw "找不到证据目录：$EvidenceDir" }

$userProfile = $env:USERPROFILE
$userTemp = $env:TEMP

# JSON 里反斜杠是转义的，所以同一段路径有"原样"和"双反斜杠"两种写法，都要替。
function Get-Escaped([string]$value) {
    if (-not $value) { return '' }
    return $value.Replace('\', '\\')
}

$replacements = New-Object System.Collections.Generic.List[object]
function Add-Replacement([string]$from, [string]$to) {
    if (-not [string]::IsNullOrEmpty($from)) {
        $replacements.Add([pscustomobject]@{ From = $from; To = $to })
        $escaped = Get-Escaped $from
        if ($escaped -ne $from) { $replacements.Add([pscustomobject]@{ From = $escaped; To = $to }) }
    }
}

Add-Replacement $repoRoot '<repo>'
Add-Replacement $userProfile '%USERPROFILE%'
Add-Replacement $userTemp '%TEMP%'

$genericPatterns = @(
    @{ Pattern = '[A-Za-z]:\\\\Users\\\\[^\\"''\s]+'; To = '%USERPROFILE%' }
)

foreach ($file in (Get-ChildItem -LiteralPath $EvidenceDir -Filter *.json -File)) {
    $text = [System.IO.File]::ReadAllText($file.FullName)
    $original = $text

    foreach ($pair in $replacements) {
        if ($pair.From) { $text = $text.Replace($pair.From, $pair.To) }
    }

    foreach ($rule in $genericPatterns) {
        $text = [System.Text.RegularExpressions.Regex]::Replace($text, $rule.Pattern, $rule.To)
    }

    if ($text -ne $original) {
        [System.IO.File]::WriteAllText($file.FullName, $text, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host ("sanitized {0}" -f $file.Name)
    } else {
        Write-Host ("unchanged {0}" -f $file.Name)
    }
}
