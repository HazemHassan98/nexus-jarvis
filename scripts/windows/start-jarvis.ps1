<#
  Starts NEXUS + JARVIS on Windows (localhost only), and optionally the local voice sidecar.
      powershell -ExecutionPolicy Bypass -File scripts\windows\start-jarvis.ps1 [-Voice] [-NoBrowser]
  Prerequisites: Node 20+, PostgreSQL running, `npm install` and `npm run db:migrate` done once (see JARVIS_SETUP_WINDOWS.md).
#>
param([switch]$Voice, [switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root

# Load .env (KEY=VALUE lines) into this process only.
if (Test-Path .env) { Get-Content .env | Where-Object { $_ -match '^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$' } | ForEach-Object { $k, $v = $_ -split '=', 2; [Environment]::SetEnvironmentVariable($k.Trim(), $v.Trim(), 'Process') } }
if (-not $env:HOST) { $env:HOST = '127.0.0.1' }
if (-not $env:PORT) { $env:PORT = '3000' }

# Is a model runtime up? (informational — NEXUS still starts and JARVIS shows "offline" until it is)
foreach ($u in 'http://127.0.0.1:11434/api/version', 'http://127.0.0.1:1234/v1/models', 'http://127.0.0.1:8080/v1/models') {
  try { Invoke-RestMethod $u -TimeoutSec 2 | Out-Null; Write-Host "Model runtime answering at $u" -ForegroundColor Green } catch {}
}

if ($Voice) {
  $py = Join-Path $root 'voice-sidecar\.venv\Scripts\python.exe'
  if (-not (Test-Path $py)) { Write-Host "Voice sidecar venv missing. Run the 'Voice' section of JARVIS_SETUP_WINDOWS.md first." -ForegroundColor Yellow }
  else { Start-Process -FilePath $py -ArgumentList 'server.py' -WorkingDirectory (Join-Path $root 'voice-sidecar') -WindowStyle Minimized; Write-Host 'Voice sidecar starting on http://127.0.0.1:8765' -ForegroundColor Green }
}

if (-not $NoBrowser) { Start-Job -ScriptBlock { param($p) Start-Sleep 3; Start-Process "http://127.0.0.1:$p/jarvis.html" } -ArgumentList $env:PORT | Out-Null }
Write-Host "Starting NEXUS on http://$($env:HOST):$($env:PORT)  (Ctrl+C to stop)" -ForegroundColor Cyan
node src/server.js
