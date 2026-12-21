@echo off
REM Portable zip: the same files as the installed folder, in one archive.
REM
REM The staged folder itself goes into the archive, so every entry sits under a
REM single top-level CategoryHopper\ folder. Extracting it anywhere gives
REM CategoryHopper\CategoryHopper.exe, not four loose files in the folder the
REM user picked.
REM
REM Run installer\stage.cmd first; this zips stage\CategoryHopper as-is.
setlocal
set REPO=%~dp0..
set STAGE=%REPO%\stage\CategoryHopper
set ZIP=%REPO%\dist\CategoryHopper-2.3.1-portable.zip
if not exist "%STAGE%\CategoryHopper.exe" (
  echo stage\CategoryHopper is missing - run installer\stage.cmd first
  exit /b 1
)
if exist "%ZIP%" del "%ZIP%"
pushd "%REPO%\stage"
"C:\Program Files\7-Zip\7z.exe" a -tzip -mx=9 "%ZIP%" "CategoryHopper"
set RC=%errorlevel%
popd
echo.
dir "%ZIP%"
exit /b %RC%
