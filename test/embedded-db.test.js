// Built-in database start-up when the first port is refused (Windows reserves blocks of ports for Hyper-V/WSL/Docker,
// so PostgreSQL can be refused a port that looks free). Reproduced portably by occupying the port with another socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net'), fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const run = (dir, ports) => JSON.parse(execFileSync(process.execPath, ['-e', `
  const { startEmbeddedDb } = require('./src/embedded-db');
  startEmbeddedDb({ log: () => {} }).then(async db => {
    const { Client } = require('pg'); const c = new Client({ connectionString: db.url }); await c.connect();
    const d = (await c.query('select current_database() d')).rows[0].d; await c.end(); await db.stop();
    console.log(JSON.stringify({ ok: true, port: db.port, db: d }));
  }, e => console.log(JSON.stringify({ ok: false, error: e && e.message })));`],
  { cwd: root, env: { ...process.env, NEXUS_DATA_DIR: dir, NEXUS_DB_PORTS: ports }, timeout: 120000 }).toString().trim().split('\n').pop());
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('refused port: clear error, then recovery on another port with the same data folder and password', { timeout: 240000 }, async () => {
  fs.mkdirSync(path.join(root, '.nexus-test-data'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, '.nexus-test-data', 'portfail-'));
  fs.chmodSync(dir, 0o755);   // mkdtemp makes it owner-only; a dropped-privilege postgres user (Linux root/Docker) must enter it
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => blocker.once('listening', r));
  const blocked = blocker.address().port, free = await freePort();
  try {
    const r1 = run(dir, String(blocked));                       // first start: only a refused port
    assert.equal(r1.ok, false);
    assert.match(r1.error, /could not start on any of the ports/, 'a readable error, not "undefined"');
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8')).password, 'password saved before initdb');
    const r2 = run(dir, `${blocked},${free}`);                  // next start, same folder: falls back, creates the database
    assert.deepEqual(r2, { ok: true, port: free, db: 'nexus' });
    const r3 = run(dir, '');                                    // normal start: remembers the working port
    assert.deepEqual(r3, { ok: true, port: free, db: 'nexus' });
  } finally { blocker.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
