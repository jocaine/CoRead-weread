@echo off
rem Build a frontend extension test package from the current working tree.
rem Output: installer\build\test\CoRead-<extension version>-extension-test-<timestamp>.zip
rem Does not bump any version and does not touch the store package.
rem ASCII-only on purpose: cmd.exe reads .cmd with the system ANSI code page.
setlocal
title CoRead extension test package
pushd "%~dp0.."
if errorlevel 1 goto :directory_error

node "%~dp0pack-store-extension.cjs" --test
if errorlevel 1 goto :build_error

echo.
echo Extension test package created. Output folder:
echo   %~dp0build\test
echo.
echo Versions were NOT changed. This package is for testing only.
echo.
popd
pause
exit /b 0

:build_error
echo.
echo Extension test package build failed. Read the message above.
echo.
popd
pause
exit /b 1

:directory_error
echo Could not open the repository folder.
pause
exit /b 1
