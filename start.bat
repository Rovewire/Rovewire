@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0scripts\local-agents\launch.ps1" %*
if errorlevel 1 (
  echo Check the message above. Press a key to close.
  pause >nul
  exit /b 1
)
