@echo off
REM proof.cmd — one-shot headless proof: start, wait for the steam scan, shoot, stop.
REM Nothing is left running when this exits.
setlocal enabledelayedexpansion
cd /d "%~dp0.."

set LOG=%~dp0..\.proof-server.log
if exist "%LOG%" del /f /q "%LOG%"

REM Start the server detached so this script's exit does not take it down early.
start "tcs-proof" /min cmd /c "node server.js > ""%LOG%"" 2>&1"

REM Wait for the port, then for the scan to finish.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$u='http://localhost:4780/api/state'; $deadline=(Get-Date).AddSeconds(240); $state=$null;" ^
  "while((Get-Date) -lt $deadline){ try { $state = Invoke-RestMethod -Uri $u -TimeoutSec 3 } catch { $state=$null }; if($state -and $state.ok){ if(-not $state.scanning){ break } }; Start-Sleep -Milliseconds 750 };" ^
  "if($state){ 'games=' + $state.games.Count + ' scanning=' + $state.scanning } else { 'NO STATE' }"

"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --headless=new --disable-gpu ^
  --window-size=1280,2400 --virtual-time-budget=8000 ^
  --screenshot="%TEMP%\tcs-shot.png" ^
  --user-data-dir="%TEMP%\tcs-edge-profile" ^
  "http://localhost:4780/"

REM Also dump the JSON the page renders from, so the numbers can be quoted.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { $s = Invoke-RestMethod -Uri 'http://localhost:4780/api/state' -TimeoutSec 5; 'games=' + $s.games.Count; 'steamRoot=' + $s.steam.steamRoot; 'libraries=' + $s.steam.libraries; 'version=' + $s.app.version; 'watching=' + $s.watching; 'linked=' + $s.linked; $s.games | Select-Object -First 5 | ForEach-Object { '  ' + $_.game + ' [' + $_.appid + '] exe=' + $_.exe } } catch { 'STATE READ FAILED' }"
REM Stop the server this script started.
taskkill /fi "WINDOWTITLE eq tcs-proof*" /t /f >nul 2>&1
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 4780 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }" >nul 2>&1

echo ---- server log ----
type "%LOG%"
echo ---- port after stop ----
netstat -ano | findstr ":4780"
echo ---- done ----
endlocal
