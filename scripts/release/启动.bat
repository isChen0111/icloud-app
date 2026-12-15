@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title iCloud 本地库

if not defined PORT set "PORT=8899"
set "NODE_EXE=%~dp0node.exe"
set "SERVER_JS=%~dp0server\dist\index.js"
set "DATA_FILE=%~dp0data-dir.txt"

if not exist "%NODE_EXE%" (
  echo [错误] 找不到 node.exe，请确认压缩包已完整解压到同一个文件夹。
  pause
  exit /b 1
)
if not exist "%SERVER_JS%" (
  echo [错误] 找不到 server\dist\index.js，请确认压缩包已完整解压到同一个文件夹。
  pause
  exit /b 1
)

rem 端口已被占用：多半是已经在运行，直接打开页面，不再起第二个
netstat -ano | findstr /R /C:":%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo 服务已经在运行，直接打开浏览器...
  start "" "http://127.0.0.1:%PORT%/"
  exit /b 0
)

rem 首次运行：弹窗选数据保存位置（默认 %LOCALAPPDATA%\iCloudPhoto），写进 data-dir.txt
if not exist "%DATA_FILE%" (
  echo 首次启动：请选择数据保存位置（照片与索引都会放在那里）...
  powershell -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0pick-data-dir.ps1" -DefaultDir "%LOCALAPPDATA%\iCloudPhoto" -OutFile "%DATA_FILE%"
  if errorlevel 1 (
    echo [提示] 没有选择数据目录，已取消启动。如需使用，请重新双击本文件。
    pause
    exit /b 1
  )
)

if not exist "%~dp0run-server.ps1" (
  echo [错误] 找不到 run-server.ps1，请确认压缩包已完整解压到同一个文件夹。
  pause
  exit /b 1
)

echo 正在启动服务（会打开一个窗口显示日志，关闭该窗口即停止服务）...
start "iCloud 本地库 · 服务" /D "%~dp0" powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run-server.ps1"

rem 等端口监听上再打开浏览器（最多约 20 秒）
powershell -NoProfile -Command "for($i=0;$i -lt 40;$i++){ $c=New-Object Net.Sockets.TcpClient; try{ $c.Connect('127.0.0.1',%PORT%); $c.Close(); break }catch{ Start-Sleep -Milliseconds 500 } }; Start-Process 'http://127.0.0.1:%PORT%/'"
exit /b 0