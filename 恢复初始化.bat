@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "STUDIO_NODE=node.exe"
where node.exe >nul 2>nul
if errorlevel 1 set "STUDIO_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
"%STUDIO_NODE%" reset.mjs
set "STUDIO_RESULT=%ERRORLEVEL%"
pause
exit /b %STUDIO_RESULT%
