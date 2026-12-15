# 启动后端并把日志同时显示在窗口、追加写入 <数据根>\logs\server.log（由 启动.bat 调用）
#
# 为什么单独一个脚本而不是在 bat 里重定向：bat 重定向只能二选一——要么窗口里看不到，
# 要么不落盘。这里用 PowerShell 逐行转写，既保留黑窗口看日志，又留一份文件给排查用。
# 日志只保留一份滚动文件：超过 5MB 就把旧文件改名成 server.log.1（再超丢掉更旧的）。
#
# 注意：本文件必须保存为 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按系统 ANSI 代码页读中文。

$ErrorActionPreference = 'Continue'
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

$appDir = $PSScriptRoot
$nodeExe = Join-Path $appDir 'node.exe'
$serverJs = Join-Path $appDir 'server\dist\index.js'

try {
    $Host.UI.RawUI.WindowTitle = 'iCloud 本地库 · 服务（关闭此窗口即停止服务）'
} catch { }

# 解析数据根：与 server/dist/core/dataRoot.js 同一规则（data-dir.txt 首个非空非 # 行，相对路径按程序目录解析）
$dataDir = $null
$cfgFile = Join-Path $appDir 'data-dir.txt'
if (Test-Path -LiteralPath $cfgFile) {
    $raw = [IO.File]::ReadAllText($cfgFile, [Text.Encoding]::UTF8)
    $line = ($raw -replace '^\uFEFF', '') -split "`r?`n" |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_.Length -gt 0 -and -not $_.StartsWith('#') } |
        Select-Object -First 1
    if ($line) {
        if ([IO.Path]::IsPathRooted($line)) { $dataDir = [IO.Path]::GetFullPath($line) }
        else { $dataDir = [IO.Path]::GetFullPath((Join-Path $appDir $line)) }
    }
}
if ($dataDir) { $logDir = Join-Path $dataDir 'logs' }
else { $logDir = Join-Path $appDir 'server\cache\logs' }

try {
    if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
} catch {
    Write-Host "无法创建日志目录 $logDir ：$($_.Exception.Message)"
    $logDir = $null
}

if ($logDir) {
    $logFile = Join-Path $logDir 'server.log'
    $oldFile = Join-Path $logDir 'server.log.1'
    $maxBytes = 5MB
    try {
        if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt $maxBytes) {
            if (Test-Path -LiteralPath $oldFile) { Remove-Item -LiteralPath $oldFile -Force }
            Move-Item -LiteralPath $logFile -Destination $oldFile -Force
        }
    } catch { }
} else {
    $logFile = $null
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$argsList = @('--env-file-if-exists=server\.env', $serverJs)
$startTime = Get-Date
$banner = "===== $($startTime.ToString('yyyy-MM-dd HH:mm:ss')) 启动 ====="
Write-Host $banner
if ($logFile) {
    try { [IO.File]::AppendAllText($logFile, $banner + "`r`n", $utf8) } catch { }
}

# 合并 stdout/stderr 逐行输出：屏幕上照常显示，同时追加进日志文件
& $nodeExe @argsList 2>&1 | ForEach-Object {
    $line = "$_"
    Write-Host $line
    if ($logFile) {
        try { [IO.File]::AppendAllText($logFile, $line + "`r`n", $utf8) } catch { }
    }
}

$code = $LASTEXITCODE
Write-Host "`n服务已退出（退出码 $code）。按回车键关闭窗口..."
if ($logFile) {
    try { [IO.File]::AppendAllText($logFile, "===== 服务退出（退出码 $code）=====`r`n", $utf8) } catch { }
}
try { Read-Host | Out-Null } catch { }