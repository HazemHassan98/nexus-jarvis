// JARVIS UI end-to-end: real server + mock model + fake voice sidecar + Chromium fake microphone.
// What this proves: UI ↔ server wiring, real state transitions, confirmation gate in the UI, mic permission/indicator/release,
// voice round-trip plumbing, TTS playback state. What it does NOT prove: real STT accuracy, real TTS quality, real model behaviour.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { chromium } = require('playwright');
const { reset, start, pool } = require('../test/helpers');
const cfg = require('../src/assistant/config');
const { mock } = require('../src/assistant/providers');
const { loadScenario } = require('../test/fixtures/scenario');

function wav(ms = 600, sr = 16000) {   // a real, decodable PCM WAV (440 Hz tone)
  const n = Math.floor(sr * ms / 1000), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 12000), 44 + i * 2);
  return b;
}

test('JARVIS: states, citations, confirmation, push-to-talk, voice output, offline recovery', async () => {
  await reset();
  const app = await start();
  const S = await loadScenario(app.call);
  let sttBytes = 0, sttFormat = null;
  const sc = http.createServer((req, res) => {
    if (req.url === '/health') return res.end('{"ok":true,"stt":"fake-stt","tts":"fake-tts"}');
    if (req.url === '/stt') { const parts = []; req.on('data', c => { sttBytes += c.length; parts.push(c); }); return req.on('end', () => { const b = Buffer.concat(parts); sttFormat = { type: req.headers['content-type'], riff: b.toString('ascii', 0, 4), wave: b.toString('ascii', 8, 12), channels: b.readUInt16LE(22), rate: b.readUInt32LE(24), bits: b.readUInt16LE(34) }; res.end('{"text":"What technical issues have I left unresolved?","language":"en","duration":1.1}'); }); }
    if (req.url === '/tts') { req.resume(); return req.on('end', () => { res.setHeader('content-type', 'audio/wav'); res.end(wav()); }); }
    res.statusCode = 404; res.end();
  }).listen(0);
  const vurl = `http://127.0.0.1:${sc.address().port}`;
  await app.call('PUT', '/assistant/config', { provider: { kind: 'mock', model: 'mock-jarvis' }, voice: { stt: { kind: 'sidecar', baseUrl: vurl }, tts: { kind: 'none', baseUrl: vurl }, wake: { enabled: false, phrase: 'hey jarvis' } } });
  const M = mock({ delayMs: 30, script: [
    { match: 'add a task', tool_calls: [{ name: 'create_task', arguments: { title: 'Prototype exact-address matching', project: 'MarkeTrax', priority: 2 } }] },
    { match: 'long answer', text: Array.from({ length: 120 }, (_, i) => `w${i}`).join(' ') },
  ] });
  cfg.setProviderOverride(M);
  const url = app.base.replace(/\/api$/, '');
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 880 } , ...(process.env.TZ ? { timezoneId: process.env.TZ } : {}) });
  await ctx.grantPermissions(['microphone']);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  // Record every core state the UI enters.
  const states = () => page.evaluate(() => [...window.__jarvis.history]);
  try {
    await page.goto(url + '/jarvis.html');
    await page.locator('#llm-state', { hasText: 'ONLINE' }).waitFor();
    assert.equal(await page.locator('#settings').isHidden(), true, 'settings closed on load');

    // 1. Text question → streamed, cited answer from NEXUS memory; states follow the server.
    await page.fill('#input', 'What did we decide about MarkeTrax raw observations?');
    await page.keyboard.press('Enter');
    const answer = page.locator('.msg.assistant').last();
    await answer.locator('.cite').first().waitFor();
    await page.waitForFunction(() => document.body.dataset.state === 'idle');
    const st = await states();
    for (const s of ['processing', 'thinking', 'responding', 'idle']) assert.ok(st.includes(s), `core entered ${s}: ${st}`);
    assert.ok(st.indexOf('processing') < st.indexOf('responding'));
    const href = await answer.locator('.sources a', { hasText: 'Preserve all original observations' }).getAttribute('href');
    assert.equal(href, `/#/?open=decision:${S.decisions[0].id}`, 'citation links to the NEXUS record');

    // 2. Citation deep link opens the record in NEXUS.
    const nexus = await ctx.newPage(); await nexus.goto(url + href);
    await nexus.locator('#drawer h2', { hasText: 'Preserve all original observations' }).waitFor(); await nexus.close();

    // 3. Write tool → confirm card; nothing changes until "Allow once".
    await page.fill('#input', 'add a task for exact-address matching'); await page.keyboard.press('Enter');
    await page.locator('.confirm').waitFor();
    assert.equal((await states()).at(-1), 'awaiting_confirmation');
    assert.equal((await pool.query(`SELECT count(*)::int n FROM task WHERE title='Prototype exact-address matching'`)).rows[0].n, 0);
    await page.locator('#hud-pending', { hasText: '1' }).waitFor();
    await page.locator('.confirm .yes').click();
    await page.locator('.tool .ts.succeeded').last().waitFor();
    await page.waitForFunction(() => document.body.dataset.state === 'idle');
    assert.equal((await pool.query(`SELECT count(*)::int n FROM task WHERE title='Prototype exact-address matching'`)).rows[0].n, 1);

    // 4. Interrupt a long answer with Stop.
    await page.fill('#input', 'give me a long answer'); await page.keyboard.press('Enter');
    await page.locator('#stop').waitFor({ state: 'visible' }); await page.waitForTimeout(400);
    await page.locator('#stop').click();
    await page.locator('.msg.assistant .who small', { hasText: 'interrupted' }).waitFor();

    // 5. Push-to-talk: explicit recording indicator, mic released after the utterance, transcript sent as voice.
    assert.equal(await page.locator('#ptt').isDisabled(), false);
    await page.locator('#ptt').dispatchEvent('pointerdown', { pointerId: 1 });
    await page.locator('#rec-ind').waitFor({ state: 'visible' });
    assert.match(await page.locator('#mic-state').innerText(), /recording/);
    assert.equal((await states()).at(-1), 'listening');
    await page.waitForTimeout(900);
    await page.locator('#ptt').dispatchEvent('pointerup', { pointerId: 1 });
    await page.locator('.msg.user', { hasText: 'What technical issues have I left unresolved?' }).waitFor();
    assert.match(await page.locator('.msg.user').last().innerText(), /🎙/);
    assert.equal(await page.locator('#mic-state').innerText(), 'off', 'microphone released');
    assert.ok(sttBytes > 1500, `audio reached the STT sidecar (${sttBytes} bytes)`);
    assert.deepEqual(sttFormat, { type: 'audio/wav', riff: 'RIFF', wave: 'WAVE', channels: 1, rate: 16000, bits: 16 }, 'browser converted the recording to 16 kHz mono PCM WAV');
    assert.ok((await states()).includes('transcribing'));
    await page.waitForFunction(() => document.body.dataset.state === 'idle');
    const [vm] = (await pool.query(`SELECT source FROM message WHERE content='What technical issues have I left unresolved?'`)).rows;
    assert.equal(vm.source, 'voice');

    // 6. Voice output via the sidecar: the core enters "speaking" while real audio plays.
    await app.call('PUT', '/assistant/config', { voice: { stt: { kind: 'sidecar', baseUrl: vurl }, tts: { kind: 'sidecar', baseUrl: vurl }, wake: { enabled: false, phrase: 'hey jarvis' } } });
    await page.reload(); await page.locator('#llm-state', { hasText: 'ONLINE' }).waitFor();
    await page.evaluate(() => window.__jarvis.history.splice(0));
    await page.fill('#input', 'What should I focus on next?'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__jarvis.history.includes('speaking'), null, { timeout: 8000 });

    // 7. Model goes offline → error state + message; comes back → recovers.
    M.setFail('offline');
    await page.fill('#input', 'Are you there?'); await page.keyboard.press('Enter');
    await page.locator('.msg.assistant.err').last().waitFor();
    await page.waitForFunction(() => document.body.dataset.state === 'error');
    M.setFail(null);
    await app.call('GET', '/assistant/health');   // broadcasts llm_status ok
    await page.waitForFunction(() => document.body.dataset.state === 'idle');
    await page.fill('#input', 'Are you there?'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.body.dataset.state === 'idle' && document.querySelectorAll('.msg.assistant:not(.err)').length >= 4);

    // 8. STT disabled → push-to-talk disabled with an explanation (no silent failure).
    await app.call('PUT', '/assistant/config', { voice: { stt: { kind: 'none', baseUrl: vurl }, tts: { kind: 'none', baseUrl: vurl }, wake: { enabled: false, phrase: 'hey jarvis' } } });
    await page.reload(); await page.locator('#llm-state', { hasText: 'ONLINE' }).waitFor();
    assert.equal(await page.locator('#ptt').isDisabled(), true);
    assert.match(await page.locator('#ptt').getAttribute('title'), /Speech-to-text is off/);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); sc.close(); cfg.setProviderOverride(null); require('../src/assistant').stopScheduler(); await app.close(); await reset(); await pool.end();
  }
});
