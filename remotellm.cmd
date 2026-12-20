@echo off
rem RemoteLLM: double-click to start the server that the phone app talks to.
rem   remotellm.cmd           - start the server (builds the phone app first if it was never built)
rem   remotellm.cmd --build   - rebuild the phone app, then start the server
rem If the server is already running, nothing is restarted.
rem Stop the server with Ctrl+C in this window.
rem The server runs under server\supervisor.mjs: it starts the server again if it crashes, and
rem "npm run restart" in server\ swaps in a new build, rolling back if it does not start.
rem Keep this file ASCII-only: cmd.exe mangles non-ASCII text in batch files.
chcp 65001 >nul
title RemoteLLM server
setlocal
set "ROOT=%~dp0"

rem Port from server\config.json (created on the first start), 8787 by default.
set "PORT=8787"
if exist "%ROOT%server\config.json" (
  for /f "delims=" %%p in ('node -p "require(process.argv[1]).port" "%ROOT%server\config.json"') do set "PORT=%%p"
)

curl.exe -s -f -m 2 -o nul "http://127.0.0.1:%PORT%/api/health"
if not errorlevel 1 (
  echo RemoteLLM server is already running: http://127.0.0.1:%PORT%
  echo Nothing was restarted.
  pause
  exit /b 0
)

set "BUILD="
if /i "%~1"=="--build" set "BUILD=1"
if not exist "%ROOT%app\dist\index.html" set "BUILD=1"
if defined BUILD (
  pushd "%ROOT%app"
  if not exist node_modules (
    echo Installing app dependencies...
    call npm install || goto :fail
  )
  echo Building the phone app...
  call npm run build || goto :fail
  popd
)

pushd "%ROOT%server"
if not exist node_modules (
  echo Installing server dependencies...
  call npm install || goto :fail
)
echo Building the server...
call npm run build || goto :fail
node supervisor.mjs || goto :fail
popd
exit /b 0

:fail
echo.
echo RemoteLLM did not start, see the messages above.
pause
exit /b 1
