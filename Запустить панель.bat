@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Панель управления двигателем
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js не найден. Устанавливаем Node.js LTS через winget...
  where winget >nul 2>&1
  if errorlevel 1 (
    echo winget не найден. Установите Node.js LTS с https://nodejs.org/ и запустите этот файл снова.
    pause
    exit /b 1
  )
  winget install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements
  if errorlevel 1 (
    echo Установка Node.js не завершилась. Установите его с https://nodejs.org/ и запустите этот файл снова.
    pause
    exit /b 1
  )
  call :refreshpath
  where node >nul 2>&1
  if errorlevel 1 (
    echo Node.js установлен. Закройте это окно и запустите файл ещё раз, чтобы обновить PATH.
    pause
    exit /b 1
  )
)
where npm.cmd >nul 2>&1
if errorlevel 1 (
  echo npm не найден. Переустановите Node.js и запустите этот файл снова.
  pause
  exit /b 1
)
if not exist "app\node_modules\nodes7\package.json" (
  echo Устанавливаем зависимости проекта...
  call npm.cmd --prefix app ci
  if errorlevel 1 (
    echo Не удалось установить зависимости. Проверьте подключение к интернету.
    pause
    exit /b 1
  )
)
set "WEB_HOST=0.0.0.0"
echo.
echo Запускаем панель. Оставьте это окно открытым.
echo Адреса компьютера для телефона показаны ниже. Используйте адрес Ethernet или Wi-Fi и порт 3000.
ipconfig | findstr /i "IPv4"
echo Пример: http://IP-адрес:3000
echo.
call npm.cmd --silent --prefix app start
echo.
echo Сервер остановлен.
pause
exit /b

:refreshpath
set "PATH=%ProgramFiles%\nodejs;%PATH%"
exit /b
