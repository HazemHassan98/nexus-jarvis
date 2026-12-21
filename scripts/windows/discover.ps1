<#
  NEXUS / JARVIS - local AI discovery for Windows. READ-ONLY: it installs, downloads and changes nothing.

  Usage (PowerShell, from the nexus folder):
      powershell -ExecutionPolicy Bypass -File scripts\windows\discover.ps1
  Output: prints a summary and writes jarvis-discovery.json in the current folder (paste it back to Claude if you like).
#>
$ErrorActionPreference = 'SilentlyContinue'
$report = [ordered]@{ generated_at = (Get-Date).ToString('o'); machine = $env:COMPUTERNAME; runtimes = @(); hardware = [ordered]@{}; installs = [ordered]@{} }

function Get-Json($url, $timeoutSec = 3) {
  try { return Invoke-RestMethod -Uri $url -Method Get -TimeoutSec $timeoutSec -UseBasicParsing } catch { return $null }
}
function Post-Json($url, $body, $timeoutSec = 5) {
  try { return Invoke-RestMethod -Uri $url -Method Post -Body ($body | ConvertTo-Json -Compress) -ContentType 'application/json' -TimeoutSec $timeoutSec -UseBasicParsing } catch { return $null }
}

Write-Host "`n=== Hardware ===" -ForegroundColor Cyan
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cs = Get-CimInstance Win32_ComputerSystem
$os = Get-CimInstance Win32_OperatingSystem
$report.hardware.cpu = "$($cpu.Name.Trim()) - $($cpu.NumberOfCores) cores / $($cpu.NumberOfLogicalProcessors) threads"
$report.hardware.ram_gb = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
$report.hardware.ram_free_gb = [math]::Round($os.FreePhysicalMemory * 1KB / 1GB, 1)
$report.hardware.os = "$($os.Caption) $($os.Version)"
$gpus = @()
foreach ($g in Get-CimInstance Win32_VideoController) {
  # AdapterRAM is a 32-bit field and is wrong above 4 GB; nvidia-smi / registry below give the real figure.
  $gpus += [ordered]@{ name = $g.Name; driver = $g.DriverVersion; adapter_ram_gb_unreliable = [math]::Round($g.AdapterRAM / 1GB, 1) }
}
$report.hardware.gpus = $gpus
$nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nvsmi) {
  $q = & nvidia-smi --query-gpu=name,memory.total,memory.used,driver_version --format=csv,noheader,nounits 2>$null
  $report.hardware.nvidia = @($q | ForEach-Object { $p = $_.Split(','); [ordered]@{ name = $p[0].Trim(); vram_total_mb = [int]$p[1]; vram_used_mb = [int]$p[2]; driver = $p[3].Trim() } })
  $cuda = (& nvidia-smi 2>$null | Select-String 'CUDA Version:\s*([\d.]+)').Matches.Groups[1].Value
  $report.hardware.cuda_driver_version = $cuda
} else {
  # Real VRAM for any vendor from the display driver registry (QWORD, correct above 4 GB).
  $vram = Get-ItemProperty 'HKLM:\SYSTEM\ControlSet001\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0*' -Name 'HardwareInformation.qwMemorySize' -ErrorAction SilentlyContinue
  $report.hardware.vram_registry_gb = @($vram | ForEach-Object { [math]::Round($_.'HardwareInformation.qwMemorySize' / 1GB, 1) })
}
$report.hardware | Format-List | Out-String | Write-Host

Write-Host "=== Installed runtimes (processes & programs) ===" -ForegroundColor Cyan
$procs = Get-Process | Where-Object { $_.ProcessName -match '^(ollama|ollama app|LM Studio|lms|llama-server|server|koboldcpp|jan|text-generation)' } | Select-Object -ExpandProperty ProcessName -Unique
$report.installs.running_processes = @($procs)
$report.installs.ollama_exe = (Get-Command ollama -ErrorAction SilentlyContinue).Source
$report.installs.lms_cli = (Get-Command lms -ErrorAction SilentlyContinue).Source
$report.installs.llama_server = (Get-Command llama-server -ErrorAction SilentlyContinue).Source
$report.installs.lmstudio_dir = @("$env:LOCALAPPDATA\Programs\LM Studio", "$env:LOCALAPPDATA\LM-Studio") | Where-Object { Test-Path $_ } | Select-Object -First 1
$report.installs.ollama_models_dir = @($env:OLLAMA_MODELS, "$env:USERPROFILE\.ollama\models") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
$report.installs.ollama_host_env = $env:OLLAMA_HOST
$report.installs.python = (Get-Command python -ErrorAction SilentlyContinue).Source
$report.installs.node = (& node --version 2>$null)
$report.installs | Format-List | Out-String | Write-Host

Write-Host "=== Local API endpoints ===" -ForegroundColor Cyan
# Listening TCP ports that belong to known runtimes (also catches custom ports).
$listen = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::', '::1') }
$owners = @{}; foreach ($l in $listen) { $pn = (Get-Process -Id $l.OwningProcess -ErrorAction SilentlyContinue).ProcessName; if ($pn -match 'ollama|LM Studio|lms|llama|kobold|jan|python|node') { $owners["$($l.LocalPort)"] = "$pn ($($l.LocalAddress))" } }
$report.installs.listening_ports = $owners

$candidates = @(
  @{ kind = 'ollama'; url = 'http://127.0.0.1:11434' },
  @{ kind = 'lmstudio'; url = 'http://127.0.0.1:1234/v1' },
  @{ kind = 'llamacpp'; url = 'http://127.0.0.1:8080/v1' },
  @{ kind = 'openai'; url = 'http://127.0.0.1:5000/v1' },
  @{ kind = 'openai'; url = 'http://127.0.0.1:1337/v1' },
  @{ kind = 'openai'; url = 'http://127.0.0.1:8000/v1' }
)
foreach ($port in $owners.Keys) { if (@(11434, 1234, 8080, 5000, 1337, 8000) -notcontains [int]$port) { $candidates += @{ kind = 'openai'; url = "http://127.0.0.1:$port/v1" } } }

foreach ($c in $candidates) {
  $rt = [ordered]@{ kind = $c.kind; url = $c.url; reachable = $false; models = @() }
  if ($c.kind -eq 'ollama') {
    $v = Get-Json "$($c.url)/api/version"
    if ($v) {
      $rt.reachable = $true; $rt.version = $v.version; $rt.openai_compatible = "$($c.url)/v1"
      $tags = Get-Json "$($c.url)/api/tags"
      foreach ($m in $tags.models) {
        $show = Post-Json "$($c.url)/api/show" @{ model = $m.name }
        $ctx = $null; if ($show.model_info) { $ctx = ($show.model_info.PSObject.Properties | Where-Object { $_.Name -like '*.context_length' } | Select-Object -First 1).Value }
        $rt.models += [ordered]@{ name = $m.name; size_gb = [math]::Round($m.size / 1GB, 2); params = $m.details.parameter_size; quant = $m.details.quantization_level; family = $m.details.family; capabilities = @($show.capabilities); tools = (@($show.capabilities) -contains 'tools'); context_length = $ctx }
      }
      $ps = Get-Json "$($c.url)/api/ps"
      $rt.loaded = @($ps.models | ForEach-Object { [ordered]@{ name = $_.name; vram_gb = [math]::Round($_.size_vram / 1GB, 2); total_gb = [math]::Round($_.size / 1GB, 2); on_gpu_pct = if ($_.size) { [math]::Round(100 * $_.size_vram / $_.size) } else { $null } } })
    }
  } else {
    $m = Get-Json "$($c.url)/models"
    if ($m) { $rt.reachable = $true; $rt.models = @($m.data | ForEach-Object { [ordered]@{ name = $_.id } }) }
  }
  $report.runtimes += $rt
  $mark = if ($rt.reachable) { 'ONLINE ' } else { 'offline' }
  Write-Host ("[{0}] {1,-9} {2}" -f $mark, $c.kind, $c.url) -ForegroundColor ($(if ($rt.reachable) { 'Green' } else { 'DarkGray' }))
  foreach ($mm in $rt.models) { Write-Host ("            - {0} {1} {2} {3} {4}" -f $mm.name, $(if ($mm.size_gb) { "$($mm.size_gb) GB" }), $mm.params, $mm.quant, $(if ($c.kind -eq 'ollama') { if ($mm.tools) { 'tools:yes' } else { 'tools:no' } })) }
  if ($rt.loaded) { foreach ($l in $rt.loaded) { Write-Host ("            loaded: {0}  {1} GB in VRAM ({2}% on GPU)" -f $l.name, $l.vram_gb, $l.on_gpu_pct) -ForegroundColor Yellow } }
}

# Streaming check (tiny request, only against a runtime that is already up; uses a model you already have).
$first = $report.runtimes | Where-Object { $_.reachable -and $_.models.Count -gt 0 } | Select-Object -First 1
if ($first -and $first.kind -eq 'ollama') {
  Write-Host "`n=== Streaming check on $($first.models[0].name) (one short prompt) ===" -ForegroundColor Cyan
  try {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $r = Invoke-WebRequest -Uri "$($first.url)/api/chat" -Method Post -UseBasicParsing -TimeoutSec 120 -ContentType 'application/json' -Body (@{ model = $first.models[0].name; stream = $true; messages = @(@{ role = 'user'; content = 'Reply with the single word: ready' }) } | ConvertTo-Json -Depth 5 -Compress)
    $lines = ($r.Content -split "`n" | Where-Object { $_ }).Count
    $report.streaming_check = [ordered]@{ model = $first.models[0].name; ndjson_chunks = $lines; total_ms = $sw.ElapsedMilliseconds; streams = ($lines -gt 1) }
    Write-Host "  $lines streamed chunks in $($sw.ElapsedMilliseconds) ms (includes model load if it was not loaded)"
  } catch { $report.streaming_check = @{ error = $_.Exception.Message }; Write-Host "  failed: $($_.Exception.Message)" -ForegroundColor Red }
}

$report.docker = [ordered]@{ docker_cli = (Get-Command docker -ErrorAction SilentlyContinue).Source; note = 'Inside a container use http://host.docker.internal:<port> instead of 127.0.0.1' }
$out = Join-Path (Get-Location) 'jarvis-discovery.json'
$report | ConvertTo-Json -Depth 8 | Set-Content -Encoding UTF8 $out
Write-Host "`nSaved $out" -ForegroundColor Cyan
if ($report.installs.ollama_host_env -match '0\.0\.0\.0') { Write-Host "WARNING: OLLAMA_HOST=$($report.installs.ollama_host_env) exposes Ollama to your network. NEXUS only needs 127.0.0.1." -ForegroundColor Yellow }
