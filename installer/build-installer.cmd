@echo off
REM Build the CategoryHopper 2.2.0 installer.
setlocal
cd /d "%~dp0"
"%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe" /DAppVersion=2.2.0 CategoryHopper.iss
echo ISCC EXIT=%errorlevel%
