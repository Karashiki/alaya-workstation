@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set "STUDIO_NODE=node.exe"
where node.exe >nul 2>nul
if errorlevel 1 set "STUDIO_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
"%STUDIO_NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 (
  echo Node.js 24 or later is required. No files were changed.
  pause
  exit /b 1
)
"%STUDIO_NODE%" "%~dp0update.mjs"
set "STUDIO_RESULT=%ERRORLEVEL%"
pause
exit /b %STUDIO_RESULT%
