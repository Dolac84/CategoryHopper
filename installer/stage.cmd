@echo off
REM Stage the installer's file set for CategoryHopper 2.2.1.
REM
REM The portable folder and the installed folder are the same thing: the exe,
REM the compatibility launcher, the license and the readme. No node_modules, no
REM tools, no test harness.
setlocal
set REPO=%~dp0..
set STAGE=%REPO%\stage\CategoryHopper

if exist "%STAGE%" rmdir /s /q "%STAGE%"
mkdir "%STAGE%"

copy /y "%REPO%\dist\CategoryHopper.exe" "%STAGE%\CategoryHopper.exe" >nul
copy /y "%REPO%\start.bat" "%STAGE%\start.bat" >nul
copy /y "%REPO%\LICENSE" "%STAGE%\LICENSE.txt" >nul
copy /y "%REPO%\README.md" "%STAGE%\README.txt" >nul

echo staged:
dir /b "%STAGE%"
