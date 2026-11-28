@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

cd /d "%~dp0"

echo ==================================================
echo   YouTube RU Subtitles - Local Whisper Server
echo ==================================================

if not exist ".venv\Scripts\python.exe" (
    echo [1/3] Создание виртуального окружения .venv ...
    python -m venv --system-site-packages .venv
    if errorlevel 1 (
        echo Ошибка: не удалось создать .venv. Проверьте установку Python.
        pause
        exit /b 1
    )
)

".venv\Scripts\python.exe" -c "import faster_whisper, aiohttp, yt_dlp" 2>nul
if errorlevel 1 (
    echo [2/3] Установка зависимостей ^(faster-whisper, CUDA runtime, aiohttp, yt-dlp^)...
    ".venv\Scripts\python.exe" -m pip install --upgrade pip
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt
    if errorlevel 1 (
        echo Ошибка при установке зависимостей.
        pause
        exit /b 1
    )
) else (
    echo [2/3] Зависимости уже установлены.
)

echo [3/3] Запуск локального сервера на http://127.0.0.1:8765 ...
echo Для остановки нажмите Ctrl+C.
echo.
".venv\Scripts\python.exe" server.py
pause
