/* JARVIS client — vanilla JS. Every visual state reflects a real event from the server or the browser's audio pipeline. */
(() => {
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const NEXUS_LINK = r => `/#/?open=${encodeURIComponent(r.type)}:${encodeURIComponent(r.id)}`;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

async function api(method, path, body) {
  const res = await fetch('/api' + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  if (res.status === 401) { location.href = '/'; throw new Error('Sign in required'); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.error || `HTTP ${res.status}`), { status: res.status, issues: j.issues });
  return j;
}
let toastT;
function toast(msg, err = false) { const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), err ? 6000 : 3000); }

// ------------------------------------------------------------------ Markdown (escape first, then a safe subset)
function md(src, citations = []) {
  const blocks = []; let s = String(src || '');
  s = s.replace(/```(\w*)\n?([\s\S]*?)(```|$)/g, (_, lang, code) => { blocks.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`)
    .replace(/\[(\d{1,3})\]/g, (m, n) => { const c = citations.find(x => x.n === Number(n)); return c ? `<a class="cite" href="${NEXUS_LINK(c)}" target="_blank" title="${esc(c.type)}: ${esc(c.label)}">${n}</a>` : `<span class="cite bad" title="Cited source not in the retrieved records">${n}?</span>`; });
  const lines = s.split('\n'); let html = '', list = null, para = [];
  const flush = () => { if (para.length) { html += `<p>${para.join('<br>')}</p>`; para = []; } if (list) { html += `</${list}>`; list = null; } };
  for (const l of lines) {
    let m;
    if ((m = /^\s*[-*•]\s+(.*)/.exec(l))) { if (para.length) flush(); if (list !== 'ul') { flush(); html += '<ul>'; list = 'ul'; } html += `<li>${m[1]}</li>`; }
    else if ((m = /^\s*\d+[.)]\s+(.*)/.exec(l))) { if (para.length) flush(); if (list !== 'ol') { flush(); html += '<ol>'; list = 'ol'; } html += `<li>${m[1]}</li>`; }
    else if ((m = /^(#{1,3})\s+(.*)/.exec(l))) { flush(); html += `<h3>${m[2]}</h3>`; }
    else if (!l.trim()) flush();
    else { if (list) flush(); para.push(l); }
  }
  flush();
  return html.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]);
}

// ------------------------------------------------------------------ Intelligence core (canvas)
const STATES = {
  idle:       { label: 'IDLE',        sub: 'Ready',                     color: [55, 230, 255],  speed: .25, spin: .15, pulse: .05 },
  listening:  { label: 'LISTENING',   sub: 'Recording — release to send', color: [67, 245, 160], speed: .6,  spin: .2,  pulse: .0 },
  transcribing:{ label: 'TRANSCRIBING', sub: 'Local speech-to-text',      color: [142, 242, 255], speed: 1.2, spin: 1.4, pulse: .1 },
  processing: { label: 'PROCESSING',  sub: 'Searching your NEXUS records', color: [142, 242, 255], speed: 1.4, spin: 1.6, pulse: .1 },
  thinking:   { label: 'THINKING',    sub: 'Local model is reasoning',  color: [255, 181, 71],  speed: 1,   spin: .9,  pulse: .15 },
  responding: { label: 'RESPONDING',  sub: 'Streaming answer',          color: [55, 230, 255],  speed: .8,  spin: .5,  pulse: .0 },
  executing:  { label: 'EXECUTING',   sub: 'Running a tool',            color: [255, 140, 60],  speed: 1.6, spin: 2.2, pulse: .2 },
  awaiting_confirmation: { label: 'AWAITING YOU', sub: 'A change needs your confirmation', color: [255, 181, 71], speed: .4, spin: .1, pulse: .35 },
  speaking:   { label: 'SPEAKING',    sub: 'Voice output',              color: [55, 230, 255],  speed: .7,  spin: .35, pulse: .0 },
  error:      { label: 'ERROR',       sub: '',                          color: [255, 90, 95],   speed: .3,  spin: .05, pulse: .5 },
};
const core = { state: 'idle', level: 0, target: 0, color: [55, 230, 255], t: 0, tokens: 0 };
let serverState = 'idle', clientState = null; // client states (listening/transcribing/speaking) override the server's idle/responding
function setState(s, sub) {
  const st = STATES[s] ? s : 'idle';
  core.state = st;
  $('#core-state').textContent = STATES[st].label;
  $('#core-sub').textContent = sub || STATES[st].sub;
  if (document.body.dataset.state !== st) { stateHistory.push(st); if (stateHistory.length > 200) stateHistory.shift(); }
  document.body.dataset.state = st;
}
const stateHistory = [];
function applyState() { setState(clientState || serverState, serverState === 'error' && !clientState ? lastError : undefined); }
let lastError = '';
function pulse(v = .6) { core.target = Math.min(1, core.target + v); }

(function drawLoop() {
  const cv = $('#core'), ctx = cv.getContext('2d');
  const dpr = Math.min(2, devicePixelRatio || 1);
  const resize = () => { const r = cv.getBoundingClientRect(); cv.width = r.width * dpr; cv.height = r.height * dpr; };
  addEventListener('resize', resize); resize();
  const particles = Array.from({ length: 70 }, (_, i) => ({ a: Math.random() * Math.PI * 2, r: .55 + Math.random() * .35, s: .2 + Math.random() * .8, z: Math.random() }));
  function frame() {
    const p = STATES[core.state]; const W = cv.width, H = cv.height, cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2;
    core.t += (reduceMotion ? .2 : 1) * p.speed / 60;
    core.color = core.color.map((c, i) => c + (p.color[i] - c) * .08);
    // Level comes from real signals: mic RMS, TTS output RMS, or token arrival pulses.
    if (analyser) { const buf = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(buf); let sum = 0; for (const v of buf) sum += ((v - 128) / 128) ** 2; core.target = Math.max(core.target, Math.min(1, Math.sqrt(sum / buf.length) * 5)); }
    core.level += (core.target - core.level) * .25; core.target *= .9;
    const [r, g, b] = core.color.map(Math.round); const col = a => `rgba(${r},${g},${b},${a})`;
    const blinkErr = core.state === 'error' || core.state === 'awaiting_confirmation' ? (Math.sin(core.t * 9) * .5 + .5) * p.pulse : 0;
    ctx.clearRect(0, 0, W, H);
    // glow
    const gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * .9);
    gr.addColorStop(0, col(.35 + core.level * .4)); gr.addColorStop(.35, col(.08)); gr.addColorStop(1, col(0));
    ctx.fillStyle = gr; ctx.fillRect(0, 0, W, H);
    // inner core
    const ir = R * (.16 + core.level * .07 + Math.sin(core.t * 2) * .006);
    ctx.beginPath(); ctx.arc(cx, cy, ir, 0, Math.PI * 2); ctx.fillStyle = col(.9 - blinkErr * .6); ctx.shadowBlur = 40 * dpr; ctx.shadowColor = col(1); ctx.fill(); ctx.shadowBlur = 0;
    // rings: segments rotate at state-specific speeds
    const rings = [[.3, 3, 1, .9], [.42, 24, -1.4, .5], [.55, 6, .7, .7], [.68, 60, -.4, .35], [.8, 4, 1.8, .25]];
    rings.forEach(([rr, segs, dir, alpha], k) => {
      const rad = R * (rr + (k === 2 ? core.level * .04 : 0));
      ctx.lineWidth = (k === 0 ? 3 : k === 3 ? 6 : 1.6) * dpr;
      ctx.strokeStyle = col(alpha - blinkErr * .3);
      const off = core.t * p.spin * dir;
      for (let i = 0; i < segs; i++) {
        const a0 = off + i * (Math.PI * 2 / segs), len = (Math.PI * 2 / segs) * (k === 3 ? .35 : .72);
        ctx.beginPath(); ctx.arc(cx, cy, rad, a0, a0 + len); ctx.stroke();
      }
    });
    // audio waveform ring (listening / speaking): real amplitude
    if (core.state === 'listening' || core.state === 'speaking') {
      ctx.beginPath(); ctx.lineWidth = 2 * dpr; ctx.strokeStyle = col(.9);
      for (let i = 0; i <= 96; i++) { const a = i / 96 * Math.PI * 2; const rr = R * (.36 + core.level * .12 * Math.sin(a * 6 + core.t * 12)); const x = cx + Math.cos(a) * rr, y = cy + Math.sin(a) * rr; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke();
    }
    // particles orbit when thinking/processing/executing
    const busy = ['thinking', 'processing', 'executing', 'transcribing'].includes(core.state);
    for (const q of particles) {
      q.a += (busy ? .02 : .003) * q.s * (reduceMotion ? .2 : 1);
      const rr = R * q.r * (busy ? 1 : 1.05);
      ctx.fillStyle = col(busy ? .7 * q.z : .25 * q.z);
      ctx.fillRect(cx + Math.cos(q.a) * rr, cy + Math.sin(q.a) * rr, 2 * dpr, 2 * dpr);
    }
    // tick marks
    ctx.strokeStyle = col(.4); ctx.lineWidth = 1 * dpr;
    for (let i = 0; i < 120; i++) { const a = i / 120 * Math.PI * 2, l = i % 10 ? .015 : .04; ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * R * .92, cy + Math.sin(a) * R * .92); ctx.lineTo(cx + Math.cos(a) * R * (.92 - l), cy + Math.sin(a) * R * (.92 - l)); ctx.stroke(); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);   // first frame after the whole script has initialised
})();

// ------------------------------------------------------------------ Conversations + messages
const warnedCtx = new Set();
let convId = null, conversations = [], streamEl = null, streamText = '', streamCites = [], busy = false;
const msgBox = $('#messages');
function scrollDown() { msgBox.scrollTop = msgBox.scrollHeight; }
function msgHtml(m) {
  if (m.role === 'user') return `<div class="msg user" data-id="${m.id}"><div class="who">${m.source === 'voice' ? '🎙 ' : ''}YOU</div>${esc(m.content)}</div>`;
  if (m.role === 'tool') return ''; // rendered via the assistant's tool_calls
  const err = m.status === 'error';
  const cites = (m.citations || []).filter(c => (m.metrics?.cited || []).includes(c.n));
  return `<div class="msg assistant ${err ? 'err' : ''}" data-id="${m.id}"><div class="who">${esc(assistantName)}${m.status === 'interrupted' ? ' <small>interrupted</small>' : ''}${m.metrics?.ttft_ms != null ? ` <small>${m.metrics.ttft_ms} ms to first token</small>` : ''}${m.metrics?.reasoning_chars ? ` <small>· reasoned first</small>` : ''}</div>
    <div class="md">${err ? esc(m.metrics?.error || 'Something went wrong.') : md(m.content, m.citations)}</div>
    ${m.metrics?.unverified_action_claim ? '<div class="flag">⚠ No change was actually executed in this turn — the claim above is not backed by a tool result.</div>' : ''}
    ${m.metrics?.context_truncated ? '<div class="flag">⚠ The model\'s context window was full, so some older context was left out. A larger context window (Settings) avoids this.</div>' : ''}
    ${(m.metrics?.invalid_citations || []).length ? `<div class="flag">⚠ Cites [${m.metrics.invalid_citations.join('], [')}] which were not among the retrieved records.</div>` : ''}
    ${cites.length ? `<div class="sources">${cites.map(c => `<a href="${NEXUS_LINK(c)}" target="_blank" title="Open in NEXUS">[${c.n}] ${esc(c.label)}</a>`).join('')}</div>` : ''}</div>`;
}
function toolHtml(call, status, extra = {}) {
  const ok = status === 'succeeded';
  const summary = extra.error ? esc(extra.error) : ok && extra.result ? esc(JSON.stringify(extra.result).slice(0, 2000)) : '';
  return `<div class="tool" data-call="${esc(call.id || call.ref || '')}"><span class="tn">⚙ ${esc(call.name)}</span> <span class="ts ${esc(status)}">${esc(status.replace(/_/g, ' '))}</span>
    <details><summary>arguments${summary ? ' & result' : ''}</summary><pre>${esc(JSON.stringify(call.arguments ?? {}, null, 1))}${summary ? '\n—\n' + summary : ''}</pre></details></div>`;
}
function confirmHtml(call) {
  return `<div class="confirm" data-confirm="${esc(call.id)}"><h4>CONFIRM ${call.access === 'external' ? 'EXTERNAL ACTION' : 'CHANGE'}</h4>
    <div>${esc(assistantName)} wants to run <b>${esc(call.name)}</b>:</div><pre>${esc(JSON.stringify(call.arguments, null, 1))}</pre>
    <div class="row"><button class="yes" data-approve="1">Allow once</button><button class="no" data-approve="0">Decline</button></div></div>`;
}
async function renderConversation() {
  if (!convId) { msgBox.innerHTML = emptyHtml(); return; }
  const rows = await api('GET', `/assistant/conversations/${convId}/messages`);
  const toolRes = new Map(rows.filter(r => r.role === 'tool').map(r => [r.metrics?.call_ref, r]));
  const pending = await api('GET', '/assistant/tool-calls?status=awaiting_confirmation');
  let html = '';
  for (const m of rows) {
    if (m.role === 'assistant' && (m.content || m.status !== 'complete' || !(m.tool_calls || []).length)) html += msgHtml(m);
    for (const tc of m.tool_calls || []) {
      const tr = toolRes.get(tc.id); const st = tr?.metrics?.status || 'unknown';
      let parsed = {}; try { parsed = JSON.parse(tr?.content || '{}'); } catch {}
      html += toolHtml(tc, st, { error: parsed.error, result: parsed.result });
      const p = st === 'awaiting_confirmation' && pending.find(x => x.id === tr?.tool_call_id && x.conversation_id === convId);
      if (p) html += confirmHtml({ id: p.id, name: p.name, arguments: p.args, access: p.access });
    }
    if (m.role === 'user') html += msgHtml(m);
  }
  msgBox.innerHTML = html || emptyHtml();
  scrollDown();
}
function emptyHtml() {
  return `<div class="empty"><b>${esc(assistantName)} ONLINE</b>Ask about your projects, tasks, notes and decisions — answers cite your NEXUS records.<br>
    ${['What are my priorities today?', 'What technical issues have I left unresolved?', 'What did we decide about raw observations?', 'What should I focus on next?'].map(q => `<button class="hud-btn" data-ask="${esc(q)}">${esc(q)}</button>`).join('')}</div>`;
}
async function loadConversations(selectId) {
  conversations = await api('GET', '/assistant/conversations');
  const sel = $('#conv-select');
  sel.innerHTML = conversations.length ? conversations.map(c => `<option value="${c.id}">${esc(c.title)} · ${c.messages}</option>`).join('') : '<option value="">No conversations yet</option>';
  convId = selectId || (conversations.find(c => c.id === convId) ? convId : conversations[0]?.id) || null;
  if (convId) sel.value = convId;
  try { localStorage.setItem('jarvis-conv', convId || ''); } catch {}
}
async function ensureConversation() { if (!convId) { const c = await api('POST', '/assistant/conversations', {}); await loadConversations(c.id); } return convId; }

// ------------------------------------------------------------------ WebSocket
let ws, wsRetry = 0;
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/assistant`);
  ws.onopen = () => { wsRetry = 0; };
  ws.onclose = () => { setTimeout(connect, Math.min(10000, 500 * 2 ** wsRetry++)); };
  ws.onmessage = e => { try { onEvent(JSON.parse(e.data)); } catch (err) { console.error(err); } };
}
function send(obj) { if (ws?.readyState === 1) { ws.send(JSON.stringify(obj)); return true; } toast('Connection to NEXUS lost — reconnecting…', true); return false; }

function onEvent(e) {
  if (e.type === 'llm_status' || e.type === 'hello') return renderLlm(e.status || e.llm);
  if (e.type === 'autoconfig') { loadSettings().catch(() => {}); refreshHud(); if (!$('#settings').hidden) renderDiagnostics(); if (e.status?.ok && e.status.provider) toast(`Connected to ${e.status.provider.model}`); return; }
  if (e.type === 'notification') { notifCount++; $('#notif-count').textContent = notifCount; toast(`🔔 ${e.notification.title}`); if (ttsOn) speakNow(e.notification.title); return; }
  if (e.conversation_id && e.conversation_id !== convId) return;
  switch (e.type) {
    case 'state': serverState = e.state; if (e.state !== 'error') lastError = ''; setBusy(!['idle', 'error', 'awaiting_confirmation'].includes(e.state)); applyState(); break;
    case 'message':
      if (e.message.role === 'user') { if (!msgBox.querySelector(`[data-id="${e.message.id}"]`)) { msgBox.querySelector('.empty')?.remove(); msgBox.insertAdjacentHTML('beforeend', msgHtml(e.message)); scrollDown(); } }
      else if (e.message.role === 'assistant') {
        const html = e.message.content || e.message.status !== 'complete' || !(e.message.tool_calls || []).length ? msgHtml(e.message) : '';
        if (streamEl) { streamEl.outerHTML = html; streamEl = null; } else if (html) msgBox.insertAdjacentHTML('beforeend', html);
        streamText = ''; scrollDown();
      }
      break;
    case 'retrieval': streamCites = e.records; break;
    case 'token':
      if (!streamEl) { msgBox.insertAdjacentHTML('beforeend', `<div class="msg assistant" id="streaming"><div class="who">${esc(assistantName)}</div><div class="md cursor"></div></div>`); streamEl = $('#streaming'); }
      streamText += e.text; streamEl.querySelector('.md').innerHTML = md(streamText, streamCites);
      $('#caption').textContent = streamText.slice(-220);
      pulse(.35); scrollDown(); ttsFeed(e.text);
      break;
    case 'tool_start': msgBox.insertAdjacentHTML('beforeend', toolHtml(e.call, 'running')); scrollDown(); break;
    case 'tool_result': {
      const el = [...msgBox.querySelectorAll('.tool')].reverse().find(x => x.dataset.call === (e.call.ref || '') || x.dataset.call === (e.call.id || ''));
      const html = toolHtml(e.call, e.call.status, { error: e.call.error, result: e.call.result });
      if (el) el.outerHTML = html; else msgBox.insertAdjacentHTML('beforeend', html);
      msgBox.querySelector(`[data-confirm="${e.call.id}"]`)?.remove(); scrollDown(); if (e.call.access !== 'read') refreshHud(); break;
    }
    case 'confirm_required': msgBox.insertAdjacentHTML('beforeend', confirmHtml(e.call)); scrollDown(); ttsFlush(); speakNow(`I need your confirmation to run ${e.call.name.replace(/_/g, ' ')}.`); refreshHud(); break;
    case 'client_action': if (e.action.type === 'open_url' && /^https?:\/\//i.test(e.action.url)) window.open(e.action.url, '_blank', 'noopener'); break;
    case 'done': ttsFlush(); loadConversations(convId).catch(() => {}); refreshHud(); break;
    case 'reasoning': if (core.state === 'thinking') $('#core-sub').textContent = `Reasoning… ${e.chars > 999 ? (e.chars / 1000).toFixed(1) + 'k' : e.chars} characters`; pulse(.15); break;
    case 'stream_reset': if (streamEl) streamEl.querySelector('.md').innerHTML = ''; streamText = ''; $('#caption').textContent = ''; ttsStop(); break;
    case 'context_warning': if (!warnedCtx.has(convId)) { warnedCtx.add(convId); toast('Long conversation: older messages are being left out so the newest fit the model\'s context window.'); } break;
    case 'interrupted': ttsStop(); if (streamEl) { streamEl.querySelector('.md').classList.remove('cursor'); streamEl = null; } break;
    case 'error': lastError = e.error; toast(e.error, true); if (streamEl) { streamEl.remove(); streamEl = null; } renderConversation().catch(() => {}); break;
  }
}
function setBusy(b) { busy = b; $('#stop').hidden = !b; $('#send').hidden = b; }

// ------------------------------------------------------------------ Sending
async function ask(text, source = 'text') {
  text = text.trim(); if (!text) return;
  if (busy) { toast('Still working — press Stop to interrupt first.'); return; }
  await ensureConversation();
  ttsStop();
  streamText = ''; $('#caption').textContent = '';
  if (send({ type: 'send', conversation_id: convId, text, source })) { serverState = 'processing'; applyState(); setBusy(true); }
}
$('#composer').addEventListener('submit', e => { e.preventDefault(); const v = $('#input').value; $('#input').value = ''; ask(v); });
$('#stop').addEventListener('click', () => { send({ type: 'interrupt', conversation_id: convId }); ttsStop(); });
msgBox.addEventListener('click', e => {
  const a = e.target.closest('[data-approve]');
  if (a) { const card = a.closest('[data-confirm]'); card.querySelectorAll('button').forEach(b => (b.disabled = true)); send({ type: 'confirm', conversation_id: convId, call_id: card.dataset.confirm, approve: a.dataset.approve === '1' }); return; }
  const q = e.target.closest('[data-ask]'); if (q) ask(q.dataset.ask);
});
$('#conv-select').addEventListener('change', async e => { convId = e.target.value || null; try { localStorage.setItem('jarvis-conv', convId || ''); } catch {} await renderConversation(); });
$('#conv-new').addEventListener('click', async () => { const c = await api('POST', '/assistant/conversations', {}); await loadConversations(c.id); await renderConversation(); $('#input').focus(); });

// ------------------------------------------------------------------ Voice: push-to-talk (explicit, never always-on)
let voiceCfg = { stt: { kind: 'none' }, tts: { kind: 'browser' } }, rec = null, recStream = null, recChunks = [], recStart = 0, recTimer, analyser = null, audioCtx = null;
function micState(s) { $('#mic-state').textContent = s; }
async function startRec() {
  if (rec || busy) return;
  if (voiceCfg.stt.kind === 'none') { toast('Speech-to-text is off. Turn it on in Settings → Voice.', true); return; }
  ttsStop();
  try { recStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { micState(e.name === 'NotAllowedError' ? 'blocked' : 'unavailable'); toast(e.name === 'NotAllowedError' ? 'Microphone permission denied. Allow it in the browser address bar to use push-to-talk.' : `No microphone: ${e.message}`, true); return; }
  audioCtx ||= new AudioContext(); analyser = audioCtx.createAnalyser(); analyser.fftSize = 512; audioCtx.createMediaStreamSource(recStream).connect(analyser);
  const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find(m => MediaRecorder.isTypeSupported(m)) || '';
  recChunks = []; rec = new MediaRecorder(recStream, mime ? { mimeType: mime } : {});
  rec.ondataavailable = ev => ev.data.size && recChunks.push(ev.data);
  rec.onstop = finishRec;
  rec.start(); recStart = Date.now();
  $('#ptt').classList.add('on'); $('#rec-ind').hidden = false; micState('● recording');
  recTimer = setInterval(() => { $('#rec-time').textContent = ((Date.now() - recStart) / 1000).toFixed(1); if (Date.now() - recStart > 60000) stopRec(); }, 100);
  clientState = 'listening'; applyState(); send({ type: 'client_state', state: 'listening' });
}
function stopRec() { if (rec && rec.state !== 'inactive') rec.stop(); }
async function finishRec() {
  clearInterval(recTimer); $('#ptt').classList.remove('on'); $('#rec-ind').hidden = true;
  recStream.getTracks().forEach(t => t.stop()); recStream = null; analyser = null; micState('off'); // microphone released after every utterance
  let blob = new Blob(recChunks, { type: rec.mimeType || 'audio/webm' }); rec = null;
  if (Date.now() - recStart < 350 || blob.size < 1500) { clientState = null; applyState(); toast('Hold the button (or Space) while speaking.'); return; }
  clientState = 'transcribing'; applyState();
  try {
    try { blob = await toWav16k(blob); } catch { /* keep the original encoding; the sidecar can decode it */ }
    const r = await fetch('/api/voice/stt', { method: 'POST', headers: { 'content-type': blob.type }, body: blob });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Transcription failed');
    clientState = null; applyState();
    if (!j.text?.trim()) { toast('I did not catch anything — try again.'); return; }
    $('#caption').textContent = `“${j.text.trim()}”`;
    ask(j.text, 'voice');
  } catch (e) { clientState = null; serverState = 'error'; lastError = e.message; applyState(); toast(e.message, true); }
}
/** 16 kHz mono 16-bit PCM WAV — what Windows' recognizer needs, and what Whisper models use internally. */
async function toWav16k(blob) {
  audioCtx ||= new AudioContext();
  const decoded = await audioCtx.decodeAudioData(await blob.arrayBuffer());
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * 16000)), 16000);
  const src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) { const x = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([v], { type: 'audio/wav' });
}
const ptt = $('#ptt');
ptt.addEventListener('pointerdown', e => { e.preventDefault(); ptt.setPointerCapture(e.pointerId); startRec(); });
ptt.addEventListener('pointerup', stopRec); ptt.addEventListener('pointercancel', stopRec);
let spaceHeld = false;
addEventListener('keydown', e => { if (e.code === 'Space' && !e.repeat && !/INPUT|TEXTAREA|SELECT|BUTTON/.test(document.activeElement?.tagName) && !document.querySelector('.sheet:not([hidden])')) { e.preventDefault(); spaceHeld = true; startRec(); } if (e.key === 'Escape') { if (busy) $('#stop').click(); document.querySelectorAll('.sheet').forEach(s => (s.hidden = true)); } });
addEventListener('keyup', e => { if (e.code === 'Space' && spaceHeld) { spaceHeld = false; stopRec(); } });

// ------------------------------------------------------------------ Voice output (progressive, sentence by sentence)
let ttsOn = true, ttsBuf = '', ttsQueue = [], ttsPlaying = false, ttsAudio = null, ttsGen = 0;
try { ttsOn = localStorage.getItem('jarvis-tts') !== '0'; } catch {}
$('#speak-toggle').setAttribute('aria-pressed', String(ttsOn));
$('#speak-toggle').addEventListener('click', () => { ttsOn = !ttsOn; $('#speak-toggle').setAttribute('aria-pressed', String(ttsOn)); try { localStorage.setItem('jarvis-tts', ttsOn ? '1' : '0'); } catch {} if (!ttsOn) ttsStop(); });
const speakable = s => s.replace(/```[\s\S]*?```/g, ' (code omitted) ').replace(/\[\d+\]/g, '').replace(/[*_`#>]/g, '').replace(/https?:\/\/\S+/g, 'link').trim();
function ttsFeed(t) {
  if (!ttsOn || voiceCfg.tts.kind === 'none') return;
  ttsBuf += t;
  if ((ttsBuf.match(/```/g) || []).length % 2) return; // don't cut inside a code block
  let m; while ((m = /^([\s\S]*?[.!?])(\s+|$)/.exec(ttsBuf)) && m[1].length > 12) { ttsQueue.push(speakable(m[1])); ttsBuf = ttsBuf.slice(m[0].length); playNext(); }
}
function ttsFlush() { if (ttsBuf.trim()) { ttsQueue.push(speakable(ttsBuf)); ttsBuf = ''; playNext(); } }
function ttsStop() { ttsGen++; ttsQueue = []; ttsBuf = ''; speechSynthesis?.cancel(); if (ttsAudio) { try { ttsAudio.stop(); } catch {} ttsAudio = null; } ttsPlaying = false; if (clientState === 'speaking') { clientState = null; applyState(); } }
function speakNow(text) { if (!ttsOn || voiceCfg.tts.kind === 'none') return; ttsQueue.push(speakable(text)); playNext(); }
async function playNext() {
  if (ttsPlaying) return; const text = ttsQueue.shift(); if (!text) { if (clientState === 'speaking') { clientState = null; applyState(); } return; }
  ttsPlaying = true; clientState = 'speaking'; applyState(); const gen = ttsGen;
  const done = () => { if (gen !== ttsGen) return; ttsPlaying = false; playNext(); };
  try {
    if (voiceCfg.tts.kind === 'browser') {
      const u = new SpeechSynthesisUtterance(text);
      const v = pickVoice(); if (v) u.voice = v;
      u.onboundary = () => pulse(.5); u.onend = done; u.onerror = done;
      speechSynthesis.speak(u);
    } else {
      const r = await fetch('/api/voice/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text.slice(0, 2000) }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'TTS failed');
      audioCtx ||= new AudioContext();
      const buf = await audioCtx.decodeAudioData(await r.arrayBuffer());
      if (gen !== ttsGen) return;
      const src = audioCtx.createBufferSource(); src.buffer = buf;
      analyser = audioCtx.createAnalyser(); analyser.fftSize = 512; src.connect(analyser); analyser.connect(audioCtx.destination);
      src.onended = () => { analyser = null; done(); }; ttsAudio = src; src.start();
    }
  } catch (e) { toast(`Voice output: ${e.message}`, true); ttsPlaying = false; clientState = null; applyState(); }
}
function localVoices() { return (speechSynthesis?.getVoices() || []).filter(v => v.localService); }
function pickVoice() { const vs = localVoices(); return vs.find(v => v.name === voiceCfg.tts.voice) || vs.find(v => /en-GB/i.test(v.lang) && /male|george|ryan/i.test(v.name)) || vs.find(v => /^en/i.test(v.lang)) || vs[0] || null; }
speechSynthesis?.addEventListener?.('voiceschanged', () => { $('#voice-list').innerHTML = localVoices().map(v => `<option value="${esc(v.name)}">`).join(''); renderVoice(); });

// ------------------------------------------------------------------ HUD
let assistantName = 'JARVIS', notifCount = 0;
function renderLlm(s) {
  if (!s) return;
  const el = $('#llm-state'); el.textContent = s.ok ? 'ONLINE' : s.checked_at ? 'OFFLINE' : 'checking…'; el.className = 'st ' + (s.ok ? 'ok' : 'bad');
  $('#llm-kind').textContent = s.kind || '—'; $('#llm-model').textContent = s.model || '—'; $('#llm-lat').textContent = s.latency_ms != null ? `${s.latency_ms} ms` : '—';
  $('#llm-err').hidden = !!s.ok || !s.error; $('#llm-err').textContent = s.error || '';
  if (s.ok && serverState === 'error' && !busy) { serverState = 'idle'; lastError = ''; applyState(); }   // recovered
}
function renderVoice() {
  $('#stt-state').textContent = voiceCfg.stt.kind === 'sidecar' ? (voiceCfg.sttHealth?.ok ? 'Whisper ✓' : 'sidecar offline') : voiceCfg.stt.kind === 'windows' ? (voiceCfg.sttHealth?.ok === false ? 'Windows ✗' : 'Windows ✓') : 'off';
  $('#tts-state').textContent = voiceCfg.tts.kind === 'browser' ? (localVoices().length ? `Windows voice ✓` : 'no local voice found') : voiceCfg.tts.kind === 'sidecar' ? (voiceCfg.ttsHealth?.ok ? 'local ✓' : 'sidecar offline') : 'off';
  $('#ptt').disabled = voiceCfg.stt.kind === 'none';
  $('#ptt').title = voiceCfg.stt.kind !== 'none' ? 'Hold to talk · hold Space' : 'Speech-to-text is off — turn it on in Settings → Voice';
}
async function refreshHud() {
  try {
    const h = await api('GET', '/assistant/hud');
    $('#hud-project').textContent = h.active_project?.name || '—';
    $('#hud-tasks').textContent = h.open_tasks; $('#hud-due').textContent = `${h.due_today} / ${h.overdue}`; $('#hud-recs').textContent = h.open_recs; $('#hud-pending').textContent = h.pending_confirmations;
    $('#sys-mem').textContent = `${h.system.memory.used_pct}% of ${h.system.memory.total_gb} GB`; $('#sys-mem-bar').style.width = h.system.memory.used_pct + '%';
    $('#sys-cpu').textContent = h.system.cpu_pct != null ? `${h.system.cpu_pct}% · ${h.system.cpu_cores} cores` : `${h.system.cpu_cores} cores`;
    $('#activity').innerHTML = h.activity.map(a => `<li>${new Date(a.occurred_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${esc(a.entity_type)} ${esc(a.action)}${a.actor !== 'user' ? ` · ${esc(a.actor)}` : ''}</li>`).join('') || '<li>No activity yet</li>';
    notifCount = h.notifications.length; $('#notif-count').textContent = notifCount || '';
    renderLlm(h.llm);
  } catch (e) { /* server restarting; next tick */ }
}
setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }, 1000);
setInterval(refreshHud, 10000);

// ------------------------------------------------------------------ Notifications
$('#btn-notif').addEventListener('click', async () => {
  const s = $('#notif-panel'); s.hidden = !s.hidden; if (s.hidden) return;
  const ns = await api('GET', '/notifications');
  $('#notif-list').innerHTML = ns.map(n => `<li class="${n.read_at ? '' : 'unread'}" data-n="${n.id}"><small>${esc(n.kind)} · ${new Date(n.due_at).toLocaleString()}</small>${esc(n.title)}${n.body ? `<br><span class="help">${esc(n.body)}</span>` : ''}${n.ref ? `<br><a href="${NEXUS_LINK(n.ref)}" target="_blank">Open in NEXUS</a>` : ''}</li>`).join('') || '<li>No notifications. Reminders you confirm and (if scheduled) radar alerts appear here.</li>';
  for (const n of ns.filter(x => !x.read_at)) api('POST', `/notifications/${n.id}/read`).catch(() => {});
  notifCount = 0; $('#notif-count').textContent = '';
});
$('#notif-radar').addEventListener('click', async () => { await api('POST', '/notifications/radar'); $('#btn-notif').click(); $('#btn-notif').click(); });
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => (b.closest('.sheet').hidden = true)));

// ------------------------------------------------------------------ Settings (model discovery + selection)
const F = $('#settings-form');
async function openSettings() {
  const c = await api('GET', '/assistant/config');
  F.kind.value = c.provider.kind; F.baseUrl.value = c.provider.baseUrl; F.apiKey.value = c.provider.apiKey; F.tool_mode.value = c.tool_mode;
  $('#model-select').innerHTML = c.provider.model ? `<option>${esc(c.provider.model)}</option>` : '<option value="">— load models first —</option>';
  F.persona_name.value = c.persona.name; F.persona_style.value = c.persona.style; F.persona_custom.value = c.persona.custom || '';
  F.stt_kind.value = c.voice.stt.kind; F.tts_kind.value = c.voice.tts.kind; F.voice_url.value = c.voice.stt.baseUrl; F.tts_voice.value = c.voice.tts.voice || '';
  F.desktop_tools.checked = !!c.desktop_tools;
  F.context_tokens.value = c.context_tokens || ''; F.reasoning.value = c.reasoning || 'auto';
  renderDiagnostics();
  $('#settings-msg').textContent = c.in_docker ? 'Running in Docker: your PC is host.docker.internal, not 127.0.0.1.' : '';
  $('#settings').hidden = false;
  const vh = await api('GET', '/voice/health').catch(() => null);
  $('#voice-health').textContent = vh ? `STT: ${vh.stt.kind}${vh.stt.kind === 'sidecar' ? (vh.stt.ok ? ` ✓ ${vh.stt.stt || ''}` : ` ✗ ${vh.stt.error || ''}`) : ''} · TTS: ${vh.tts.kind}${vh.tts.kind === 'sidecar' ? (vh.tts.ok ? ` ✓ ${vh.tts.tts || ''}` : ` ✗ ${vh.tts.error || ''}`) : vh.tts.kind === 'browser' ? ` (${localVoices().length} offline Windows voices)` : ''}` : '';
}
$('#btn-settings').addEventListener('click', openSettings);
async function renderDiagnostics() {
  const el = $('#diag');
  try {
    const d = await api('GET', '/assistant/diagnostics');
    const a = d.model.auto_selected, c = d.model.calibration, st = d.model.status;
    const row = (label, cls, text) => `<div>${esc(label)}: <b class="${cls}">${text}</b></div>`;
    el.innerHTML = [
      row('Database', 'ok', d.database.mode === 'embedded' ? `built in ✓ <span class="help">(${esc(d.database.dir || '')})</span>` : 'your PostgreSQL ✓'),
      row('Model', st?.ok ? 'ok' : 'bad', d.model.provider.model ? `${esc(d.model.provider.kind)} · ${esc(d.model.provider.model)} ${st?.ok ? '✓' : '✗ ' + esc(st?.error || 'offline')}` : esc(a?.reason || 'looking for your local model runtime…')),
      a?.ok ? `<div class="help">Chosen automatically because ${esc(a.reason)}.</div>` : '',
      c ? row('Self-test', c.ok ? 'ok' : 'bad', c.ok ? `passed — tool calling ${esc(c.tool_mode)} (native ${c.results?.native?.ok ?? '?'}/2${c.results?.prompt ? `, prompt ${c.results.prompt.ok}/2` : ''}), streaming ${c.streaming ? '✓' : '✗'}, cites records ${c.results?.grounding?.cites_record ? '✓' : '✗'}, context ${c.context_budget} tokens${c.thinking_model ? ', reasoning model' : ''}` : esc(c.error || 'failed')) : row('Self-test', 'warn', d.model.provider.model ? 'running…' : 'waits for a model'),
      row('Voice input', d.voice.stt === 'none' ? 'warn' : (d.voice.selftest?.ok === false ? 'bad' : 'ok'), d.voice.stt === 'windows' ? `Windows speech recognition${d.voice.selftest ? (d.voice.selftest.ok ? ' — self-test passed' : ` — self-test: ${esc(d.voice.selftest.error || `heard "${d.voice.selftest.text}"`)}`) : ''}` : d.voice.stt === 'sidecar' ? 'faster-whisper sidecar' : 'off'),
      row('Voice output', d.voice.tts === 'none' || (d.voice.tts === 'browser' && !localVoices().length) ? 'warn' : 'ok', d.voice.tts === 'browser' ? `Windows voices (${localVoices().length} offline voice${localVoices().length === 1 ? '' : 's'} found)` : d.voice.tts === 'sidecar' ? 'Kokoro / Piper sidecar' : 'off'),
      d.launcher.runtime_started ? `<div class="help">Started ${esc(d.launcher.runtime_started)} for you.</div>` : '',
    ].join('');
  } catch (e) { el.textContent = e.message; }
}
$('#btn-selftest').addEventListener('click', async () => { $('#diag').insertAdjacentHTML('afterbegin', '<div class="warn">Running the self-test against your model…</div>'); await api('POST', '/assistant/self-test').catch(e => toast(e.message, true)); renderDiagnostics(); });
$('#btn-autoselect').addEventListener('click', async () => { $('#diag').insertAdjacentHTML('afterbegin', '<div class="warn">Looking for your models…</div>'); const s = await api('POST', '/assistant/auto-select').catch(e => ({ ok: false, error: e.message })); if (!s.ok) toast(s.error || s.reason || 'No model runtime found', true); await openSettings(); });
F.kind.addEventListener('change', () => { F.baseUrl.value = { ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234/v1', llamacpp: 'http://127.0.0.1:8080/v1', openai: 'http://127.0.0.1:8000/v1', mock: 'mock://' }[F.kind.value]; $('#model-select').innerHTML = '<option value="">— load models —</option>'; });
const fmtGB = b => (b ? `${(b / 1e9).toFixed(1)} GB` : '');
$('#load-models').addEventListener('click', async () => {
  $('#models-msg').textContent = 'Connecting…';
  try {
    const r = await api('POST', '/assistant/models', { kind: F.kind.value, baseUrl: F.baseUrl.value || undefined, apiKey: F.apiKey.value && F.apiKey.value !== '••••' ? F.apiKey.value : undefined });
    const cur = $('#model-select').value;
    $('#model-select').innerHTML = r.models.map(m => `<option value="${esc(m.id)}" ${m.id === cur ? 'selected' : ''}>${esc(m.id)} ${fmtGB(m.size_bytes)}${m.details?.parameter_size ? ` · ${esc(m.details.parameter_size)}` : ''}${m.details?.quantization ? ` · ${esc(m.details.quantization)}` : ''}${m.capabilities ? (m.capabilities.tools ? ' · tools ✓' : m.capabilities.tools === false ? ' · no native tools' : '') : ''}</option>`).join('') || '<option value="">No models installed on this runtime</option>';
    $('#models-msg').textContent = `${r.models.length} model(s) at ${r.baseUrl}`;
  } catch (e) { $('#models-msg').textContent = `✗ ${e.message}`; }
});
$('#detect').addEventListener('click', async () => {
  $('#detect-out').textContent = 'Probing local ports…';
  const d = await api('GET', '/assistant/discover');
  $('#detect-out').innerHTML = d.map(x => `<div class="rt ${x.reachable ? 'ok' : ''}" ${x.reachable ? `data-kind="${esc(x.kind)}" data-url="${esc(x.baseUrl)}" title="Use this runtime"` : ''}>${x.reachable ? '●' : '○'} ${esc(x.kind)} ${esc(x.baseUrl)} ${x.reachable ? `— ${x.models.length} model(s)${x.version ? ` · v${esc(x.version)}` : ''}` : `<span class="help">${esc((x.error || '').replace(/^Cannot reach \S+ /, ''))}</span>`}</div>`).join('');
});
$('#detect-out').addEventListener('click', e => { const r = e.target.closest('.rt.ok'); if (!r) return; F.kind.value = r.dataset.kind; F.baseUrl.value = r.dataset.url; $('#load-models').click(); });
F.addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const url = F.voice_url.value.trim() || 'http://127.0.0.1:8765';
    await api('PUT', '/assistant/config', {
      provider: { kind: F.kind.value, baseUrl: F.baseUrl.value.trim() || undefined, model: $('#model-select').value || undefined, apiKey: F.apiKey.value || undefined },
      tool_mode: F.tool_mode.value,
      persona: { name: F.persona_name.value.trim() || 'JARVIS', style: F.persona_style.value, custom: F.persona_custom.value },
      voice: { stt: { kind: F.stt_kind.value, baseUrl: url }, tts: { kind: F.tts_kind.value, baseUrl: url, voice: F.tts_voice.value.trim() }, wake: { enabled: false, phrase: 'hey jarvis' } },
      desktop_tools: F.desktop_tools.checked,
      context_tokens: /^\d+$/.test(F.context_tokens.value.trim()) ? Number(F.context_tokens.value.trim()) : null,
      reasoning: F.reasoning.value,
    });
    $('#settings-msg').textContent = '✓ Saved'; await loadSettings(); const h = await api('GET', '/assistant/health'); renderLlm(h);
    toast(h.ok ? `Connected to ${h.model}` : `Saved — but the model is not reachable: ${h.error}`, !h.ok);
  } catch (err) { $('#settings-msg').textContent = `✗ ${err.message}`; }
});
async function loadSettings() {
  const c = await api('GET', '/assistant/config');
  assistantName = c.persona.name || 'JARVIS'; $('#asst-name').textContent = assistantName.toUpperCase(); document.title = `${assistantName} · NEXUS`;
  $('#input').placeholder = `Ask ${assistantName}…  (Enter to send · hold Space to talk)`;
  voiceCfg = c.voice;
  const vh = await api('GET', '/voice/health').catch(() => null);
  if (vh) { voiceCfg.sttHealth = vh.stt; voiceCfg.ttsHealth = vh.tts; }
  renderVoice();
}

// ------------------------------------------------------------------ boot
(async () => {
  connect();
  try {
    await loadSettings();
    let saved = null; try { saved = localStorage.getItem('jarvis-conv'); } catch {}
    await loadConversations(saved || undefined);
    await renderConversation();
    await refreshHud();
    const h = await api('GET', '/assistant/health'); renderLlm(h);
    if (!h.ok) { serverState = 'error'; lastError = h.code === 'NO_MODEL' ? 'No model selected — open Settings' : 'Local model offline'; applyState(); }
  } catch (e) { toast(e.message, true); }
  $('#input').focus();
})();
window.__jarvis = { get state() { return core.state; }, history: stateHistory, onEvent };
})();
