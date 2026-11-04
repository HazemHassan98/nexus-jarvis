// Installs node_modules on first run, and again only when package-lock.json changes (i.e. after an update).
// Used by "Start JARVIS.cmd". Production install: dev-only test tools are skipped.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const lock = path.join(root, 'package-lock.json');
const stamp = path.join(root, 'node_modules', '.nexus-lock-hash');
const hash = crypto.createHash('sha256').update(fs.readFileSync(lock)).digest('hex');
let installed = null;
try { installed = fs.readFileSync(stamp, 'utf8').trim(); } catch { /* first run */ }
if (installed === hash && fs.existsSync(path.join(root, 'node_modules', 'embedded-postgres'))) process.exit(0);

console.log('Installing NEXUS dependencies (first run or after an update — about a minute)…');
// npm is a .cmd on Windows; Node requires shell:true to run .cmd files. Arguments are fixed.
const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
if (r.status !== 0) { console.error('npm install failed.'); process.exit(r.status || 1); }
fs.writeFileSync(stamp, hash);
console.log('Dependencies installed.');
