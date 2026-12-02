@echo off
setlocal
set "CLI_DIR=%~dp0"
set "APP_ROOT=%CLI_DIR%..\.."
set "NODE_BIN="
if exist "%APP_ROOT%\runtime\win-arm64\bin\node.exe" set "NODE_BIN=%APP_ROOT%\runtime\win-arm64\bin\node.exe"
if exist "%APP_ROOT%\runtime\win-x64\bin\node.exe" set "NODE_BIN=%APP_ROOT%\runtime\win-x64\bin\node.exe"
if "%NODE_BIN%"=="" set "NODE_BIN=node"
"%NODE_BIN%" "%CLI_DIR%cuko.cjs" %*
exit /b %ERRORLEVEL%
