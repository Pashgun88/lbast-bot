@echo off
chcp 65001 > nul
cd /d "%~dp0"
title Lbast Bot - первый вход
echo Откроется браузер. Войдите в игру своим логином и паролем.
echo Когда увидите игру, закройте браузер и это окно. Вход запомнится для бота.
node open_browser.js
pause
