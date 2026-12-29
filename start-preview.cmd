@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "STUDIO_NODE=node.exe"
where node.exe >nul 2>nul
if errorlevel 1 set "STUDIO_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined CODEX_BIN (
  where codex.exe >nul 2>nul
  if errorlevel 1 (
    for /f "delims=" %%D in ('dir "%LOCALAPPDATA%\OpenAI\Codex\bin" /b /ad /o-d 2^>nul') do (
      if not defined CODEX_BIN if exist "%LOCALAPPDATA%\OpenAI\Codex\bin\%%D\codex.exe" set "CODEX_BIN=%LOCALAPPDATA%\OpenAI\Codex\bin\%%D\codex.exe"
    )
  )
)
"%STUDIO_NODE%" preview.mjs --launcher %1
set "STUDIO_RESULT=%ERRORLEVEL%"
if "%STUDIO_RESULT%"=="10" (
  pause
  exit /b 0
)
if not "%STUDIO_RESULT%"=="0" pause
exit /b %STUDIO_RESULT%
