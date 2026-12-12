@echo off
REM CategoryHopper 1.1.0 - local launcher.
REM Starts the loopback server and opens the one page in Edge (never Chrome).
setlocal
cd /d "%~dp0"

start "" /b node server.js
timeout /t 2 /nobreak >nul
start "" msedge.exe "http://localhost:4780/"

echo.
echo CategoryHopper is running at http://localhost:4780/
echo Close this window to stop it. Tokens are discarded when it stops.
echo.
pause >nul
