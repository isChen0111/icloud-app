# 编译 icloudpd 进程守护启动器（Windows Job Object 包装器）
#
# 产物：server/vendor/icloudpd-job-runner.exe（vendor 不入 Git，可随时由本脚本重建）
# 依赖：Windows 自带的 .NET Framework 4.x C# 编译器（csc.exe），不需要 Visual Studio。
# 调用：npm postinstall 自动执行；打包脚本也会调用并在缺少产物时失败。

$ErrorActionPreference = 'Stop'
$serverRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $PSScriptRoot 'icloudpd-job-runner.cs'
$vendor = Join-Path $serverRoot 'vendor'
$target = Join-Path $vendor 'icloudpd-job-runner.exe'

if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
    throw "缺少源码：$source"
}

$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $csc) {
    throw '找不到 .NET Framework 4.x 的 csc.exe，无法编译 icloudpd-job-runner.exe'
}

if (-not (Test-Path -LiteralPath $vendor)) {
    New-Item -ItemType Directory -Force -Path $vendor | Out-Null
}

$tmp = "$target.tmp"
if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }

& $csc /nologo /optimize+ /target:exe /out:$tmp /codepage:65001 /reference:System.dll $source
if ($LASTEXITCODE -ne 0) {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    throw "编译 icloudpd-job-runner 失败（csc exit=$LASTEXITCODE）"
}
Move-Item -LiteralPath $tmp -Destination $target -Force
Write-Host "已编译 icloudpd 进程守护启动器：$target"