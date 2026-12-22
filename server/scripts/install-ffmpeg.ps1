# 安装 ffmpeg（BtbN win64-lgpl-shared）到 server/vendor/ffmpeg（HEIC 解码必需）
#
# 背景：sharp 官方预编译不含 HEVC 解码器，必须自带一份 ffmpeg。用 **lgpl-shared** 而不是 full：
#   full 构建 163MB（解压 431MB），当初以为「必须含 libheif」才选它；
#   2026-11-04 实测证伪——lgpl-shared 79MB（解压 190MB）里根本没有 libheif，
#   它靠 FFmpeg **原生 HEIF 解析 + HEVC 解码器**，HEIC 解码 / ffprobe / 视频抽帧三条链路全通。
#   （脚本与目录旧名曾带 full，2026-12-22 清理为 install-ffmpeg.ps1 / vendor/ffmpeg。）
# 二进制只放 vendor，代码 spawn 该路径，不再覆盖 node_modules。
#
# 下载源：固定到 BtbN（FFmpeg 官网下载页推荐的 Windows 构建方）的一个 autobuild 快照，
# 校验该快照的 SHA256；官方直连失败时依次尝试本仓库 GitHub Release 备用镜像与国内可访问的
# GitHub Release 代理。不用 `latest`（每天重建，内容会变，无法做固定校验）。
# FFMPEG_URL 仍可覆盖下载源（用于同一文件的镜像/离线地址），不改变固定版本与校验值。
#
# 用法：powershell -File scripts/install-ffmpeg.ps1
# 也可由 npm postinstall 自动调用。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # server/
$vendor = Join-Path $root 'vendor'
$zip = Join-Path $vendor 'ffmpeg-lgpl-shared.zip'
$unzipDir = Join-Path $vendor 'ffmpeg'

# BtbN/FFmpeg-Builds → FFmpeg-Builds/FFmpeg-Builds（旧仓库名会 301 重定向）
$pinnedUrl = 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-21-12-44/ffmpeg-N-130505-g065ec55e1d-win64-lgpl-shared.zip'
$releaseMirrorUrl = 'https://github.com/isChen0111/icloud-app/releases/download/vendor-binaries/ffmpeg-N-130505-g065ec55e1d-win64-lgpl-shared.zip'
$expectedSha256 = '822ea469593ef11b9c59770042b9663d1612e921cf5364190553648175e5cebc'
$mirrorPrefixes = @('https://gh-proxy.com/', 'https://gh-proxy.org/')

function Find-FfmpegTools {
  if (-not (Test-Path $unzipDir)) { return $null }
  foreach ($ffmpeg in Get-ChildItem $unzipDir -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue) {
    $ffprobe = Join-Path $ffmpeg.DirectoryName 'ffprobe.exe'
    if (Test-Path $ffprobe -PathType Leaf) {
      return [pscustomobject]@{
        FfmpegPath = $ffmpeg.FullName
        FfprobePath = $ffprobe
      }
    }
  }
  return $null
}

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

$existing = Find-FfmpegTools
if ($existing) {
  Write-Host "FFmpeg 和 FFprobe 已存在（跳过下载）：$($existing.FfmpegPath)"
  exit 0
}

if (-not (Test-Path $vendor)) { New-Item -ItemType Directory -Force -Path $vendor | Out-Null }

# 压缩包最小可接受体积（MB）：先挡掉「上次下载中断留下的半截包」，再校验 SHA256。
# 没有这道检查时，半截 zip 会被当成「已有压缩包」永远复用，用户看到的只是
# 「解压后未找到 ffmpeg.exe」——排查起来要翻到解压目录才会发现里面是空的。
$zipMinMB = 60

if (Test-Path $zip) {
  $sizeMB = [math]::Round((Get-Item $zip).Length / 1MB, 1)
  if ((Get-Item $zip).Length -lt ($zipMinMB * 1MB)) {
    Write-Host "[1/2] 已有压缩包只有 $sizeMB MB（应约 80MB），判断为上次下载中断的半截包，删除后重下"
    Remove-Item $zip -Force
  } else {
    $actualSha256 = Get-Sha256Hex $zip
    if ($actualSha256 -eq $expectedSha256) {
      Write-Host "[1/2] 使用已有压缩包（SHA256 校验通过）：$zip（$sizeMB MB）"
    } else {
      Write-Host "[1/2] 已有压缩包 SHA256 与固定版本不一致，删除后重下"
      Remove-Item $zip -Force
    }
  }
}

if (-not (Test-Path $zip)) {
  $sources = @()
  if ($env:FFMPEG_URL) {
    $sources += [pscustomobject]@{ Label = 'FFMPEG_URL'; Url = $env:FFMPEG_URL }
  }
  $sources += [pscustomobject]@{ Label = 'BtbN 官方 Release'; Url = $pinnedUrl }
  $sources += [pscustomobject]@{ Label = '本仓库 Release 备用镜像'; Url = $releaseMirrorUrl }
  foreach ($prefix in $mirrorPrefixes) {
    $sources += [pscustomobject]@{ Label = "GitHub 加速代理 $prefix 官方"; Url = ($prefix + $pinnedUrl) }
    $sources += [pscustomobject]@{ Label = "GitHub 加速代理 $prefix 备用镜像"; Url = ($prefix + $releaseMirrorUrl) }
  }

  $part = "$zip.part"
  $downloaded = $false
  $lastExit = -1

  foreach ($source in $sources) {
    if (Test-Path $part) { Remove-Item $part -Force }
    Write-Host "[1/2] 下载 ffmpeg（lgpl-shared，约 80MB）[$($source.Label)]…"
    # --speed-time/--speed-limit：连接长期低速（<10KB/s 持续 25s）时尽快放弃并换下一个源。
    curl.exe --fail --location --show-error --progress-bar --retry 2 --retry-delay 2 --connect-timeout 15 --speed-time 25 --speed-limit 10240 --max-time 600 --output $part $source.Url
    $lastExit = $LASTEXITCODE
    if ($lastExit -ne 0 -or -not (Test-Path $part)) {
      Write-Host "[1/2] 下载失败（curl exit=$lastExit）：$($source.Label)"
      if (Test-Path $part) { Remove-Item $part -Force }
      continue
    }
    if ((Get-Item $part).Length -lt ($zipMinMB * 1MB)) {
      Write-Host "[1/2] 下载结果过小（不足 $zipMinMB MB），换下一个源：$($source.Label)"
      Remove-Item $part -Force
      continue
    }
    $actualSha256 = Get-Sha256Hex $part
    if ($actualSha256 -ne $expectedSha256) {
      Write-Host "[1/2] SHA256 校验不通过（实际 $actualSha256），已删除，换下一个源：$($source.Label)"
      Remove-Item $part -Force
      $lastExit = -2
      continue
    }
    Move-Item -LiteralPath $part -Destination $zip -Force
    $downloaded = $true
    Write-Host "[1/2] 下载完成并通过 SHA256 校验：$([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB"
    break
  }

  if (-not $downloaded) {
    throw "下载 ffmpeg-lgpl-shared.zip 失败（最后 curl exit=$lastExit，SHA256 不匹配为 -2）。请手动下载固定版本放到 $zip（SHA256 $expectedSha256），或设置 FFMPEG_URL（同一文件的镜像地址）后重跑。"
  }
}

Write-Host '[2/2] 解压到 server/vendor/ffmpeg …'
if (Test-Path $unzipDir) { Remove-Item $unzipDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $unzipDir | Out-Null
# 不用 Expand-Archive：部分 Windows PowerShell 5.1 环境（如 GitHub windows-latest）会报
# “Cannot find an overload for ExtractToDirectory and the argument count: 3”。
# 直接用 .NET ZipFile 的两参数重载，目录已清空，不需要覆盖选项。
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $unzipDir)

$tools = Find-FfmpegTools
if (-not $tools) {
  # 把目录里实际有什么打出来：否则「未找到 exe」这句话对排查毫无帮助（压缩包损坏时目录是空的）
  $top = (Get-ChildItem $unzipDir | Select-Object -First 5 | ForEach-Object { $_.Name }) -join ', '
  throw "解压后未找到同目录的 ffmpeg.exe 和 ffprobe.exe（解压目录内容：$top）。请删掉 $zip 后重跑本脚本。"
}
Write-Host "完成：$($tools.FfmpegPath)（$((Get-Item $tools.FfmpegPath).Length) 字节）"