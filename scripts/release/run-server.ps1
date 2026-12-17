# 启动后端：选端口 → 拉起服务 → 等端口通了打开浏览器 → 日志同时进窗口和 <数据根>\logs\server.log
# （由 启动.bat 调用，在独立窗口里运行；关掉这个窗口即停止服务）
#
# 端口规则（2026-12-16 加，起因：用户开发用的后端占着 8899，双击绿色包时被误判成
# 「已经在运行，直接开浏览器」，结果打开的是开发项目的库）：
#   1. 默认 8899（或 .env / 环境变量里的 PORT）；空闲就用它；
#   2. 被占用时先看占用者是不是「本目录 server\dist\index.js」的 node 进程——
#      是 → 说明本来就开着一个，直接开浏览器；
#   3. 是别的程序（比如开发用的 tsx watch）→ 往后找 8900 起的第一个空闲端口，
#      在窗口里说明「改用了几号端口」。
#
# 日志只保留一份滚动文件：超过 5MB 就把旧文件改名成 server.log.1（再超丢掉更旧的）。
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

function Pause-Exit([int]$code) {
    try { Write-Host ''; Write-Host '按回车键关闭窗口...'; Read-Host | Out-Null } catch { }
    exit $code
}

if (-not (Test-Path -LiteralPath $nodeExe)) {
    Write-Host "[错误] 找不到 $nodeExe"
    Pause-Exit 1
}
if (-not (Test-Path -LiteralPath $serverJs)) {
    Write-Host "[错误] 找不到 $serverJs"
    Pause-Exit 1
}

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
function Write-Log([string]$text) {
    if ($logFile) {
        try { [IO.File]::AppendAllText($logFile, $text + "`r`n", $utf8) } catch { }
    }
}

# ---------------------------------------------------------------- 端口
function Test-PortFree([int]$p) {
    # 有东西在 127.0.0.1:p 上应答 = 已占用（实际验证过：Windows 上别人绑了 0.0.0.0:p，
    # 再单独绑 127.0.0.1:p 居然会成功，所以光靠 TcpListener 会误判成空闲）
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect('127.0.0.1', $p, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(200) -and $client.Connected) { return $false }
    } catch {
        # 连接失败 = 没人在听，继续往下用绑定复核
    } finally {
        if ($client) { try { $client.Close() } catch { } }
    }
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, $p)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($listener) { try { $listener.Stop() } catch { } }
    }
}

function Test-IsOwnServer([int]$p) {
    try {
        $conns = @(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction Stop)
        foreach ($conn in $conns) {
            $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
            if ($proc -and $proc.Name -eq 'node.exe' -and $proc.CommandLine -and
                $proc.CommandLine.IndexOf($serverJs, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                return $true
            }
        }
    } catch { }
    return $false
}

$wanted = 8899
if ($env:PORT -and ($env:PORT -match '^\d+$')) { $wanted = [int]$env:PORT }

$chosen = 0
$alreadyRunning = $false
for ($p = $wanted; $p -lt $wanted + 20; $p++) {
    if (Test-PortFree $p) { $chosen = $p; break }
    if (Test-IsOwnServer $p) { $chosen = $p; $alreadyRunning = $true; break }
}

if ($alreadyRunning) {
    $url = "http://127.0.0.1:$chosen/"
    Write-Host "服务已经在运行（端口 $chosen），直接打开浏览器：$url"
    Start-Process $url
    Start-Sleep -Seconds 2
    exit 0
}
if ($chosen -eq 0) {
    Write-Host "[错误] 端口 $wanted ~ $($wanted + 19) 都被占用了，无法启动。请关掉一些程序后重试。"
    Pause-Exit 1
}
if ($chosen -ne $wanted) {
    Write-Host "端口 $wanted 已被其他程序占用，改用 $chosen。以后访问请用 http://127.0.0.1:$chosen/"
}
$env:PORT = "$chosen"
$url = "http://127.0.0.1:$chosen/"

# ---------------------------------------------------------------- 资源预算：UV_THREADPOOL_SIZE
# 与 server/scripts/run.mjs 保持同一优先级：外部环境变量 > server\.env > 按可用核数推导。
# 必须在拉起 node.exe 之前写入环境变量，进程启动后再改已经太晚（libuv 线程池已初始化）。
function Resolve-UvThreadpoolSize {
    $fromEnv = 0
    $envText = "$env:UV_THREADPOOL_SIZE".Trim()
    if ($envText -and [int]::TryParse($envText, [ref]$fromEnv) -and $fromEnv -ge 1) {
        return @{ Value = $fromEnv; Source = '环境变量' }
    }

    $envFile = Join-Path $appDir 'server\.env'
    if (Test-Path -LiteralPath $envFile) {
        try {
            $raw = [IO.File]::ReadAllText($envFile, [Text.Encoding]::UTF8) -replace '^\uFEFF', ''
            foreach ($line in ($raw -split "`r?`n")) {
                $m = [regex]::Match($line.Trim(), '^UV_THREADPOOL_SIZE\s*=\s*(\d+)')
                if ($m.Success) {
                    $n = 0
                    if ([int]::TryParse($m.Groups[1].Value, [ref]$n) -and $n -ge 1) {
                        return @{ Value = $n; Source = 'server\.env' }
                    }
                }
            }
        } catch { }
    }

    $cores = 0
    try {
        $out = (& $nodeExe -e "const os=require('node:os');process.stdout.write(String(os.availableParallelism?os.availableParallelism():os.cpus().length))" 2>$null)
        [void][int]::TryParse(("$out").Trim(), [ref]$cores)
    } catch { }
    if ($cores -lt 1) { $cores = [Environment]::ProcessorCount }
    if ($cores -lt 1) { $cores = 1 }
    $value = [Math]::Max(4, $cores * 2)
    if ($value -gt 16) { $value = 16 }
    return @{ Value = $value; Source = "按可用核数推导（$cores 核）" }
}
$uv = Resolve-UvThreadpoolSize
$env:UV_THREADPOOL_SIZE = "$($uv.Value)"

# ---------------------------------------------------------------- 启动
$argsList = @('--env-file-if-exists=server\.env', $serverJs)
$startTime = Get-Date
$banner = "===== $($startTime.ToString('yyyy-MM-dd HH:mm:ss')) 启动（端口 $chosen，数据根：$(if ($dataDir) { $dataDir } else { '程序目录内默认' })）====="
Write-Host $banner
Write-Log $banner
$uvLine = "[启动] UV_THREADPOOL_SIZE=$($uv.Value)（来源：$($uv.Source)）"
Write-Host $uvLine
Write-Log $uvLine

# 起一个隐藏的小帮助进程：等端口通了就打开浏览器（不阻塞这里的日志管道）
$helper = "for(`$i=0;`$i -lt 90;`$i++){ `$c=New-Object Net.Sockets.TcpClient; try{ `$c.Connect('127.0.0.1',$chosen); `$c.Close(); break }catch{ Start-Sleep -Milliseconds 500 } }; Start-Process '$url'"
Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-Command', $helper) -WindowStyle Hidden

# 合并 stdout/stderr 逐行输出：屏幕上照常显示，同时追加进日志文件
& $nodeExe @argsList 2>&1 | ForEach-Object {
    $line = "$_"
    Write-Host $line
    Write-Log $line
}

$code = $LASTEXITCODE
Write-Host ''
Write-Host "服务已退出（退出码 $code）。"
Write-Log "===== 服务退出（退出码 $code）====="
Pause-Exit $code