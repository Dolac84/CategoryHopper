@echo off
REM CategoryHopper 1.2.0 - quiet launcher.
REM Starts the loopback server with no window, then opens the app as its own
REM window (not a tab) in Edge. Never Chrome.
setlocal
cd /d "%~dp0"

REM Already running? Then this is a second launch: just show the app.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "if (Get-NetTCPConnection -LocalPort 4780 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 goto openapp

REM Start it hidden. All of the server's words go to data\server.log and to the
REM app's console tab; nothing appears in a terminal window.
wscript "%~dp0start-hidden.vbs"

REM Wait for the port, up to ~12 s.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ok=$false; for($i=0;$i -lt 24;$i++){ if (Get-NetTCPConnection -LocalPort 4780 -State Listen -ErrorAction SilentlyContinue) { $ok=$true; break }; Start-Sleep -Milliseconds 500 }; if ($ok) { exit 0 } else { exit 1 }"
if errorlevel 1 goto failed

:openapp
REM --app= opens the page as a standalone window rather than a browser tab.
REM If the app has been installed, its shortcut does the same with the PWA.
start "" msedge.exe --app=http://localhost:4780/
exit /b 0

:failed
echo.
echo CategoryHopper did not come up on port 4780.
echo The server's own words are in data\server.log; the tail is below.
echo.
if exist "%~dp0data\server.log" powershell -NoProfile -Command "Get-Content '%~dp0data\server.log' -Tail 20"
echo.
echo Common causes: Node 20 or newer is not installed, or another program holds port 4780.
echo.
pause
exit /b 1
