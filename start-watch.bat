@echo off
rem Runs the watcher and restarts it if it crashes.
cd /d %~dp0
:loop
call npm run watch
echo Watcher stopped. Restarting in 10 seconds... (close this window to stop)
timeout /t 10 /nobreak >nul
goto loop
