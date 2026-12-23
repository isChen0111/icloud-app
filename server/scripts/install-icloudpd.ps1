# 安装 icloudpd exe 到 server/vendor/icloudpd-1.36.2-windows-amd64.exe（P0 照片库同步必需）
#
# 背景：icloudpd 官方 Release 提供免 Python 的 Windows 单文件 exe；
#       与 ffmpeg 一致，二进制只放 vendor，代码 spawn 该路径（config.ts 默认 + ICLOUDPD_EXE 可覆盖）。
# 下载源顺序：ICLOUDPD_URL 覆盖 > icloudpd 官方 GitHub Release > 本仓库 Release 备用镜像 >
#   gh-proxy.com / gh-proxy.org 代理官方与备用镜像地址；每个来源都校验固定大小与 SHA256。
# 已有 exe 也会校验大小与 SHA256，不合格会删除重下，避免把半截/旧文件当成已安装。
#
# 用法：powershell -File scripts/install-icloudpd.ps1
#       也可由 npm postinstall 自动调用。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # server/
$vendor = Join-Path $root 'vendor'
$version = '1.36.2'
$exeName = "icloudpd-$version-windows-amd64.exe"
$exe = Join-Path $vendor $exeName
$pinnedUrl = "https://github.com/icloud-photos-downloader/icloud_photos_downloader/releases/download/v$version/$exeName"
$releaseMirrorUrl = "https://github.com/isChen0111/icloud-app/releases/download/vendor-binaries/$exeName"
$mirrorPrefixes = @('https://gh-proxy.com/', 'https://gh-proxy.org/')
$expectedSize = 22197530
$expectedSha256 = '41a3767accdb72d336faa0ef61c1739fd309c6cd1b0ea0f44ba598df3398349f'

function Get-Sha256Hex([string]$Path) {
  # 不用 Get-FileHash：部分 Windows PowerShell 5.1 环境（如从 npm postinstall 启动时）找不到该 cmdlet
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

function Test-IcloudpdFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  if ((Get-Item -LiteralPath $Path).Length -ne $expectedSize) { return $false }
  return ((Get-Sha256Hex $Path) -eq $expectedSha256)
}

if (Test-Path -LiteralPath $exe) {
  if (Test-IcloudpdFile $exe) {
    Write-Host "icloudpd 已存在（大小与 SHA256 校验通过，跳过下载）：$exe（$([math]::Round((Get-Item -LiteralPath $exe).Length / 1MB, 1)) MB）"
    exit 0
  }
  Write-Host "已存在的 icloudpd 大小或 SHA256 与固定版本不一致，删除后重下：$exe"
  Remove-Item -LiteralPath $exe -Force
}

if (-not (Test-Path $vendor)) { New-Item -ItemType Directory -Force -Path $vendor | Out-Null }

$sources = @()
if ($env:ICLOUDPD_URL) {
  $sources += [pscustomobject]@{ Label = 'ICLOUDPD_URL'; Url = $env:ICLOUDPD_URL }
}
$sources += [pscustomobject]@{ Label = 'icloudpd 官方 Release'; Url = $pinnedUrl }
$sources += [pscustomobject]@{ Label = '本仓库 Release 备用镜像'; Url = $releaseMirrorUrl }
foreach ($prefix in $mirrorPrefixes) {
  $sources += [pscustomobject]@{ Label = "GitHub 加速代理 $prefix 官方"; Url = ($prefix + $pinnedUrl) }
  $sources += [pscustomobject]@{ Label = "GitHub 加速代理 $prefix 备用镜像"; Url = ($prefix + $releaseMirrorUrl) }
}

$part = "$exe.part"
$downloaded = $false
$lastExit = -1

foreach ($source in $sources) {
  if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
  Write-Host "[1/1] 下载 icloudpd exe（约 21MB）[$($source.Label)]…"
  curl.exe --fail --location --show-error --progress-bar --retry 2 --retry-delay 2 --connect-timeout 15 --speed-time 25 --speed-limit 10240 --max-time 600 --output $part $source.Url
  $lastExit = $LASTEXITCODE
  if ($lastExit -ne 0 -or -not (Test-Path -LiteralPath $part)) {
    Write-Host "下载失败（curl exit=$lastExit）：$($source.Label)"
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
    continue
  }
  $actualSize = (Get-Item -LiteralPath $part).Length
  if ($actualSize -ne $expectedSize) {
    Write-Host "文件大小不符（实际 $actualSize，应为 $expectedSize），换下一个源：$($source.Label)"
    Remove-Item -LiteralPath $part -Force
    continue
  }
  $actualSha256 = Get-Sha256Hex $part
  if ($actualSha256 -ne $expectedSha256) {
    Write-Host "SHA256 校验不通过（实际 $actualSha256），已删除，换下一个源：$($source.Label)"
    Remove-Item -LiteralPath $part -Force
    $lastExit = -2
    continue
  }
  Move-Item -LiteralPath $part -Destination $exe -Force
  $downloaded = $true
  Write-Host "下载完成并通过 SHA256 校验：$exe（$([math]::Round((Get-Item -LiteralPath $exe).Length / 1MB, 1)) MB）"
  break
}

if (-not $downloaded) {
  throw "下载 icloudpd 失败（最后 curl exit=$lastExit，大小不符或 SHA256 不匹配为 -2）。请手动下载固定版本放到 $exe（大小 $expectedSize，SHA256 $expectedSha256），或设置 ICLOUDPD_URL（同一文件的镜像地址）后重跑。"
}