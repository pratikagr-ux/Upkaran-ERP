@echo off
rem Brings this PC up to date with the latest code, then restarts the agent. Run it as Administrator (right-click > Run as administrator).
rem Needs Git installed. Settings made in the app need no update - only changes to the agent's own code do.
cd /d "%~dp0..\.."
git pull
call npm install
cd agent
call npm install
call npm run build:core
powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 stop
powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 start
powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 status
