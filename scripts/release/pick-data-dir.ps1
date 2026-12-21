# 首次启动时在控制台选择数据保存位置，并把结果写进 data-dir.txt（由 启动.bat 调用）
#
# 规则（2026-12-22）：
#   - 默认位置：<程序根>\data，配置里写相对路径 data（整个文件夹搬走也有效）
#   - 指定目录：选一个父文件夹，实际数据根为 <所选文件夹>\data；
#     如果所选文件夹本身叫 data 或已经像旧布局数据根（里面有 PhotoLib / cache），
#     就直接沿用，不再多套一层 data。
#   - 控制台菜单用 ↑/↓（或 W/S、数字 1/2）选择，回车确认，Esc 取消；
#     只有选「指定目录...」时才弹 Windows 文件夹选择窗口。
#
# 注意：本文件必须保存为 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按系统
# ANSI 代码页读取中文（乱码甚至语法错误）。改内容时别把 BOM 弄丢。

param(
    [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = 'Stop'

$appDir = Split-Path -Parent ([IO.Path]::GetFullPath($OutFile))
$defaultDataDir = [IO.Path]::GetFullPath((Join-Path $appDir 'data'))

function Get-NormalizedDir([string]$path) {
    if ([string]::IsNullOrWhiteSpace($path)) { return '' }
    $full = [IO.Path]::GetFullPath($path.Trim())
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) { $full = $full.TrimEnd('\') }
    return $full
}

function Save-DataDirConfig([string]$value) {
    [IO.File]::WriteAllText($OutFile, "$value`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Test-WritableDir([string]$dir) {
    $probe = Join-Path $dir ('.icloudphoto-write-test-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($probe, '')
        return $true
    } catch {
        return $false
    } finally {
        if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue }
    }
}

# 输入/输出被重定向（脚本调用、自动化测试）时无法按方向键：直接按默认位置走，避免卡住
if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
    try {
        if (-not (Test-Path -LiteralPath $defaultDataDir)) {
            New-Item -ItemType Directory -Force -Path $defaultDataDir | Out-Null
        }
        if (-not (Test-WritableDir $defaultDataDir)) {
            throw "数据目录不可写：$defaultDataDir"
        }
        Save-DataDirConfig 'data'
        Write-Output $defaultDataDir
        exit 0
    } catch {
        Write-Error "无法使用默认数据目录 $defaultDataDir ：$($_.Exception.Message)"
        exit 1
    }
}

$script:formsReady = $false
function Initialize-Forms {
    if ($script:formsReady) { return }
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
    $script:formsReady = $true
}

function Show-Message([string]$message, [string]$icon = 'Information') {
    try {
        Initialize-Forms
        $mbIcon = [System.Windows.Forms.MessageBoxIcon]::Information
        if ($icon -eq 'Warning') { $mbIcon = [System.Windows.Forms.MessageBoxIcon]::Warning }
        [System.Windows.Forms.MessageBox]::Show($message, 'iCloud 本地库', [System.Windows.Forms.MessageBoxButtons]::OK, $mbIcon) | Out-Null
    } catch {
        Write-Host "[提示] $message" -ForegroundColor Yellow
        Write-Host '按回车键继续...'
        [void][Console]::ReadKey($true)
    }
}

function Select-Folder([string]$initialDir) {
    Initialize-Forms
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = '选择数据存放位置：程序会在所选文件夹下创建 data 文件夹（照片、索引和日志都放在里面）。'
    if ($initialDir -and (Test-Path -LiteralPath $initialDir)) { $dlg.SelectedPath = $initialDir }
    $dlg.ShowNewFolderButton = $true
    try {
        $res = $dlg.ShowDialog()
        if ($res -ne [System.Windows.Forms.DialogResult]::OK -or [string]::IsNullOrWhiteSpace($dlg.SelectedPath)) {
            return $null
        }
        return $dlg.SelectedPath.Trim()
    } finally {
        $dlg.Dispose()
    }
}

# ---------------------------------------------------------------- 控制台菜单
$consoleWidth = 80
try { $consoleWidth = [Math]::Max(60, [Console]::WindowWidth - 1) } catch { }

# 中文在控制台占 2 个字符格子，按显示宽度裁剪，避免路径太长导致自动换行把菜单重绘搞乱
function Get-CharCellWidth([char]$ch) {
    $code = [int]$ch
    if (($code -ge 0x1100 -and $code -le 0x115F) -or
        ($code -ge 0x2E80 -and $code -le 0xA4CF) -or
        ($code -ge 0xAC00 -and $code -le 0xD7A3) -or
        ($code -ge 0xF900 -and $code -le 0xFAFF) -or
        ($code -ge 0xFE30 -and $code -le 0xFE4F) -or
        ($code -ge 0xFF00 -and $code -le 0xFF60) -or
        ($code -ge 0xFFE0 -and $code -le 0xFFE6)) {
        return 2
    }
    return 1
}

function Get-DisplayWidth([string]$text) {
    $total = 0
    foreach ($ch in $text.ToCharArray()) { $total += Get-CharCellWidth $ch }
    return $total
}

function Get-TrimmedText([string]$text, [int]$maxWidth) {
    if ((Get-DisplayWidth $text) -le $maxWidth) { return $text }
    if ($maxWidth -le 3) { return $text.Substring(0, $maxWidth) }
    $available = $maxWidth - 3
    $suffix = ''
    $used = 0
    for ($i = $text.Length - 1; $i -ge 0; $i--) {
        $w = Get-CharCellWidth $text[$i]
        if ($used + $w -gt $available) { break }
        $suffix = [string]$text[$i] + $suffix
        $used += $w
    }
    return '...' + $suffix
}

function Get-MenuLines([int]$selected) {
    $defaultDisplay = Get-TrimmedText $defaultDataDir ($consoleWidth - 4)
    $marker0 = ' '
    $marker1 = ' '
    if ($selected -eq 0) { $marker0 = '>' }
    if ($selected -eq 1) { $marker1 = '>' }
    $color0 = 'White'
    $color1 = 'White'
    if ($selected -eq 0) { $color0 = 'Cyan' }
    if ($selected -eq 1) { $color1 = 'Cyan' }
    return @(
        @{ Text = '首次启动：选择数据保存位置（↑/↓ 切换，回车确认，Esc 取消）'; Color = 'DarkGray' },
        @{ Text = ''; Color = $null },
        @{ Text = "$marker0 使用默认位置（推荐）"; Color = $color0 },
        @{ Text = "    $defaultDisplay"; Color = 'Gray' },
        @{ Text = ''; Color = $null },
        @{ Text = "$marker1 指定目录..."; Color = $color1 },
        @{ Text = '    自己选一个位置，程序会在里面创建 data 文件夹'; Color = 'Gray' }
    )
}

$script:menuTop = -1
function Render-Menu([int]$selected) {
    if ($script:menuTop -lt 0) {
        $script:menuTop = [Console]::CursorTop
    } else {
        [Console]::SetCursorPosition(0, $script:menuTop)
    }
    foreach ($line in (Get-MenuLines $selected)) {
        $text = [string]$line.Text
        if ($line.Color) {
            Write-Host $text -ForegroundColor $line.Color -NoNewline
        } else {
            Write-Host $text -NoNewline
        }
        Write-Host ''
    }
}

$selected = 0
Render-Menu $selected

while ($true) {
    $key = [Console]::ReadKey($true)
    $keyName = [string]$key.Key
    $changed = $false

    if ($keyName -eq 'UpArrow' -or $keyName -eq 'DownArrow') {
        $selected = 1 - $selected
        $changed = $true
    } elseif ([string]$key.KeyChar -ieq 'w') {
        $selected = 0
        $changed = $true
    } elseif ([string]$key.KeyChar -ieq 's') {
        $selected = 1
        $changed = $true
    } elseif ([string]$key.KeyChar -eq '1') {
        $selected = 0
        $changed = $true
    } elseif ([string]$key.KeyChar -eq '2') {
        $selected = 1
        $changed = $true
    } elseif ($keyName -eq 'Escape') {
        Write-Host ''
        Write-Host '已取消启动。' -ForegroundColor Yellow
        exit 1
    } elseif ($keyName -eq 'Enter') {
        if ($selected -eq 0) {
            $target = $defaultDataDir
            $writeValue = 'data'
        } else {
            $pickedRoot = Select-Folder $appDir
            if (-not $pickedRoot) {
                Render-Menu $selected
                continue
            }
            $pickedRoot = Get-NormalizedDir $pickedRoot
            $leaf = Split-Path -Leaf $pickedRoot
            $hasLegacyLayout = (Test-Path -LiteralPath (Join-Path $pickedRoot 'PhotoLib')) -or (Test-Path -LiteralPath (Join-Path $pickedRoot 'cache'))
            if ($leaf -ieq 'data' -or $hasLegacyLayout) {
                $target = $pickedRoot
            } else {
                $target = Get-NormalizedDir (Join-Path $pickedRoot 'data')
            }
            if ($target -ieq $appDir) {
                Show-Message "不能把程序所在的文件夹本身作为数据目录。`n请另选一个位置（例如 D:\iCloudPhotoData），程序会在里面创建 data 文件夹。" 'Warning'
                Render-Menu $selected
                continue
            }
            if ($target -ieq $defaultDataDir) {
                $writeValue = 'data'
            } else {
                $writeValue = $target
            }
        }

        try {
            if (-not (Test-Path -LiteralPath $target)) {
                New-Item -ItemType Directory -Force -Path $target | Out-Null
            }
            if (-not (Test-WritableDir $target)) {
                throw '目录不可写'
            }
        } catch {
            $hint = '换一个可写的位置。'
            if ($selected -eq 0) { $hint = '请改选「指定目录...」，放到 D 盘等可写位置。' }
            Show-Message "无法创建或写入数据目录：`n$target`n`n$($_.Exception.Message)`n`n$hint" 'Warning'
            Render-Menu $selected
            continue
        }

        try {
            Save-DataDirConfig $writeValue
        } catch {
            Show-Message "无法写入配置文件：`n$OutFile`n`n$($_.Exception.Message)`n`n请确认程序文件夹可写，或把程序解压到非系统目录后重试。" 'Warning'
            exit 1
        }

        Write-Host ''
        Write-Host "数据目录：$target" -ForegroundColor Green
        Write-Host "已写入配置：$writeValue"
        exit 0
    }

    if ($changed) { Render-Menu $selected }
}