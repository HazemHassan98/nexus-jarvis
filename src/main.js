// Zero-configuration entry point (`npm start`, "Start JARVIS.cmd"). In order:
//  1. Database — your own PostgreSQL if DATABASE_URL is set, otherwise the built-in one (started/created automatically).
//  2. Migrations — applied automatically (idempotent).
//  3. Model runtime — if Ollama or LM Studio is installed but not running, start its local API (nothing is downloaded).
//  4. Voice — start the faster-whisper/Kokoro sidecar if it has been set up; otherwise Windows' built-in speech is used.
//  5. Server — localhost only; then JARVIS picks your installed model and self-tests it in the background.
//  6. Browser — opens JARVIS (set NEXUS_NO_BROWSER=1 to skip).
require('./env');
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn, spawnSync } = require('child_process');

const log = m => console.log(m);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const up = async (url, ms = 1500) => { try { return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok; } catch { return false; } };
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const children = [];

async function ensureRuntime() {
  const urls = { ollama: 'http://127.0.0.1:11434/api/version', lmstudio: 'http://127.0.0.1:1234/v1/models', llamacpp: 'http://127.0.0.1:8080/v1/models' };
  for (const [k, u] of Object.entries(urls)) if (await up(u)) { log(`[jarvis] model runtime already running: ${k}`); return k; }
  if (process.env.NEXUS_START_RUNTIME === '0') return null;
  const which = cmd => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore', windowsHide: true }).status === 0;
  const tryStart = async (name, exe, args, url) => {
    try {
      const c = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); c.unref();
      for (let i = 0; i < 30; i++) { if (await up(url)) { log(`[jarvis] started ${name}`); process.env.NEXUS_RUNTIME_STARTED = name; return true; } await sleep(500); }
    } catch { /* not startable */ }
    return false;
  };
  // Ollama: `ollama serve` starts just the local API (the tray app normally does this).
  let ollama = which('ollama') ? 'ollama' : null;
  if (!ollama && process.platform === 'win32') { const p = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'); if (fs.existsSync(p)) ollama = p; }
  if (ollama && await tryStart('Ollama', ollama, ['serve'], urls.ollama)) return 'ollama';
  // LM Studio: its CLI can start the local server (models load on first request when JIT loading is on, the default).
  let lms = which('lms') ? 'lms' : null;
  if (!lms) { const p = path.join(os.homedir(), '.lmstudio', 'bin', process.platform === 'win32' ? 'lms.exe' : 'lms'); if (fs.existsSync(p)) lms = p; }
  if (lms) { spawnSync(lms, ['server', 'start'], { stdio: 'ignore', windowsHide: true, timeout: 30000 }); for (let i = 0; i < 20; i++) { if (await up(urls.lmstudio)) { log('[jarvis] started the LM Studio server'); process.env.NEXUS_RUNTIME_STARTED = 'lmstudio'; return 'lmstudio'; } await sleep(500); } }
  log('[jarvis] no model runtime is running yet — JARVIS will connect automatically as soon as Ollama / LM Studio / llama.cpp is started.');
  return null;
}

async function startSidecarIfSetUp() {
  const dir = path.join(__dirname, '..', 'voice-sidecar');
  const py = process.platform === 'win32' ? path.join(dir, '.venv', 'Scripts', 'python.exe') : path.join(dir, '.venv', 'bin', 'python');
  if (!fs.existsSync(py) || process.env.NEXUS_VOICE_AUTOSTART === '0') return false;
  const url = (process.env.NEXUS_VOICE_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  if (!(await up(url + '/health'))) {
    const c = spawn(py, ['server.py'], { cwd: dir, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); children.push(c);
    for (let i = 0; i < 20 && !(await up(url + '/health')); i++) await sleep(500);
  }
  if (await up(url + '/health')) {
    // Use it unless the user already chose something else (env defaults are read when the config module loads).
    process.env.NEXUS_STT ||= 'sidecar'; process.env.NEXUS_TTS ||= 'sidecar'; process.env.NEXUS_SIDECAR_STARTED = '1';
    log(`[voice] local voice sidecar running at ${url}`); return true;
  }
  log('[voice] the voice sidecar is set up but did not start — using Windows speech instead'); return false;
}

function openBrowser(url) {
  if (process.env.NEXUS_NO_BROWSER === '1') return;
  const cmd = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? ['xdg-open', [url]] : null;
  if (cmd) { const c = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, windowsHide: true }); c.on('error', () => {}); c.unref(); }
}

async function windowsVoiceSelfTest() {
  const cfgMod = require('./assistant/config');
  const cfg = await cfgMod.getConfig();
  if (cfg.voice.stt.kind !== 'windows' || !require('./assistant/winstt').available()) return;
  try { const r = await require('./assistant/winstt').windowsStt({ selfTest: true }); await cfgMod.setConfig({ voice_selftest: { ...r, at: new Date().toISOString() } }); log(`[voice] Windows speech self-test: ${r.ok ? 'passed' : `heard "${r.text}"`}`); }
  catch (e) { await cfgMod.setConfig({ voice_selftest: { ok: false, error: e.message, at: new Date().toISOString() } }); log(`[voice] Windows speech self-test failed: ${e.message}`); }
}

(async () => {
  // 1. Database
  let db = null;
  if (!process.env.DATABASE_URL) {
    db = await require('./embedded-db').startEmbeddedDb({ log });
    process.env.DATABASE_URL = db.url; process.env.NEXUS_DB_MODE = 'embedded'; process.env.NEXUS_DB_DIR = db.dir;
  } else process.env.NEXUS_DB_MODE = 'external';
  const { pool } = require('./db');
  try { await pool.query('SELECT 1'); }
  catch (e) { throw new Error(`Cannot connect to the database: ${e.message}.${db ? '' : ' DATABASE_URL is set in your environment or .env — fix it, or remove it to use the built-in database.'}`); }
  // 2. Migrations
  const applied = await require('./migrate').migrate(pool, 'up', () => {});
  if (applied.length) log(`[db] applied migrations: ${applied.join(', ')}`);
  // Already running in another window? Just open it.
  if (await up(`http://127.0.0.1:${PORT}/api/health`)) { log(`NEXUS is already running on port ${PORT} — opening it.`); openBrowser(`http://127.0.0.1:${PORT}/jarvis.html`); await pool.end(); if (db && !db.reused) await db.stop(); return; }
  // 3–4. Model runtime + voice
  await ensureRuntime();
  await startSidecarIfSetUp();
  // 5. Server
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
  if (!isLocal && (process.env.NEXUS_TOKEN || '').length < 24) throw new Error(`Refusing to listen on ${HOST} without NEXUS_TOKEN (≥24 chars). NEXUS is a private dashboard.`);
  const { createServer } = require('./server');
  const assistant = require('./assistant');
  const server = createServer();
  await new Promise((res, rej) => { server.once('error', rej); server.listen(PORT, HOST, res); });
  const url = `http://${HOST === '::1' ? '[::1]' : HOST}:${PORT}`;
  log(`\nNEXUS is running:  ${url}\nJARVIS:            ${url}/jarvis.html\nDatabase:          ${db ? `built-in (${db.dir})` : 'your PostgreSQL (DATABASE_URL)'}\nStop with Ctrl+C or by closing this window.\n`);
  assistant.startScheduler();
  assistant.checkLlm().catch(() => {});
  windowsVoiceSelfTest().catch(() => {});
  openBrowser(`${url}/jarvis.html`);
  // Shutdown
  let closing = false;
  const shutdown = async () => {
    if (closing) return; closing = true;
    assistant.stopScheduler(); server.close();
    for (const c of children) { try { c.kill(); } catch { /* gone */ } }
    await pool.end().catch(() => {});
    if (db && !db.reused) await db.stop();
    process.exit(0);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(s, shutdown);   // SIGHUP/SIGBREAK: console window closed on Windows
})().catch(e => {
  console.error(`\nNEXUS could not start: ${(e && e.message) || String(e || 'unknown error (see the lines above)')}\n`);
  for (const c of children) { try { c.kill(); } catch { /* gone */ } }
  process.exit(1);
});
