@echo off
REM CategoryHopper 2.1.0 - the exe is the app.
REM
REM CategoryHopper.exe carries its own Node runtime and the app inside it, so
REM there is nothing to install first and nothing to keep on PATH. This file
REM exists only so an old shortcut pointing at start.bat keeps working: it just
REM runs the exe, which starts the server and opens the app window (Edge, never
REM Chrome). Running it twice only opens the window again.
setlocal
cd /d "%~dp0"
start "" "%~dp0CategoryHopper.exe"
exit /b 0
