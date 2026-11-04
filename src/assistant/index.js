// Mounts the assistant HTTP API on the NEXUS Express app and the real-time WebSocket on the HTTP server.
const express = require('express');
const crypto = require('crypto');
const { z } = require('zod');
const { WebSocketServer } = require('ws');
const { pool } = require('../db');
const cfgMod = require('./config');
const conv = require('./conversation');
const { TOOLS, toolDefinitions, systemStatus } = require('./tools');
const { createProvider } = require('./providers');
const radar = require('../intel/radar');

const uuid = z.string().uuid();
const sockets = new Set();
function broadcast(evt) { const s = JSON.stringify(evt); for (const ws of sockets) if (ws.readyState === 1) ws.send(s); }

// ---------------------------------------------------------------- LLM status (cached, polled) for the HUD
let llmStatus = { ok: false, checked_at: null, error: 'not checked yet' };
async function checkLlm() {
  try {
    const { provider, model } = await cfgMod.activeProvider();
    const h = await provider.health();
    const models = await provider.listModels();
    const installed = models.some(m => m.id === model);
    llmStatus = { ok: installed, kind: provider.kind, model, latency_ms: h.latency_ms, version: h.version, checked_at: new Date(), error: installed ? undefined : `Model "${model}" is not installed on this runtime` };
  } catch (e) { llmStatus = { ok: false, checked_at: new Date(), error: e.message, code: e.code }; }
  broadcast({ type: 'llm_status', status: llmStatus });
  return llmStatus;
}

// ---------------------------------------------------------------- notifications + optional scheduler
async function notify({ kind, title, body = '', ref = null, dedupe_key = null, due_at = null }) {
  const r = (await pool.query(`INSERT INTO notification (kind, title, body, ref, dedupe_key, due_at) VALUES ($1,$2,$3,$4,$5, coalesce($6, now())) ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`, [kind, title.slice(0, 300), body, ref ? JSON.stringify(ref) : null, dedupe_key, due_at])).rows[0];
  if (r && new Date(r.due_at) <= new Date()) broadcast({ type: 'notification', notification: r });
  return r;
}
async function radarToNotifications() {
  await radar.runRadar();
  for (const r of await radar.listRecs('open')) if (r.priority <= 2) await notify({ kind: 'radar', title: r.title, body: r.suggested_action, ref: r.evidence[0] ? { type: r.evidence[0].type, id: r.evidence[0].id } : null, dedupe_key: 'radar:' + r.fingerprint });
}
const timers = [];
function startScheduler() {
  const every = Number(process.env.NEXUS_RADAR_EVERY_MIN || 0);
  if (every > 0) timers.push(setInterval(() => radarToNotifications().catch(e => console.error('[scheduler] radar', e.message)), every * 60000));
  // Deliver reminders that have become due (checked every 30 s; local only, no OS integration).
  let last = new Date();
  timers.push(setInterval(async () => {
    try { const now = new Date(); const due = (await pool.query(`SELECT * FROM notification WHERE read_at IS NULL AND due_at > $1 AND due_at <= $2`, [last, now])).rows; last = now; for (const n of due) broadcast({ type: 'notification', notification: n }); } catch { /* db down: retry next tick */ }
  }, 30000));
  timers.push(setInterval(() => checkLlm().catch(() => {}), Number(process.env.NEXUS_LLM_HEALTH_EVERY_S || 20) * 1000));
  // Zero-touch: choose a model / self-test now, then keep retrying quietly until a model runtime is available.
  if (process.env.NEXUS_AUTOCONFIG !== '0') {
    autoEnabled = true;
    runAuto();
    timers.push(setInterval(async () => {
      const c = await cfgMod.getConfig().catch(() => null);
      if (c && c.provider.kind !== 'mock' && (!c.provider.model || !c.calibration || c.calibration.model !== c.provider.model)) runAuto();
    }, Number(process.env.NEXUS_AUTOCONFIG_RETRY_S || 60) * 1000));
  }
  timers.forEach(t => t.unref?.());
}
let autoEnabled = false;
function runAuto(opts = {}) {
  return require('./autoconfig').autoConfigure({ ...opts, notify, log: m => console.log(m) })
    .then(s => { broadcast({ type: 'autoconfig', status: s }); checkLlm().catch(() => {}); return s; })
    .catch(e => { console.error('[jarvis] auto-setup:', e.message); return { ok: false, error: e.message }; });
}

// ---------------------------------------------------------------- HTTP routes
function mount(app, h) {
  app.get('/api/assistant/config', h(async () => { const c = await cfgMod.getConfig(); return { ...c, provider: { ...c.provider, apiKey: c.provider.apiKey ? '••••' : '' }, in_docker: cfgMod.IN_DOCKER }; }));
  app.put('/api/assistant/config', h(async req => {
    const S = z.object({
      provider: z.object({ kind: z.enum(['ollama', 'lmstudio', 'llamacpp', 'openai', 'mock']), baseUrl: z.string().max(300).optional(), model: z.string().max(200).optional(), apiKey: z.string().max(300).optional() }).optional(),
      tool_mode: z.enum(['auto', 'native', 'prompt', 'off']).optional(),
      persona: z.object({ name: z.string().trim().min(1).max(40), style: z.enum(['default', 'concise', 'formal', 'warm', 'custom']), custom: z.string().max(1500).optional() }).optional(),
      voice: z.object({ stt: z.object({ kind: z.enum(['none', 'windows', 'sidecar']), baseUrl: z.string().max(300) }), tts: z.object({ kind: z.enum(['none', 'browser', 'sidecar']), baseUrl: z.string().max(300), voice: z.string().max(100).optional() }), wake: z.object({ enabled: z.boolean(), phrase: z.string().max(60) }) }).optional(),
      desktop_tools: z.boolean().optional(),
      context_tokens: z.number().int().min(1024).max(262144).nullable().optional(),
      reasoning: z.enum(['auto', 'off']).optional(),
    }).strict();
    const patch = S.parse(req.body);
    if (patch.provider) {
      if (patch.provider.baseUrl) await cfgMod.assertLocalEndpoint(patch.provider.baseUrl);
      const cur = (await cfgMod.getConfig()).provider;
      if (patch.provider.apiKey === '••••') patch.provider.apiKey = cur.apiKey;
      if (patch.provider.kind !== cur.kind && !patch.provider.baseUrl) patch.provider.baseUrl = '';
    }
    if (patch.voice) { await cfgMod.assertLocalEndpoint(patch.voice.stt.baseUrl); await cfgMod.assertLocalEndpoint(patch.voice.tts.baseUrl); }
    const before = (await cfgMod.getConfig()).provider.model;
    await cfgMod.setConfig(patch);
    checkLlm().catch(() => {});
    if (autoEnabled && patch.provider?.model && patch.provider.model !== before) setImmediate(() => runAuto({ recalibrate: true }));   // self-test the newly chosen model
    const c = await cfgMod.getConfig(); return { ...c, provider: { ...c.provider, apiKey: c.provider.apiKey ? '••••' : '' } };
  }));
  app.get('/api/assistant/discover', h(() => cfgMod.discover()));
  // Zero-touch setup status + manual re-runs from the Diagnostics panel.
  app.get('/api/assistant/diagnostics', h(async () => {
    const c = await cfgMod.getConfig();
    return {
      database: { mode: process.env.NEXUS_DB_MODE || 'external', dir: process.env.NEXUS_DB_DIR || null },
      model: { provider: { kind: c.provider.kind, baseUrl: c.provider.baseUrl, model: c.provider.model }, status: llmStatus, auto_selected: c.auto_selected, calibration: c.calibration },
      voice: { stt: c.voice.stt.kind, tts: c.voice.tts.kind, selftest: c.voice_selftest || null },
      launcher: { runtime_started: process.env.NEXUS_RUNTIME_STARTED || null, sidecar_started: process.env.NEXUS_SIDECAR_STARTED || null },
    };
  }));
  app.post('/api/assistant/self-test', h(() => runAuto({ recalibrate: true })));
  app.post('/api/assistant/auto-select', h(() => runAuto({ force: true })));
  app.post('/api/assistant/models', h(async req => {
    const b = z.object({ kind: z.enum(['ollama', 'lmstudio', 'llamacpp', 'openai', 'mock']), baseUrl: z.string().max(300).optional(), apiKey: z.string().max(300).optional() }).parse(req.body);
    const url = b.baseUrl || cfgMod.DEFAULT_URLS[b.kind]; await cfgMod.assertLocalEndpoint(url);
    const p = createProvider({ ...b, baseUrl: url });
    const models = await p.listModels();
    if (b.kind === 'ollama') for (const m of models.slice(0, 30)) m.capabilities = await p.capabilities(m.id);
    return { baseUrl: p.baseUrl, models };
  }));
  app.get('/api/assistant/health', h(() => checkLlm()));
  app.get('/api/assistant/tools', h(async () => { const c = await cfgMod.getConfig(); return Object.entries(TOOLS).map(([name, t]) => ({ name, access: t.access, description: t.description, enabled: t.access !== 'external' || c.desktop_tools, timeout_ms: t.timeoutMs, parameters: toolDefinitions({ desktop: true }).find(d => d.function.name === name).function.parameters })); }));
  app.get('/api/assistant/tool-calls', h(async req => (await pool.query(`SELECT * FROM tool_call ${req.query.status ? 'WHERE status = $2' : ''} ORDER BY created_at DESC LIMIT $1`, req.query.status ? [Math.min(Number(req.query.limit) || 50, 200), String(req.query.status)] : [Math.min(Number(req.query.limit) || 50, 200)])).rows));

  app.get('/api/assistant/conversations', h(() => conv.listConversations()));
  app.post('/api/assistant/conversations', h(req => conv.createConversation(z.object({ title: z.string().max(200).optional() }).parse(req.body || {}).title)));
  app.get('/api/assistant/conversations/:id/messages', h(req => conv.getMessages(uuid.parse(req.params.id))));
  app.patch('/api/assistant/conversations/:id', h(async req => {
    const b = z.object({ title: z.string().trim().min(1).max(200).optional(), archived: z.boolean().optional() }).parse(req.body);
    const r = await pool.query(`UPDATE conversation SET title = coalesce($2, title), archived = coalesce($3, archived), updated_at = now() WHERE id=$1 RETURNING *`, [uuid.parse(req.params.id), b.title ?? null, b.archived ?? null]);
    if (!r.rowCount) throw Object.assign(new Error('Not found'), { status: 404 }); return r.rows[0];
  }));
  // Non-streaming turn (tests, scripts). Events are collected and returned; the WebSocket gets them live as well.
  app.post('/api/assistant/conversations/:id/messages', h(async req => {
    const b = z.object({ text: z.string().min(1).max(8000), source: z.enum(['text', 'voice']).optional() }).parse(req.body);
    const events = []; const emit = e => { events.push(e); broadcast(e); };
    const r = await conv.runTurn({ conversation_id: uuid.parse(req.params.id), text: b.text, source: b.source, emit });
    return { ...r, events };
  }));
  app.post('/api/assistant/conversations/:id/interrupt', h(req => ({ interrupted: conv.interrupt(uuid.parse(req.params.id)) })));
  app.post('/api/assistant/conversations/:id/confirm', h(async req => {
    const b = z.object({ call_id: uuid, approve: z.boolean() }).parse(req.body);
    const events = []; const emit = e => { events.push(e); broadcast(e); };
    const r = await conv.confirm({ conversation_id: uuid.parse(req.params.id), call_id: b.call_id, approve: b.approve, emit });
    return { ...r, events };
  }));

  app.get('/api/assistant/hud', h(async () => {
    const q = s => pool.query(s).then(r => r.rows);
    const [proj, counts, notes, act] = await Promise.all([
      q(`SELECT id, name, last_activity_at FROM project WHERE status='active' ORDER BY last_activity_at DESC LIMIT 1`),
      q(`SELECT (SELECT count(*) FROM task WHERE status NOT IN ('done','dropped'))::int open_tasks,
                (SELECT count(*) FROM task WHERE status NOT IN ('done','dropped') AND due_date < current_date)::int overdue,
                (SELECT count(*) FROM task WHERE status NOT IN ('done','dropped') AND due_date = current_date)::int due_today,
                (SELECT count(*) FROM recommendation WHERE status='open')::int open_recs,
                (SELECT count(*) FROM tool_call WHERE status='awaiting_confirmation')::int pending_confirmations`),
      q(`SELECT * FROM notification WHERE read_at IS NULL AND due_at <= now() ORDER BY due_at DESC LIMIT 20`),
      q(`SELECT occurred_at, entity_type, action, actor FROM activity_event ORDER BY id DESC LIMIT 6`),
    ]);
    return { now: new Date(), active_project: proj[0] || null, ...counts[0], notifications: notes, activity: act, system: systemStatus(), llm: llmStatus };
  }));
  app.get('/api/notifications', h(async () => (await pool.query(`SELECT * FROM notification WHERE due_at <= now() ORDER BY read_at IS NULL DESC, due_at DESC LIMIT 50`)).rows));
  app.post('/api/notifications/:id/read', h(async req => (await pool.query(`UPDATE notification SET read_at = now() WHERE id=$1 RETURNING *`, [uuid.parse(req.params.id)])).rows[0] || {}));
  app.post('/api/notifications/radar', h(async () => { await radarToNotifications(); return { ok: true }; }));

  // ---- voice: proxied to the optional local sidecar (faster-whisper / Kokoro / Piper). Audio never leaves the machine.
  const voiceUrl = async which => { const c = (await cfgMod.getConfig()).voice[which]; if (c.kind !== 'sidecar') throw Object.assign(new Error(`${which === 'stt' ? 'Speech-to-text' : 'Text-to-speech'} sidecar is not enabled (Settings → Voice).`), { status: 409 }); await cfgMod.assertLocalEndpoint(c.baseUrl); return c.baseUrl.replace(/\/+$/, ''); };
  app.get('/api/voice/health', h(async () => {
    const c = (await cfgMod.getConfig()).voice; const out = { stt: { kind: c.stt.kind }, tts: { kind: c.tts.kind }, wake: c.wake };
    for (const k of ['stt', 'tts']) if (c[k].kind === 'sidecar') { try { const r = await fetch(c[k].baseUrl.replace(/\/+$/, '') + '/health', { signal: AbortSignal.timeout(2500) }); out[k] = { kind: 'sidecar', ok: r.ok, ...(await r.json().catch(() => ({}))) }; } catch (e) { out[k] = { kind: 'sidecar', ok: false, error: `sidecar unreachable: ${e.cause?.code || e.message}` }; } }
    if (c.stt.kind === 'windows') {
      const ok = require('./winstt').available();
      const st = (await cfgMod.getConfig()).voice_selftest;
      out.stt = { kind: 'windows', ok: ok && st?.ok !== false, stt: 'Windows speech recognition (offline, basic accuracy)', selftest: st || null, error: ok ? (st?.ok === false ? `self-test: ${st.error || `heard "${st.text}"`}` : undefined) : 'only available on Windows' };
    }
    return out;
  }));
  app.post('/api/voice/stt', express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '15mb' }), h(async req => {
    if (!req.body?.length) throw Object.assign(new Error('No audio received'), { status: 400 });
    const sttCfg = (await cfgMod.getConfig()).voice.stt;
    if (sttCfg.kind === 'windows') {
      const win = require('./winstt');
      if (!win.available()) throw Object.assign(new Error('Windows speech recognition is only available when NEXUS runs on Windows.'), { status: 409 });
      const buf = req.body;
      if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw Object.assign(new Error('Windows recognition needs WAV audio — reload the JARVIS page.'), { status: 415 });
      const fs = require('fs'), os = require('os'), path = require('path');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-stt-')), file = path.join(dir, 'utterance.wav');
      fs.writeFileSync(file, buf);
      try { return await win.windowsStt({ wav: file }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    const base = await voiceUrl('stt');
    const r = await fetch(base + '/stt', { method: 'POST', headers: { 'content-type': req.headers['content-type'] || 'application/octet-stream' }, body: req.body, signal: AbortSignal.timeout(60000) }).catch(e => { throw Object.assign(new Error(`STT sidecar unreachable: ${e.cause?.code || e.message}`), { status: 502 }); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.detail || j.error || `STT failed (HTTP ${r.status})`), { status: 502 });
    return j;
  }));
  app.post('/api/voice/tts', async (req, res) => {
    try {
      const { text } = z.object({ text: z.string().min(1).max(2000) }).parse(req.body);
      const base = await voiceUrl('tts'); const voice = (await cfgMod.getConfig()).voice.tts.voice;
      const r = await fetch(base + '/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, voice }), signal: AbortSignal.timeout(60000) });
      if (!r.ok) return res.status(502).json({ error: `TTS failed (HTTP ${r.status})` });
      res.set('content-type', r.headers.get('content-type') || 'audio/wav');
      for await (const chunk of r.body) res.write(chunk);
      res.end();
    } catch (e) { if (!res.headersSent) res.status(e instanceof z.ZodError ? 400 : e.status || 502).json({ error: e instanceof z.ZodError ? 'Invalid text' : e.message }); else res.end(); }
  });
}

// ---------------------------------------------------------------- WebSocket (real-time events + chat)
function attachWs(server, { token = process.env.NEXUS_TOKEN || '' } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, sock, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws/assistant') return sock.destroy();
    // Cross-site WebSocket hijacking guard: any local web page could otherwise drive your assistant.
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return sock.destroy(); }
    if (token) {
      const ck = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('nexus_token='))?.slice(12) || '';
      const given = decodeURIComponent(ck);
      if (!(given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token)))) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return sock.destroy(); }
    }
    wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    sockets.add(ws);
    ws.send(JSON.stringify({ type: 'hello', llm: llmStatus }));
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', async raw => {
      let m; try { m = JSON.parse(raw); } catch { return ws.send(JSON.stringify({ type: 'error', error: 'bad JSON' })); }
      try {
        if (m.type === 'send') {
          const id = uuid.parse(m.conversation_id);
          conv.runTurn({ conversation_id: id, text: z.string().min(1).max(8000).parse(m.text), source: m.source === 'voice' ? 'voice' : 'text', emit: broadcast }).catch(e => ws.send(JSON.stringify({ type: 'error', error: e.message, conversation_id: id })));
        } else if (m.type === 'interrupt') conv.interrupt(uuid.parse(m.conversation_id));
        else if (m.type === 'confirm') {
          const id = uuid.parse(m.conversation_id);
          conv.confirm({ conversation_id: id, call_id: uuid.parse(m.call_id), approve: m.approve === true, emit: broadcast }).catch(e => ws.send(JSON.stringify({ type: 'error', error: e.message, conversation_id: id })));
        } else if (m.type === 'client_state') broadcast({ type: 'client_state', state: String(m.state).slice(0, 20) }); // listening/speaking from the browser, mirrored to other HUDs
        else if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      } catch (e) { ws.send(JSON.stringify({ type: 'error', error: e instanceof z.ZodError ? 'Invalid message' : e.message })); }
    });
  });
  return wss;
}

function stopScheduler() { timers.splice(0).forEach(clearInterval); }
module.exports = { mount, attachWs, startScheduler, stopScheduler, checkLlm, notify, radarToNotifications, broadcast };
