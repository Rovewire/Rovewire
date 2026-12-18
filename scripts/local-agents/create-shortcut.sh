#!/bin/bash
set -eu
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
WIN_ROOT=${ROOT#/}
WIN_ROOT=${WIN_ROOT//\//\\}
cd /mnt/c/Windows
./System32/WindowsPowerShell/v1.0/powershell.exe -NoLogo -NoProfile -NonInteractive -Command '
$ErrorActionPreference = "Stop"
$wslRoot = [Console]::ReadLine()
$winRoot = [Console]::ReadLine()
$path = "\\wsl.localhost\Ubuntu\" + $winRoot + "\Rovewire.lnk"
if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
$shortcut.TargetPath = "$env:SystemRoot\System32\wsl.exe"
$shortcut.WorkingDirectory = $env:SystemRoot
$shortcut.Arguments = "-d Ubuntu --cd " + $wslRoot + " --exec /bin/bash ./start.sh"
$shortcut.WindowStyle = 7
$shortcut.Description = "Open the local Rovewire acceptance page in Windows"
$shortcut.Save()
Write-Output $path
' <<EOF
$ROOT
$WIN_ROOT
EOF
