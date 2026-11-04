// Zero-install speech-to-text on Windows: the offline System.Speech recognizer that ships with Windows, driven by
// scripts/windows/stt.ps1. Fixed argv, no shell; the only variable input is a temp file path we created.
// Accuracy is basic compared with Whisper — the faster-whisper sidecar remains the high-quality option.
const path = require('path');
const { execFile } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'windows', 'stt.ps1');

function command() {
  // Test hook: NEXUS_WINDOWS_STT_CMD='["node","fake.js"]' replaces powershell.exe (the PowerShell flags are then ignored).
  if (process.env.NEXUS_WINDOWS_STT_CMD) { const c = JSON.parse(process.env.NEXUS_WINDOWS_STT_CMD); return { exe: c[0], pre: c.slice(1) }; }
  return { exe: 'powershell.exe', pre: [] };
}
const available = () => process.platform === 'win32' || !!process.env.NEXUS_WINDOWS_STT_CMD;

function windowsStt({ wav, selfTest = false, culture = process.env.NEXUS_STT_CULTURE || '' } = {}) {
  const { exe, pre } = command();
  const args = [...pre, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...(selfTest ? ['-SelfTest'] : ['-Wav', wav]), ...(culture ? ['-Culture', culture] : [])];
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: 45000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      let j = null;
      try { j = JSON.parse(String(stdout).trim().split(/\r?\n/).pop()); } catch { /* not JSON */ }
      if (j?.error) return reject(Object.assign(new Error(j.error), { status: 503 }));
      if (!j) return reject(Object.assign(new Error(`Windows speech recognition failed: ${String(stderr || err?.message || 'no output').slice(0, 300)}`), { status: 502 }));
      resolve(j);
    });
  });
}

module.exports = { windowsStt, available };
