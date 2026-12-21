@echo off
REM Build the CategoryHopper 2.1.1 installer.
setlocal
cd /d "%~dp0"
"%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe" /DAppVersion=2.1.1 CategoryHopper.iss
echo ISCC EXIT=%errorlevel%
