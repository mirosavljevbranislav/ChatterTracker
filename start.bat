@echo off
cd /d "%~dp0"
rem Uses the portable Node in the "node" folder if present, otherwise the Node.js installed on this PC.
set "NODE=node"
set "PORT=3456"
if exist "%~dp0node\node.exe" set "NODE=%~dp0node\node.exe"
echo Starting Chatter Sales Tracker...
start "" /min cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3456"
"%NODE%" --no-warnings server\server.js
pause
