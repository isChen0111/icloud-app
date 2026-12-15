@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title iCloud 本地库 · 重置管理员密码

if not exist "%~dp0node.exe" (
  echo [错误] 找不到 node.exe，请在程序文件夹里运行本文件。
  pause
  exit /b 1
)
if not exist "%~dp0server\dist\scripts\resetAdminPassword.js" (
  echo [错误] 找不到 server\dist\scripts\resetAdminPassword.js，请确认压缩包已完整解压。
  pause
  exit /b 1
)

echo 正在重置管理员密码...
echo （请先关闭正在运行的服务窗口，重置完成后再重新双击 启动.bat）
echo.
"%~dp0node.exe" "%~dp0server\dist\scripts\resetAdminPassword.js" %*
echo.
pause