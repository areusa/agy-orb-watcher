@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0"
set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
"%NODE_EXE%" "%ROOT%scripts\launcher.mjs" --interactive %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [agy-orb-watcher] Launch failed with exit code %EXIT_CODE%.
  pause
)
exit /b %EXIT_CODE%
