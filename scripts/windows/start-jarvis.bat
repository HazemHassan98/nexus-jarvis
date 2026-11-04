@echo off
rem Double-click launcher: starts NEXUS + JARVIS (and the voice sidecar if set up). Localhost only.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-jarvis.ps1" -Voice %*
