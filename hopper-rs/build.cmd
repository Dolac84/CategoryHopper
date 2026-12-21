@echo off
REM Build CategoryHopper 2.1.1's exe.
REM
REM Steps, in order (one command per line because this box drops the rest of a
REM compound line):
REM   1. regenerate the compressed Node runtime if it is missing
REM   2. regenerate the app payload from the current source tree
REM   3. cargo build --release
REM   4. copy the exe to ..\dist\CategoryHopper.exe
REM
REM Cargo is not on PATH on this box; it lives in %USERPROFILE%\.cargo\bin.
setlocal
set REPO=%~dp0..
set RS=%REPO%\hopper-rs
set CARGO=%USERPROFILE%\.cargo\bin\cargo.exe

if not exist "%RS%\node.xz" (
  python "%RS%\make-node-runtime.py"
  if errorlevel 1 exit /b 1
)

node "%RS%\make-payload.mjs"
if errorlevel 1 exit /b 1

pushd "%RS%"
"%CARGO%" build --release
if errorlevel 1 (
  popd
  exit /b 1
)
popd

if not exist "%REPO%\dist" mkdir "%REPO%\dist"
copy /y "%RS%\target\release\categoryhopper.exe" "%REPO%\dist\CategoryHopper.exe"
echo built: %REPO%\dist\CategoryHopper.exe
