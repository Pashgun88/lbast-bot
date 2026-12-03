@echo off
chcp 65001 > nul
cd /d "%~dp0"
title Lbast Bot
rem Запуск бота в окне консоли (без Telegram). Если в .env есть TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID,
rem менеджер работает через Telegram, как у Паши.
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*manager_bot.js*' }) { exit 1 } else { exit 0 }"
if errorlevel 1 (
  echo Бот уже запущен в другом окне. Второй копии не запускаю.
  pause
  exit /b 0
)
if not exist ".env" (
  echo Нет файла .env. Скопируйте .env.example в .env и впишите ник персонажа.
  pause
  exit /b 1
)
node manager_bot.js
pause
