// Zero-touch startup, end to end: `node src/main.js` with NO database configured and NO model runtime running.
// Expect: built-in PostgreSQL is created + migrated, JARVIS waits for a runtime, connects by itself when one appears,
// chooses the right installed model (not the embedding model), self-tests it, keeps data across restarts,
// does not re-test on restart, and a second launch just opens the running instance.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), net = require('net');
const { startFakeOllama } = require('./fixtures/fake-ollama');

const root = path.join(__dirname, '..');
const DATA = path.join(root, '.nexus-test-data', `boot-${process.pid}`);
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch { /* not yet */ } await sleep(300); } throw new Error(`timed out waiting for ${what}`); }

function startMain(port, runtimeUrl, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NEXUS_DATA_DIR: DATA, PORT: String(port), NEXUS_NO_BROWSER: '1', NEXUS_START_RUNTIME: '0',
    NEXUS_VOICE_AUTOSTART: '0', NEXUS_DISCOVERY_ONLY: '1', NEXUS_DISCOVERY_URLS: `ollama=${runtimeUrl}`, NEXUS_AUTOCONFIG_RETRY_S: '1',
    NEXUS_ENV_FILE: path.join(DATA, 'none.env'), NEXUS_LLM_HEALTH_EVERY_S: '2', ...extra };
  const child = spawn(process.execPath, ['src/main.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => (out += d)); child.stderr.on('data', d => (out += d));
  const exited = new Promise(r => child.on('exit', code => r(code)));
  return { child, out: () => out, exited };
}
const get = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}/api${p}`); if (!r.ok) throw new Error(`${p} → ${r.status}`); return r.json(); };
const post = async (port, p, b) => (await fetch(`http://127.0.0.1:${port}/api${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();

test('zero-touch startup: built-in DB, waits for a runtime, auto-selects + self-tests, survives restart', { timeout: 180000 }, async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const port = await freePort(), runtimePort = await freePort();
  const runtimeUrl = `http://127.0.0.1:${runtimePort}`;
  let fake, a, b;
  try {
    // 1. Nothing running yet.
    a = startMain(port, runtimeUrl);
    await until(() => get(port, '/health'), 60000, 'server up');
    assert.match(a.out(), /creating the built-in database/);
    const d0 = await until(async () => { const d = await get(port, '/assistant/diagnostics'); return d.model.auto_selected?.ok === false && d; }, 20000, 'no-runtime status');
    assert.equal(d0.database.mode, 'embedded');
    assert.match(d0.model.auto_selected.reason, /JARVIS will connect automatically/);

    // 2. The runtime starts later → JARVIS connects on its own.
    fake = await startFakeOllama({ port: runtimePort });
    const d1 = await until(async () => { const d = await get(port, '/assistant/diagnostics'); return d.model.calibration?.ok && d; }, 60000, 'auto-select + self-test');
    assert.equal(d1.model.provider.model, 'qwen2.5:7b', 'tool-capable chat model chosen, not the newer embedding model');
    assert.match(d1.model.auto_selected.reason, /tool calling/);
    assert.equal(d1.model.calibration.tool_mode, 'native');
    assert.equal(d1.model.calibration.results.native.ok, 2);
    assert.equal(d1.model.calibration.streaming, true);
    assert.equal(d1.model.calibration.results.grounding.cites_record, true);
    assert.equal(d1.model.calibration.context_budget, 8192);
    const chats = fake.requests.filter(r => r.url === '/api/chat');
    assert.ok(chats.length >= 3 && chats.every(r => r.body.options.num_ctx === 8192), 'every probe sent num_ctx');
    assert.ok(!fake.requests.some(r => r.url === '/api/pull' || r.url === '/api/create' || r.url === '/api/delete'), 'nothing downloaded, created or deleted in the runtime');
    const health = await until(async () => { const h = await get(port, '/assistant/health'); return h.ok && h; }, 20000, 'model healthy');
    assert.equal(health.model, 'qwen2.5:7b');
    const notes = await get(port, '/notifications');
    assert.ok(notes.some(n => /Connected to your local model: qwen2.5:7b/.test(n.title)));
    assert.ok(notes.some(n => /Self-test passed/.test(n.title)));

    // 3. Real conversation through the auto-configured model, with retrieval.
    await post(port, '/projects', { name: 'Boot persistence check', description: 'created before restart' });
    const conv = await post(port, '/assistant/conversations', {});
    const turn = await post(port, `/assistant/conversations/${conv.id}/messages`, { text: 'What did we decide about matching?' });
    assert.equal(turn.status, 'complete'); assert.match(turn.message.content, /normalised address/);

    // 4. A second launch while running just opens the running instance.
    const second = startMain(port, runtimeUrl);
    assert.equal(await second.exited, 0); assert.match(second.out(), /already running/);

    // 5. Restart: data kept, no re-test, database stopped cleanly in between.
    a.child.kill('SIGTERM'); assert.equal(await a.exited, 0);
    const calAt = d1.model.calibration.at;
    b = startMain(port, runtimeUrl);
    await until(() => get(port, '/health'), 60000, 'server up again');
    assert.doesNotMatch(b.out(), /creating the built-in database/);
    const projects = await get(port, '/projects');
    assert.ok(projects.some(p => p.name === 'Boot persistence check'), 'data survived restart');
    await sleep(2500);
    assert.equal((await get(port, '/assistant/diagnostics')).model.calibration.at, calAt, 'not re-tested on restart');
  } finally {
    for (const p of [a, b]) if (p && p.child.exitCode === null) { p.child.kill('SIGTERM'); await p.exited; }
    if (fake) await fake.close();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
});

test('model choice: loaded beats tool-capable beats recent; embedding models never chosen', async () => {
  const { chooseModel } = require('../src/assistant/autoconfig');
  const rt = (kind, models, loaded = []) => ({ kind, baseUrl: kind === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234/v1', reachable: true, models, loaded: loaded.map(id => ({ id })) });
  const m = (id, tools, t, embedding_only = false) => ({ id, modified_at: t, capabilities: { tools, embedding_only } });
  let c = await chooseModel([rt('ollama', [m('mxbai-embed-large', false, '2026-11-01', true), m('mistral:7b', false, '2026-10-20'), m('qwen3:8b', true, '2026-09-01')])]);
  assert.equal(c.model, 'qwen3:8b'); assert.match(c.reason, /tool calling/);
  c = await chooseModel([rt('ollama', [m('mistral:7b', false, '2026-10-20'), m('qwen3:8b', true, '2026-09-01')], ['mistral:7b'])]);
  assert.equal(c.model, 'mistral:7b'); assert.match(c.reason, /already loaded/);
  c = await chooseModel([rt('ollama', [m('nomic-embed-text', null, '2026-11-01')])]);
  assert.equal(c, null, 'only an embedding model → nothing to chat with');
  c = await chooseModel([{ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', reachable: false }]);
  assert.equal(c, null);
});
