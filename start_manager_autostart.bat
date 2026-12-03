@echo off
rem Starts the manager at Windows logon (task lbast-tsunami-manager) and runs the scenario at once.
rem For manual start use start_manager_bot.bat: it waits for a scenario button in Telegram.
cd /d "%~dp0"
title Lbast Bot - Manager (autostart)
rem Do not start a second copy: two managers polling one Telegram token conflict.
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*manager_bot.js*' }) { exit 1 } else { exit 0 }"
if errorlevel 1 exit /b 0
set "AUTOSTART_FARM=blake"
node manager_bot.js
pause
