#!/bin/bash
set -eu
cd /mnt/c/Windows
./System32/WindowsPowerShell/v1.0/powershell.exe -NoLogo -NoProfile -NonInteractive -Command '
$ErrorActionPreference = "Stop"
$path = "\\wsl.localhost\Ubuntu\home\17765\Rovewire\.worktree\local-agents-01\Rovewire\Rovewire.lnk"
if (Test-Path -LiteralPath $path) { throw "Shortcut already exists at $path" }
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
$shortcut.TargetPath = "$env:SystemRoot\System32\wsl.exe"
$shortcut.WorkingDirectory = $env:SystemRoot
$shortcut.Arguments = "-d Ubuntu --cd /home/17765/Rovewire/.worktree/local-agents-01/Rovewire --exec /bin/bash ./start.sh"
$shortcut.WindowStyle = 7
$shortcut.Description = "Open the local Rovewire status page in Windows"
$shortcut.Save()
Write-Output $path
'
