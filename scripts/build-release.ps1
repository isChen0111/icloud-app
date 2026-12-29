# 一键打「绿色离线包」（2026-12-16，绿色包第 2 步）
#
# 用法（在仓库任意位置）：
#   pwsh scripts/build-release.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/build-release.ps1
#
# 产出：release\iCloudPhoto-v<版本>-win-x64.zip（约 400–600MB）及同名 .sha256 校验文件
# 解压后双击「启动.bat」即可用，目标机器不需要装 Node、不需要敲 npm 命令。
#
# 包里有什么：
#   iCloudPhoto\
#   ├─ 使用说明.md / README.md / LICENSE / THIRD-PARTY-NOTICES.md ← 给人看的说明与许可
#   ├─ 启动.bat / 重置管理员密码.bat / pick-data-dir.ps1 / run-server.ps1 ← 双击入口、离线重置密码、首次选数据目录、带日志落盘的启动器
#   ├─ node.exe                        ← 便携版 Node（官方 zip 里的单文件）
#   ├─ web\dist\                       ← 前端构建产物
#   └─ server\
#      ├─ dist\                        ← tsc 编译后的后端 JS（摆脱 tsx）
#      ├─ node_modules\                ← 只含正式依赖（从开发机拷来后 npm prune --omit=dev）
#      ├─ vendor\                      ← ffmpeg + icloudpd + icloudpd-job-runner（构建机已有/现编译，直接拷）
#      └─ package.json / package-lock.json（去掉 postinstall，安装时不再联网下载二进制）
#
# 构建机需要：Node 26 LTS（>=26.0.0）、server\vendor 里已有两份二进制、两端 node_modules 已装好（npm install）。
# 这个过程只读源码、只写 release\ 与 server\dist\，不改任何源文件。

param(
    [string]$OutDir = '',
    [string]$NodeVersion = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $root 'release' }
$OutDir = [IO.Path]::GetFullPath($OutDir)

function Step([string]$msg) { Write-Host "`n▸ $msg" -ForegroundColor Cyan }
function Info([string]$msg) { Write-Host "  $msg" }
function Fail([string]$msg) { Write-Host "`n✗ $msg" -ForegroundColor Red; exit 1 }

function Invoke-Checked {
    param([string]$File, [string[]]$Arguments, [string]$Cwd)
    Push-Location $Cwd
    try {
        & $File @Arguments
        if ($LASTEXITCODE -ne 0) { Fail "$File $($Arguments -join ' ') 失败（exit=$LASTEXITCODE）" }
    } finally {
        Pop-Location
    }
}

# ---------------------------------------------------------------- 0. 版本与前置检查
$pkg = Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $pkg.version
if (-not $NodeVersion) {
    $v = (& node -v).Trim()
    if ($v -notmatch '^v(\d+)\.(\d+)\.(\d+)') { Fail '找不到 node 命令，请先装 Node 26 LTS（>=26.0.0）' }
    if ([int]$Matches[1] -lt 26) { Fail "打包需要 Node 26 LTS（>=26.0.0），当前是 $v" }
    $NodeVersion = $v.TrimStart('v')
}
Info "版本：$version    便携 Node：v$NodeVersion    win-x64"

$serverDir = Join-Path $root 'server'
$webDir = Join-Path $root 'web'
$vendorDir = Join-Path $serverDir 'vendor'
$ffmpegDir = Join-Path $vendorDir 'ffmpeg'
# 自动识别唯一的 icloudpd-<版本>-windows-amd64.exe，避免升级版本时打包脚本漏改；
# 若同时存在多个版本（旧 exe 没删），直接报错让维护者清理，避免把过期二进制打进包里。
$icloudpdCandidates = @(Get-ChildItem -LiteralPath $vendorDir -Filter 'icloudpd-*-windows-amd64.exe' -File -ErrorAction SilentlyContinue)
if ($icloudpdCandidates.Count -eq 0) {
    Fail "缺少 $vendorDir\icloudpd-*-windows-amd64.exe。先在有网的机器上装好依赖（server 目录跑 npm install 会触发 postinstall 下载），再来打包。"
}
if ($icloudpdCandidates.Count -gt 1) {
    Fail "server\vendor 里同时存在多个 icloudpd：$($icloudpdCandidates.Name -join ', ')。删除旧版本 exe，只保留当前固定版本后再打包。"
}
$icloudpd = $icloudpdCandidates[0].FullName
$jobRunner = Join-Path $vendorDir 'icloudpd-job-runner.exe'

foreach ($need in @($ffmpegDir, $icloudpd)) {
    if (-not (Test-Path -LiteralPath $need)) {
        Fail "缺少 $need。先在有网的机器上装好依赖（server 目录跑 npm install 会触发 postinstall 下载），再来打包。"
    }
}
# 每次打包都重编译 Job Object 守护启动器，避免带旧版本或漏打
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $serverDir 'scripts\build-icloudpd-job-runner.ps1')
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $jobRunner)) {
    Fail '编译 icloudpd-job-runner.exe 失败（需要 Windows 自带 .NET Framework 4.x csc.exe）'
}
foreach ($need in @((Join-Path $serverDir 'node_modules'), (Join-Path $webDir 'node_modules'))) {
    if (-not (Test-Path -LiteralPath $need)) {
        Fail "缺少 $need，请先在对应目录跑 npm install。"
    }
}

# ---------------------------------------------------------------- 1. 构建前端
Step '1/7 构建前端（vite build）'
Invoke-Checked -File 'npm.cmd' -Arguments @('run', 'build') -Cwd $webDir
$webDist = Join-Path $webDir 'dist'
if (-not (Test-Path (Join-Path $webDist 'index.html'))) { Fail '前端构建产物缺失：web\dist\index.html' }

# ---------------------------------------------------------------- 2. 构建后端
Step '2/7 构建后端（npm run build）'
$serverDist = Join-Path $serverDir 'dist'
if (Test-Path -LiteralPath $serverDist) { Remove-Item -LiteralPath $serverDist -Recurse -Force }
Invoke-Checked -File 'npm.cmd' -Arguments @('run', 'build') -Cwd $serverDir
if (-not (Test-Path (Join-Path $serverDist 'index.js'))) { Fail '后端构建产物缺失：server\dist\index.js' }

# ---------------------------------------------------------------- 3. 准备暂存目录
Step '3/7 准备暂存目录'
$stage = Join-Path $OutDir 'stage'
$appDir = Join-Path $stage 'iCloudPhoto'
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $appDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'web') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'server') | Out-Null

Copy-Item -LiteralPath $webDist -Destination (Join-Path $appDir 'web\dist') -Recurse
Copy-Item -LiteralPath $serverDist -Destination (Join-Path $appDir 'server\dist') -Recurse
Copy-Item -LiteralPath (Join-Path $serverDir 'package-lock.json') -Destination (Join-Path $appDir 'server\package-lock.json')
foreach ($f in @('启动.bat', 'pick-data-dir.ps1', 'run-server.ps1', '重置管理员密码.bat')) {
    if (-not (Test-Path -LiteralPath (Join-Path $root "scripts\release\$f"))) { Fail "缺少 scripts\release\$f" }
    Copy-Item -LiteralPath (Join-Path $root "scripts\release\$f") -Destination (Join-Path $appDir $f)
}
if (Test-Path -LiteralPath (Join-Path $root 'README.md')) {
    Copy-Item -LiteralPath (Join-Path $root 'README.md') -Destination (Join-Path $appDir 'README.md')
}
if (Test-Path -LiteralPath (Join-Path $root 'LICENSE')) {
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination (Join-Path $appDir 'LICENSE')
}
if (Test-Path -LiteralPath (Join-Path $root 'THIRD-PARTY-NOTICES.md')) {
    Copy-Item -LiteralPath (Join-Path $root 'THIRD-PARTY-NOTICES.md') -Destination (Join-Path $appDir 'THIRD-PARTY-NOTICES.md')
}
# 给不装环境的人看的短说明，放包根目录叫「使用说明.md」，和 README 区分开
$guide = Join-Path $root 'docs\绿色离线包使用说明.md'
if (-not (Test-Path -LiteralPath $guide)) { Fail "缺少 $guide" }
Copy-Item -LiteralPath $guide -Destination (Join-Path $appDir '使用说明.md')

# 暂存的 package.json 去掉 postinstall：vendor 已经拷进包里，不能再让 npm 装依赖时联网下载二进制
$stagedPkgPath = Join-Path $appDir 'server\package.json'
$stagedPkg = Get-Content (Join-Path $serverDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($stagedPkg.scripts -and $stagedPkg.scripts.PSObject.Properties.Name -contains 'postinstall') {
    $stagedPkg.scripts.PSObject.Properties.Remove('postinstall')
}
$stagedJson = $stagedPkg | ConvertTo-Json -Depth 20
[IO.File]::WriteAllText($stagedPkgPath, $stagedJson + "`n", (New-Object System.Text.UTF8Encoding($false)))

# ---------------------------------------------------------------- 4. 拷贝并裁剪依赖
# 为什么不重新 npm ci：better-sqlite3 的 install 脚本会去 GitHub 下预编译包，
# 网络不稳时回落 node-gyp 现场编译（本机没装 Visual Studio 就直接失败）。
# 开发机 node_modules 里的原生二进制本来就能用（同 Windows x64 + 同一个 Node 大版本），
# 直接拷过来用 npm prune 去掉 devDependencies 最稳、也最快。
Step '4/7 拷贝正式依赖并裁剪掉 devDependencies（npm prune --omit=dev）'
Copy-Item -LiteralPath (Join-Path $serverDir 'node_modules') -Destination (Join-Path $appDir 'server\node_modules') -Recurse
Invoke-Checked -File 'npm.cmd' -Arguments @('prune', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts') -Cwd (Join-Path $appDir 'server')
foreach ($native in @('better-sqlite3', 'sharp', 'exiftool-vendored')) {
    if (-not (Test-Path -LiteralPath (Join-Path $appDir "server\node_modules\$native"))) {
        Fail "裁剪后缺少正式依赖 $native，检查 server\package.json 里它是否被误放进了 devDependencies"
    }
}
if (Test-Path -LiteralPath (Join-Path $appDir 'server\node_modules\tsx')) {
    Fail '裁剪后 tsx 仍在 node_modules 里（devDependencies 没被去掉），检查 npm prune 输出'
}

# ---------------------------------------------------------------- 5. 拷 vendor 二进制
Step '5/7 拷贝 ffmpeg、icloudpd 与进程守护启动器'
$stagedVendor = Join-Path $appDir 'server\vendor'
New-Item -ItemType Directory -Force -Path $stagedVendor | Out-Null
Copy-Item -LiteralPath $ffmpegDir -Destination (Join-Path $stagedVendor 'ffmpeg') -Recurse
Copy-Item -LiteralPath $icloudpd -Destination (Join-Path $stagedVendor (Split-Path -Leaf $icloudpd))
Copy-Item -LiteralPath $jobRunner -Destination (Join-Path $stagedVendor 'icloudpd-job-runner.exe')
Info "ffmpeg、$(Split-Path -Leaf $icloudpd) 与 icloudpd-job-runner.exe 已拷入"

# ---------------------------------------------------------------- 6. 便携 node.exe
Step "6/7 准备便携 node.exe（v$NodeVersion）"
$cacheDir = Join-Path $OutDir '.cache'
New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
$nodePkg = "node-v$NodeVersion-win-x64"
$nodeZip = Join-Path $cacheDir "$nodePkg.zip"
$shaFile = Join-Path $cacheDir "SHASUMS256-v$NodeVersion.txt"
$baseUrl = "https://nodejs.org/dist/v$NodeVersion"

if (-not (Test-Path -LiteralPath $nodeZip) -or (Get-Item -LiteralPath $nodeZip).Length -lt 20MB) {
    Info "下载 $baseUrl/$nodePkg.zip（约 30MB）..."
    # --ssl-no-revoke：Windows 自带 curl 走 Schannel，部分网络吊销服务器不可达会报
    # CRYPT_E_REVOCATION_OFFLINE；跳过在线吊销检查仍校验证书链，下载后再用官方 SHASUMS256 校验。
    & curl.exe --fail --location --show-error --ssl-no-revoke --max-time 600 --output $nodeZip "$baseUrl/$nodePkg.zip"
    if ($LASTEXITCODE -ne 0) { Fail "下载 Node 失败（curl exit=$LASTEXITCODE），检查网络后重试" }
}
if (-not (Test-Path -LiteralPath $shaFile)) {
    & curl.exe --fail --location --show-error --ssl-no-revoke --max-time 60 --output $shaFile "$baseUrl/SHASUMS256.txt"
    if ($LASTEXITCODE -ne 0) { Fail '下载 SHASUMS256.txt 失败，无法校验 Node 压缩包' }
}
# SHASUMS256.txt 每行形如：<64位hash>  node-v26.x.y-win-x64.zip（两空格，个别版本带 * 前缀）
$line = Get-Content -LiteralPath $shaFile -Encoding UTF8 | Where-Object {
    $parts = $_ -split '\s+'
    $parts.Count -ge 2 -and (($parts[-1] -replace '^\*', '') -eq "$nodePkg.zip")
} | Select-Object -First 1
if (-not $line) { Fail 'SHASUMS256.txt 里找不到本机架构的条目' }
$want = ($line -split '\s+')[0].ToLowerInvariant()
# 用 .NET 算 SHA256：实测 Windows PowerShell 5.1 在部分环境（从 npm 脚本启动时）找不到 Get-FileHash
$sha = [System.Security.Cryptography.SHA256]::Create()
$hashStream = [IO.File]::OpenRead($nodeZip)
try {
    $got = ([BitConverter]::ToString($sha.ComputeHash($hashStream)) -replace '-', '').ToLowerInvariant()
} finally {
    $hashStream.Dispose()
    $sha.Dispose()
}
if ($want -ne $got) { Fail "node 压缩包 SHA256 不匹配（期望 $want，实际 $got），删掉 $nodeZip 后重试" }
Info 'node 压缩包 SHA256 校验通过'

# 用 .NET 直接从 zip 里取出 node.exe（不依赖 Expand-Archive：它在 PS 5.1 + npm 环境下也可能加载不到）
Add-Type -AssemblyName System.IO.Compression.FileSystem
$nodeZipObj = [System.IO.Compression.ZipFile]::OpenRead($nodeZip)
try {
    $nodeEntry = $nodeZipObj.Entries | Where-Object { $_.FullName -eq "$nodePkg/node.exe" } | Select-Object -First 1
    if (-not $nodeEntry) { Fail "node 压缩包里找不到 $nodePkg/node.exe" }
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($nodeEntry, (Join-Path $appDir 'node.exe'), $true)
} finally {
    $nodeZipObj.Dispose()
}
Info "node.exe 已放入（$([math]::Round((Get-Item (Join-Path $appDir 'node.exe')).Length / 1MB, 1)) MB）"

# ---------------------------------------------------------------- 7. 压缩成 zip
Step '7/7 压缩成 zip'
$zipPath = Join-Path $OutDir "iCloudPhoto-v$version-win-x64.zip"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
# 为什么不用 tar.exe（bsdtar）：实测它写 zip 时不给中文文件名打 UTF-8 标志，
# 系统自带的解压 / .NET 读出来是乱码（「启动.bat」变成 .bat），用户根本点不着。
# .NET 的 ZipFile 会正确写 UTF-8 标志，Windows 资源管理器双击解压中文名正常。
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $appDir,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $true
)

$zipMB = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 1)

# 生成同名 .sha256 校验文件（sha256sum 格式：<hash>  <文件名>），方便下载者核对完整性
$sha = [System.Security.Cryptography.SHA256]::Create()
$zipStream = [IO.File]::OpenRead($zipPath)
try {
    $zipHash = ([BitConverter]::ToString($sha.ComputeHash($zipStream)) -replace '-', '').ToLowerInvariant()
} finally {
    $zipStream.Dispose()
    $sha.Dispose()
}
$shaPath = "$zipPath.sha256"
[IO.File]::WriteAllText($shaPath, "$zipHash  $(Split-Path -Leaf $zipPath)`n", (New-Object System.Text.UTF8Encoding($false)))

Write-Host "`n✓ 打包完成" -ForegroundColor Green
Info "输出：$zipPath（$zipMB MB）"
Info "SHA256：$zipHash"
Info "校验文件：$shaPath"
Info "暂存目录（可直接拿去测，不用解压）：$appDir"
Info '测试：进入暂存目录双击 启动.bat；或在暂存目录跑 node.exe server\dist\index.js'