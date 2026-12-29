@echo off
call "%~dp0start-preview.cmd" --stop
exit /b %ERRORLEVEL%
