@echo off
rem ============================================================================
rem  NEXUS + JARVIS - double-click to start. Everything below is automatic:
rem   1. Node.js 20.12+          (installed with winget if missing)
rem   2. Visual C++ runtime      (needed by the built-in database; installed with winget if missing)
rem   3. App dependencies        (npm, first run / after an update; includes the built-in PostgreSQL)
rem   4. Database, migrations, your model runtime, voice, server -> opens JARVIS in your browser
rem  Your data is kept in %LOCALAPPDATA%\NEXUS (survives updating or re-downloading this folder).
rem  Close this window (or press Ctrl+C) to stop NEXUS.
rem ============================================================================
setlocal EnableExtensions
title NEXUS / JARVIS
cd /d "%~dp0"

rem ---- 1. Node.js -------------------------------------------------------------
where node >nul 2>nul
if errorlevel 1 call :install_node
where node >nul 2>nul
if errorlevel 1 goto :no_node
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>20||(a===20&&b>=12)?0:1)"
if errorlevel 1 (
  echo Your Node.js is older than 20.12 - updating it with winget...
  winget upgrade -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
)

rem ---- 2. Visual C++ runtime (PostgreSQL for Windows is built with MSVC) ---------
if not exist "%SystemRoot%\System32\vcruntime140_1.dll" call :install_vcredist
if not exist "%SystemRoot%\System32\msvcp140.dll" call :install_vcredist

rem ---- 3. Dependencies ----------------------------------------------------------
node scripts\ensure-deps.js
if errorlevel 1 goto :deps_failed

rem ---- 4. Start ----------------------------------------------------------------
node src\main.js
if errorlevel 1 pause
exit /b 0

:install_node
echo Node.js was not found. Installing Node.js LTS with winget (Windows' built-in package manager)...
winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
set "PATH=%ProgramFiles%\nodejs;%PATH%"
exit /b 0

:install_vcredist
if defined VCREDIST_TRIED exit /b 0
set VCREDIST_TRIED=1
echo Installing the Microsoft Visual C++ runtime (needed by the built-in database)...
winget install -e --id Microsoft.VCRedist.2015+.x64 --silent --accept-package-agreements --accept-source-agreements
exit /b 0

:no_node
echo.
echo Node.js could not be installed automatically (winget is missing or was blocked).
echo Install the LTS version from https://nodejs.org , then double-click this file again.
pause
exit /b 1

:deps_failed
echo.
echo Installing the app's dependencies failed. Check your internet connection and double-click this file again.
pause
exit /b 1
