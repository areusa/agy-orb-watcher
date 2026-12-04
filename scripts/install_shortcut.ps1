param(
  [string]$TargetDir = [Environment]::GetFolderPath('Desktop')
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

$RootDir = Split-Path -Parent $PSScriptRoot
$TargetBat = Join-Path $RootDir 'start_orb_watcher.bat'
$ShortcutName = 'Antigravity 悬浮监视球.lnk'
$ShortcutPath = Join-Path $TargetDir $ShortcutName

$Shell = New-Object -ComObject WScript.Shell
$Shortcut = $Shell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = $TargetBat
$Shortcut.WorkingDirectory = $RootDir
$Shortcut.Description = 'Antigravity 会话悬浮监视球一键启停入口'
$Shortcut.WindowStyle = 1
$ElectronExe = Join-Path $RootDir 'node_modules\electron\dist\electron.exe'
if (Test-Path $ElectronExe) {
  $Shortcut.IconLocation = "$ElectronExe,0"
}
$Shortcut.Save()

Write-Output "Created shortcut: $ShortcutPath -> $TargetBat"
