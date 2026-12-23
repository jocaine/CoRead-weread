@echo off
rem Build Windows first. Build the store ZIP only for a new extension version.
rem   1) CoRead-<backend version>-portable.zip       (Windows portable package)
rem   2) CoRead-<extension version>-browser-store.zip (browser store extension)
rem Output folder: installer\build\out
rem Extra arguments are passed to pack-portable-zip.ps1, e.g. -NodeDir <dir>.
rem This file is ASCII-only on purpose: cmd.exe reads .cmd with the system ANSI code page.
setlocal
title CoRead release packages
pushd "%~dp0.."
if errorlevel 1 goto :directory_error

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0pack-portable-zip.ps1" %*
set "PACK_EXIT=%ERRORLEVEL%"
if not "%PACK_EXIT%"=="0" goto :build_error

node "%~dp0pack-store-extension.cjs" --if-new
if errorlevel 1 goto :store_error

echo.
echo Release build completed. Output folder:
echo   %~dp0build\out
echo.
popd
pause
exit /b 0

:store_error
echo.
echo Store extension package failed. Read the message above.
echo.
popd
pause
exit /b 1

:build_error
echo.
echo Portable package failed. Read the message above.
echo.
popd
pause
exit /b %PACK_EXIT%

:directory_error
echo Could not open the repository folder.
pause
exit /b 1
