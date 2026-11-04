// Conversation manager: one user turn → retrieval → streamed model output → tool rounds → persisted messages.
// Emits events (for the WebSocket layer) describing the assistant's REAL state, which drives the JARVIS core animation:
//   state: processing (retrieving) → thinking (waiting for first token) → responding (streaming) → executing (tool) →
//          awaiting_confirmation | idle | error
const { pool, tx } = require('../db');
const { activeProvider } = require('./config');
const { retrieve, contextBlock, mergeRecords } = require('./memory');
const { systemPrompt, promptToolsText } = require('./persona');
const { toolDefinitions, requestTool, resolveConfirmation, clip } = require('./tools');

const MAX_TOOL_ROUNDS = 4;
const HISTORY_MESSAGES = 24;
const active = new Map(); // conversation_id → AbortController

async function createConversation(title = 'New conversation') {
  return (await pool.query('INSERT INTO conversation (title) VALUES ($1) RETURNING *', [title.slice(0, 200)])).rows[0];
}
async function listConversations(limit = 30) {
  return (await pool.query(`SELECT c.*, (SELECT count(*)::int FROM message m WHERE m.conversation_id = c.id) messages FROM conversation c WHERE NOT archived ORDER BY updated_at DESC LIMIT $1`, [limit])).rows;
}
async function getMessages(conversation_id) {
  return (await pool.query('SELECT * FROM message WHERE conversation_id=$1 ORDER BY created_at, id', [conversation_id])).rows;
}

/** Parses the prompt-mode protocol: ```tool {json}``` */
const TOOL_BLOCK = /```tool\s*([\s\S]*?)```/;
function parsePromptToolCall(text) {
  const m = TOOL_BLOCK.exec(text); if (!m) return null;
  try { const j = JSON.parse(m[1]); if (j && typeof j.name === 'string') return { id: `prompt_${Date.now()}`, name: j.name, arguments: j.arguments || {} }; } catch { /* malformed */ }
  return { id: `prompt_${Date.now()}`, name: '__malformed__', arguments: { raw: m[1].slice(0, 500) } };
}

/** "I've created the task" without a successful write in this turn = unverified claim. */
const ACTION_CLAIM = /\b(I(?:'ve| have)|I)\s+(created|added|completed|marked|updated|scheduled|set (?:a|the) reminder|deleted|moved|renamed)\b/i;

function toHistory(rows) {
  const out = [];
  for (const m of rows.slice(-HISTORY_MESSAGES)) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') { if (m.status === 'error') continue; out.push({ role: 'assistant', content: m.content, tool_calls: m.tool_calls?.length ? m.tool_calls : undefined }); }
    else if (m.role === 'tool') out.push({ role: 'tool', content: m.content, tool_call_id: m.metrics?.call_ref, name: m.metrics?.tool_name });
  }
  // Providers reject an assistant tool_call without a matching tool result (and vice versa) — keep only complete pairs.
  const answered = new Set(out.filter(m => m.role === 'tool').map(m => m.tool_call_id));
  const asked = new Set(out.flatMap(m => (m.tool_calls || []).map(tc => tc.id)));
  return out
    .map(m => (m.role === 'assistant' && m.tool_calls && !m.tool_calls.every(tc => answered.has(tc.id)) ? { role: 'assistant', content: m.content } : m))
    .filter(m => m.role !== 'tool' || asked.has(m.tool_call_id))
    .filter(m => m.role !== 'assistant' || m.content || m.tool_calls);
}

async function insertMessage(c, m) {
  return (await c.query(`INSERT INTO message (conversation_id, role, content, citations, tool_calls, tool_call_id, status, model, metrics, source)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [m.conversation_id, m.role, m.content || '', JSON.stringify(m.citations || []), JSON.stringify(m.tool_calls || []), m.tool_call_id || null, m.status || 'complete', m.model || null, JSON.stringify(m.metrics || {}), m.source || 'text'])).rows[0];
}

/**
 * Run one user turn. `emit(evt)` receives streaming events. Resolves when the turn ends (completed, interrupted,
 * awaiting confirmation, or failed). Never throws for provider problems — they become an error message + event.
 */
async function runTurn({ conversation_id, text, source = 'text', emit = () => {}, resume = null }) {
  if (active.has(conversation_id)) { active.get(conversation_id).abort(new Error('superseded')); }
  const ctrl = new AbortController(); active.set(conversation_id, ctrl);
  const state = s => emit({ type: 'state', state: s, conversation_id });
  try {
    let citations;
    if (!resume) {
      text = String(text || '').trim();
      if (!text) throw Object.assign(new Error('Empty message'), { status: 400 });
      if (text.length > 8000) throw Object.assign(new Error('Message too long (max 8000 chars)'), { status: 400 });
      const userMsg = await insertMessage(pool, { conversation_id, role: 'user', content: text, source });
      await pool.query(`UPDATE conversation SET updated_at = now(), title = CASE WHEN title = 'New conversation' THEN left($2, 80) ELSE title END WHERE id = $1`, [conversation_id, text]);
      emit({ type: 'message', message: userMsg });
      state('processing');
      const r = await retrieve(text);
      citations = r.records;
      emit({ type: 'retrieval', intents: r.intents, records: citations });
    } else {
      citations = resume.citations; state('processing');
    }

    let provider, model, cfg;
    try { ({ provider, model, cfg } = await activeProvider()); }
    catch (e) { return fail(e); }
    const caps = cfg.tool_mode === 'auto' ? await provider.capabilities(model).catch(() => ({ tools: null })) : null;
    const toolMode = cfg.tool_mode === 'auto' ? (caps.tools === false ? 'prompt' : 'native') : cfg.tool_mode;
    const defs = toolMode === 'off' ? [] : toolDefinitions({ desktop: cfg.desktop_tools });

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const history = toHistory(await getMessages(conversation_id));
      const messages = [{ role: 'system', content: systemPrompt({ persona: cfg.persona, toolMode, toolsText: toolMode === 'prompt' ? promptToolsText(defs) : '', context: contextBlock(citations) }) }, ...history];
      state('thinking');
      const t0 = Date.now(); let ttft = null, content = '', visible = '', calls = [], chunks = 0, reason, usage;
      try {
        for await (const ev of provider.chat({ model, messages, tools: toolMode === 'native' ? defs : undefined, signal: ctrl.signal })) {
          if (ev.type === 'token') {
            if (ttft === null) { ttft = Date.now() - t0; state('responding'); }
            content += ev.text; chunks++;
            // In prompt mode, hide the ```tool block from the user as it streams.
            const shown = toolMode === 'prompt' ? content.split('```tool')[0] : content;
            if (shown.length > visible.length) { emit({ type: 'token', text: shown.slice(visible.length), conversation_id }); visible = shown; }
          } else if (ev.type === 'tool_call') calls.push(ev);
          else if (ev.type === 'done') { reason = ev.reason; usage = ev.usage; }
        }
      } catch (e) {
        const interrupted = ctrl.signal.aborted;
        const msg = await insertMessage(pool, { conversation_id, role: 'assistant', content: visible, citations, status: interrupted ? 'interrupted' : 'error', model, metrics: { ttft_ms: ttft, duration_ms: Date.now() - t0, chunks, error: interrupted ? undefined : e.message } });
        emit({ type: 'message', message: msg });
        if (interrupted) { state('idle'); emit({ type: 'interrupted', conversation_id }); return { status: 'interrupted', message: msg }; }
        return fail(e, true);
      }
      if (toolMode === 'prompt') { const pc = parsePromptToolCall(content); if (pc) calls.push(pc); content = visible.trim(); }

      const cited = [...new Set([...content.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])))];
      const metrics = { ttft_ms: ttft, duration_ms: Date.now() - t0, chunks, finish: reason, usage, tool_mode: toolMode, cited, invalid_citations: cited.filter(n => !citations.some(c => c.n === n)) };
      const toolCalls = calls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments }));
      const asst = await insertMessage(pool, { conversation_id, role: 'assistant', content, citations, tool_calls: toolCalls, status: 'complete', model, metrics });

      if (!toolCalls.length) {
        // Honesty guard: a claimed action with no successful write tool in this turn is flagged to the user.
        const wrote = (await pool.query(`SELECT 1 FROM tool_call WHERE conversation_id=$1 AND access IN ('write','external') AND status='succeeded' AND created_at > now() - interval '10 minutes' LIMIT 1`, [conversation_id])).rowCount;
        if (ACTION_CLAIM.test(content) && !wrote) { metrics.unverified_action_claim = true; await pool.query('UPDATE message SET metrics=$2 WHERE id=$1', [asst.id, JSON.stringify(metrics)]); asst.metrics = metrics; }
        emit({ type: 'message', message: asst });
        await pool.query('UPDATE conversation SET updated_at = now() WHERE id=$1', [conversation_id]);
        state('idle'); emit({ type: 'done', conversation_id, message_id: asst.id });
        return { status: 'complete', message: asst };
      }
      emit({ type: 'message', message: asst });

      // Execute (or park) each requested tool.
      let pending = null;
      for (const c of toolCalls) {
        state('executing');
        emit({ type: 'tool_start', conversation_id, call: { ref: c.id, name: c.name, arguments: c.arguments } });
        const out = c.name === '__malformed__'
          ? { id: null, status: 'invalid', error: 'Malformed tool block: expected ```tool {"name": ..., "arguments": {...}}```', records: [] }
          : await requestTool({ name: c.name, args: c.arguments, conversation_id, message_id: asst.id, desktop: cfg.desktop_tools });
        citations = mergeRecords(citations, out.records || []);
        emit({ type: 'tool_result', conversation_id, call: { ref: c.id, id: out.id, name: c.name, arguments: out.args || c.arguments, status: out.status, error: out.error, result: out.result, access: out.access } });
        const body = out.status === 'awaiting_confirmation'
          ? { status: 'awaiting_user_confirmation', note: 'NOT executed yet. Tell the user it needs their confirmation.' }
          : out.status === 'succeeded' ? { status: 'succeeded', result: out.result, cite_as: (out.records || []).map(r => `[${citations.find(x => x.id === r.id)?.n}] ${r.label}`) } : { status: out.status, error: out.error };
        await insertMessage(pool, { conversation_id, role: 'tool', content: clip(body), tool_call_id: out.id, metrics: { call_ref: c.id, tool_name: c.name, status: out.status } });
        if (out.status === 'awaiting_confirmation') pending = out;
      }
      if (pending) {
        // Stop here: the model must not continue as if it happened. The UI shows a confirm card.
        emit({ type: 'confirm_required', conversation_id, call: { id: pending.id, name: pending.name, arguments: pending.args, access: pending.access } });
        state('awaiting_confirmation');
        return { status: 'awaiting_confirmation', call_id: pending.id, citations };
      }
    }
    const msg = await insertMessage(pool, { conversation_id, role: 'assistant', content: 'I stopped after several tool steps without reaching an answer. Could you narrow the question?', citations, status: 'complete', model });
    emit({ type: 'message', message: msg }); state('idle'); return { status: 'complete', message: msg };
  } catch (e) {
    if (e.status) { emit({ type: 'error', error: e.message, conversation_id }); state('idle'); throw e; }
    return fail(e);
  } finally {
    if (active.get(conversation_id) === ctrl) active.delete(conversation_id);
  }

  async function fail(e, alreadySaved = false) {
    const offline = ['ECONNREFUSED', 'UNREACHABLE', 'ENOTFOUND', 'STREAM_BROKEN', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(e.code) || /Cannot reach|timed out/.test(e.message);
    const hint = e.code === 'NO_MODEL' ? e.message : offline ? `The local model is not reachable (${e.message}). Check that your runtime is running, then retry — your message is saved.` : `Model error: ${e.message}`;
    if (!alreadySaved) { const msg = await insertMessage(pool, { conversation_id, role: 'assistant', content: '', status: 'error', metrics: { error: hint } }); emit({ type: 'message', message: msg }); }
    emit({ type: 'error', conversation_id, error: hint, offline, code: e.code });
    emit({ type: 'state', state: 'error', conversation_id });
    return { status: 'error', error: hint, offline };
  }
}

function interrupt(conversation_id) { const c = active.get(conversation_id); if (c) { c.abort(new Error('interrupted by user')); return true; } return false; }

/** The user confirmed or declined a pending tool call → record result → let the model report back. */
async function confirm({ conversation_id, call_id, approve, emit = () => {} }) {
  const cfg = await require('./config').getConfig();
  const out = await resolveConfirmation(call_id, approve, { desktop: cfg.desktop_tools });
  const callRow = (await pool.query('SELECT name, args, conversation_id FROM tool_call WHERE id=$1', [call_id])).rows[0];
  if (callRow.conversation_id && callRow.conversation_id !== conversation_id) throw Object.assign(new Error('Confirmation does not belong to this conversation'), { status: 403 });
  emit({ type: 'tool_result', conversation_id, call: { id: call_id, name: callRow.name, arguments: callRow.args, status: out.status, error: out.error, result: out.result } });
  if (out.result?.client_action) emit({ type: 'client_action', conversation_id, action: out.result.client_action });
  const prev = (await pool.query(`SELECT citations FROM message WHERE conversation_id=$1 AND role='assistant' ORDER BY created_at DESC LIMIT 1`, [conversation_id])).rows[0];
  const citations = mergeRecords(prev?.citations || [], out.records || []);
  // Replace the "awaiting confirmation" tool message content with the real outcome so the model sees what actually happened.
  const body = out.status === 'succeeded' ? { status: 'succeeded', confirmed_by_user: true, result: out.result, cite_as: (out.records || []).map(r => `[${citations.find(x => x.id === r.id)?.n}] ${r.label}`) } : { status: out.status, error: out.error };
  await pool.query(`UPDATE message SET content=$2, metrics = metrics || jsonb_build_object('status', $3::text) WHERE conversation_id=$1 AND role='tool' AND tool_call_id=$4`, [conversation_id, clip(body), out.status, call_id]);
  return runTurn({ conversation_id, emit, resume: { citations } });
}

module.exports = { createConversation, listConversations, getMessages, runTurn, interrupt, confirm, parsePromptToolCall, ACTION_CLAIM };
