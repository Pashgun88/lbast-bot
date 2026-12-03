@echo off
cd /d "%~dp0"
title Lbast Bot - Manager
rem Two managers poll one Telegram token and split the button presses: "Stop" lands in the copy
rem that runs nothing and answers "no run" (11-13.11.2026). Refuse to start a second copy.
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*manager_bot.js*' }) { exit 1 } else { exit 0 }"
if errorlevel 1 (
  echo Manager is already running - a second copy would conflict in Telegram. Not starting.
  pause
  exit /b 0
)
node manager_bot.js
pause
