@echo off
chcp 65001 > nul
cd /d "%~dp0"
title Lbast Bot - установка
where node > nul 2> nul
if errorlevel 1 (
  echo Не найден Node.js. Установите LTS-версию с https://nodejs.org и запустите install.bat снова.
  pause
  exit /b 1
)
echo Ставлю библиотеки...
call npm install
if errorlevel 1 goto fail
echo Ставлю браузер Chromium для бота...
call npx playwright install chromium
if errorlevel 1 goto fail
if not exist ".env" copy ".env.example" ".env" > nul
echo.
echo Готово. Дальше: впишите ник в файл .env, запустите first_login.bat, потом start_bot.bat.
pause
exit /b 0
:fail
echo Установка не удалась -- пришлите Паше текст из этого окна.
pause
exit /b 1
