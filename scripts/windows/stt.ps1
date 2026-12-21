<#
  Offline speech-to-text with the recognizer built into Windows (System.Speech). Called by NEXUS; prints one JSON line.
    stt.ps1 -Wav <16 kHz mono PCM wav> [-Culture en-US]
    stt.ps1 -SelfTest        # speaks a phrase with the built-in Windows voice into a temp WAV, then recognizes it
  Nothing is installed or downloaded.
#>
param([string]$Wav = '', [string]$Culture = '', [switch]$SelfTest)
$ErrorActionPreference = 'Stop'
function Out-Json($o) { $o | ConvertTo-Json -Compress -Depth 4 }
try {
  Add-Type -AssemblyName System.Speech
  $recs = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  if (-not $recs -or $recs.Count -eq 0) { Out-Json @{ error = 'No Windows speech recognizer is installed. Add a speech language in Settings > Time & language > Speech, or use the faster-whisper sidecar.' }; exit 0 }
  $info = $null
  if ($Culture) { $info = $recs | Where-Object { $_.Culture.Name -eq $Culture } | Select-Object -First 1 }
  if (-not $info) { $info = $recs | Where-Object { $_.Culture.Name -eq [Globalization.CultureInfo]::CurrentUICulture.Name } | Select-Object -First 1 }
  if (-not $info) { $info = $recs | Where-Object { $_.Culture.Name -like 'en-*' } | Select-Object -First 1 }
  if (-not $info) { $info = $recs[0] }

  $expected = $null; $tempMade = $false
  if ($SelfTest) {
    $expected = 'what are my priorities today'
    $Wav = Join-Path ([IO.Path]::GetTempPath()) ('nexus-stt-selftest-' + [guid]::NewGuid().ToString('N') + '.wav'); $tempMade = $true
    $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $synth.SetOutputToWaveFile($Wav, $fmt); $synth.Speak($expected); $synth.SetOutputToNull(); $synth.Dispose()
  }
  if (-not $Wav -or -not (Test-Path -LiteralPath $Wav)) { Out-Json @{ error = 'No audio file was given.' }; exit 0 }

  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($info)
  $parts = New-Object System.Collections.Generic.List[string]; $confs = New-Object System.Collections.Generic.List[double]
  try {
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    $engine.SetInputToWaveFile($Wav)
    $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(10)
    $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(800)
    while ($true) {
      try { $r = $engine.Recognize() } catch { break }   # end of the audio stream
      if ($null -eq $r) { break }
      $parts.Add($r.Text); $confs.Add($r.Confidence)
    }
  } finally { $engine.Dispose() }

  $text = ($parts -join ' ').Trim()
  $o = [ordered]@{ text = $text; confidence = $(if ($confs.Count) { [math]::Round(($confs | Measure-Object -Average).Average, 2) } else { $null }); culture = $info.Culture.Name; engine = 'windows-sapi' }
  if ($SelfTest) { $o.expected = $expected; $o.ok = ($text.ToLower() -match 'priorit'); if ($tempMade) { Remove-Item -LiteralPath $Wav -ErrorAction SilentlyContinue } }
  Out-Json $o
} catch {
  Out-Json @{ error = "Windows speech recognition failed: $($_.Exception.Message)" }
}
