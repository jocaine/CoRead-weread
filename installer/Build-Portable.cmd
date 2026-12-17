@echo off
setlocal
title CoRead portable package

rem Build from the repository, regardless of the current working directory.
pushd "%~dp0.."
if errorlevel 1 goto :directory_error

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0pack-portable-zip.ps1"
set "PACK_EXIT=%ERRORLEVEL%"
echo.
if not "%PACK_EXIT%"=="0" goto :build_error

echo Package created. Output folder:
echo "%~dp0build\out"
echo.
popd
pause
exit /b 0

:build_error
echo Build failed. Read the message above.
echo.
popd
pause
exit /b %PACK_EXIT%

:directory_error
echo Could not open the repository folder.
pause
exit /b 1
