# 安装 ffmpeg（BtbN win64-lgpl-shared）到 server/vendor/ffmpeg-full（HEIC 解码必需）
#
# 背景：sharp 官方预编译不含 HEVC 解码器，必须自带一份 ffmpeg。用 **lgpl-shared** 而不是 full：
#   full 构建 163MB（解压 431MB），当初以为「必须含 libheif」才选它；
#   2026-11-04 实测证伪——lgpl-shared 79MB（解压 190MB）里根本没有 libheif，
#   它靠 FFmpeg **原生 HEIF 解析 + HEVC 解码器**，HEIC 解码 / ffprobe / 视频抽帧三条链路全通。
# 目录名仍叫 ffmpeg-full（config.ffmpegDir 与 .gitignore 都按这个名字，改名收益为零）。
# 二进制只放 vendor，代码 spawn 该路径，不再覆盖 node_modules。
#
# 用法：powershell -File scripts/install-ffmpeg-full.ps1
# 也可由 npm postinstall 自动调用。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # server/
$vendor = Join-Path $root 'vendor'
$zip = Join-Path $vendor 'ffmpeg-lgpl-shared.zip'
$unzipDir = Join-Path $vendor 'ffmpeg-full'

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

$existing = Find-FfmpegTools
if ($existing) {
  Write-Host "FFmpeg 和 FFprobe 已存在（跳过下载）：$($existing.FfmpegPath)"
  exit 0
}

$zipUrl = $env:FFMPEG_FULL_URL
if (-not $zipUrl) {
  $zipUrl = 'https://github.com/isChen0111/icloud-app/releases/download/vendor-binaries/ffmpeg-lgpl-shared.zip'
}
if (-not (Test-Path $vendor)) { New-Item -ItemType Directory -Force -Path $vendor | Out-Null }

# 压缩包最小可接受体积（MB）：用来识别「上次下载中断留下的半截包」。
# 没有这道检查时，半截 zip 会被当成「已有压缩包」永远复用，用户看到的只是
# 「解压后未找到 ffmpeg.exe」——排查起来要翻到解压目录才会发现里面是空的。
$zipMinMB = 60

if (Test-Path $zip) {
  $sizeMB = [math]::Round((Get-Item $zip).Length / 1MB, 1)
  if ((Get-Item $zip).Length -lt ($zipMinMB * 1MB)) {
    Write-Host "[1/2] 已有压缩包只有 $sizeMB MB（应约 80MB），判断为上次下载中断的半截包，删除后重下"
    Remove-Item $zip -Force
  } else {
    Write-Host "[1/2] 使用已有压缩包：$zip（$sizeMB MB）"
  }
}

if (-not (Test-Path $zip)) {
  Write-Host '[1/2] 下载 ffmpeg（lgpl-shared，约 80MB），curl 将显示下载进度…'
  curl.exe --fail --location --show-error --progress-bar --max-time 600 --output $zip $zipUrl
  $exit = $LASTEXITCODE
  if ($exit -ne 0 -or -not (Test-Path $zip) -or (Get-Item $zip).Length -lt ($zipMinMB * 1MB)) {
    if (Test-Path $zip) { Remove-Item $zip -Force }
    throw "下载 ffmpeg-lgpl-shared.zip 失败（curl exit=$exit）。请手动下载 $zipUrl 放到 $zip，或设 FFMPEG_FULL_URL。"
  }
  Write-Host "[1/2] 下载完成：$([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB"
}

Write-Host '[2/2] 解压到 server/vendor/ffmpeg-full …'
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
