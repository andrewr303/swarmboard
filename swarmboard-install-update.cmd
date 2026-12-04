@echo off
setlocal EnableExtensions

set "EXIT_CODE=0"

if exist "%~dp0install.ps1" goto :run_local

echo [swarmboard] Downloading install.ps1...
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/andrewr303/swarmboard/main/install.ps1' -OutFile (Join-Path $env:TEMP 'swarmboard-install.ps1')"
if errorlevel 1 (
  echo [swarmboard] error: failed to download install.ps1
  set "EXIT_CODE=1"
  goto :done
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\swarmboard-install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
goto :done

:run_local
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

:done
echo.
pause
exit /b %EXIT_CODE%
