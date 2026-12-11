@echo off
rem 单机自启（Windows）：node server\main.js [port]
cd /d "%~dp0"
if "%~1"=="" (node server\main.js) else (node server\main.js %~1)
pause
