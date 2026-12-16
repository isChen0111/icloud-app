# 首次启动时弹窗选择数据保存位置，并把结果写进 data-dir.txt（由 启动.bat 调用）
#
# 注意：本文件必须保存为 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按系统
# ANSI 代码页读取中文（乱码甚至语法错误）。改内容时别把 BOM 弄丢。

param(
    [Parameter(Mandatory = $true)][string]$DefaultDir,
    [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

# 让系统「浏览文件夹」对话框显示中文（zh-CN = 0x0804）。
# 原因：本脚本由 Windows PowerShell 5.1 启动，实测它在这台机器上的线程界面文化是 en-US，
# 对话框就跟着出了英文；而系统本身是中文（InstalledUICulture=zh-CN、含 zh-CN MUI）。
# SetThreadUILanguage 直接把当前线程的界面语言钉成简体中文，对话框标题/按钮/树节点都变中文。
try {
    Add-Type -Namespace IcloudPhotoNative -Name Kernel32 -MemberDefinition '[DllImport("kernel32.dll")] public static extern ushort SetThreadUILanguage(ushort LangId);'
    [IcloudPhotoNative.Kernel32]::SetThreadUILanguage(0x0804) | Out-Null
} catch {
    # 设不了就按系统默认显示（不影响选目录功能）
}

if (-not (Test-Path -LiteralPath $DefaultDir)) {
    New-Item -ItemType Directory -Force -Path $DefaultDir | Out-Null
}

$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择照片库数据的保存位置（照片和索引都会放在这里）。一般用默认即可，也可以改成 D 盘等其他位置。以后想换位置：关闭服务后删除程序目录下的 data-dir.txt，再重新双击启动。'
$dlg.SelectedPath = $DefaultDir
$dlg.ShowNewFolderButton = $true
$res = $dlg.ShowDialog()
if ($res -ne [System.Windows.Forms.DialogResult]::OK -or [string]::IsNullOrWhiteSpace($dlg.SelectedPath)) {
    exit 1
}
$dir = $dlg.SelectedPath.Trim()

# 防呆：不能选程序自己所在的文件夹——将来覆盖更新程序目录时会把数据一起带走
$appDir = Split-Path -Parent $OutFile
if ([IO.Path]::GetFullPath($dir).TrimEnd('\') -ieq [IO.Path]::GetFullPath($appDir).TrimEnd('\')) {
    [System.Windows.Forms.MessageBox]::Show('不能选程序所在的文件夹，请另选一个（例如 D:\iCloudPhotoData）。', 'iCloud 本地库') | Out-Null
    exit 1
}

if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

# UTF-8 无 BOM（dataRoot.ts 也能容忍 BOM，这里写干净的）
[IO.File]::WriteAllText($OutFile, "$dir`r`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Output $dir
exit 0