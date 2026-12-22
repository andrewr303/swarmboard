@echo off
REM Swarmboard installer/updater for Windows. Runs install.ps1 from this folder, or downloads it, and passes
REM every argument through. It pauses at the end so a double-clicked window stays open. Set
REM SWARMBOARD_NO_PAUSE=1 (any value) to skip that pause when CI, an agent harness or Start-Process runs it.
setlocal EnableExtensions

set "EXIT_CODE=0"

if exist "%~dp0install.ps1" goto :run_local

echo [swarmboard] Downloading install.ps1...
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/andrewr303/swarmboard/main/install.ps1' -OutFile (Join-Path $env:TEMP 'swarmboard-install.ps1')"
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
if not defined SWARMBOARD_NO_PAUSE pause
exit /b %EXIT_CODE%
