@echo off
rem Build a backend/portable test package without bumping any version.
rem Output: installer\build\test\CoRead-<backend version>-test-<timestamp>.zip
rem Extension uses the normal release rule; for an extension-only test package
rem run Build-Test-Extension.cmd. This is NOT a release.
rem Extra arguments are passed to pack-portable-zip.ps1, e.g. -NodeDir <dir>.
rem ASCII-only on purpose: cmd.exe reads .cmd with the system ANSI code page.
setlocal
title CoRead test package
pushd "%~dp0.."
if errorlevel 1 goto :directory_error

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0pack-portable-zip.ps1" -Test %*
set "PACK_EXIT=%ERRORLEVEL%"
if not "%PACK_EXIT%"=="0" goto :build_error

echo.
echo Test package created. Output folder:
echo   %~dp0build\test
echo.
echo Versions were NOT changed. This package is for testing only.
echo.
popd
pause
exit /b 0

:build_error
echo.
echo Test package build failed. Read the message above.
echo.
popd
pause
exit /b %PACK_EXIT%

:directory_error
echo Could not open the repository folder.
pause
exit /b 1
