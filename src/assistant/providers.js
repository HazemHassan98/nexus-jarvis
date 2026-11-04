// LLM provider adapters. One interface for every runtime:
//   listModels() -> [{ id, size_bytes?, details? }]
//   health()     -> { ok, latency_ms, error? }
//   capabilities(model) -> { tools: true|false|null, streaming: true }   (null = unknown)
//   chat({ model, messages, tools, signal, options }) -> async iterator of
//       { type: 'token', text } | { type: 'tool_call', id, name, arguments } | { type: 'done', reason, usage? }
// Message format in/out is OpenAI-style: { role: system|user|assistant|tool, content, tool_calls?, tool_call_id? }.

const DEFAULT_TIMEOUT_MS = 8000;
/** Node wraps socket errors in `cause` (sometimes an AggregateError for dual-stack hosts). */
const netCode = e => e?.cause?.code || e?.cause?.errors?.[0]?.code || e?.code;

class ProviderError extends Error {
  constructor(message, { status, code, retryable = false } = {}) { super(message); this.status = status; this.code = code; this.retryable = retryable; }
}

const trimSlash = u => String(u || '').replace(/\/+$/, '');

async function fetchJson(url, { method = 'GET', body, signal, timeoutMs = DEFAULT_TIMEOUT_MS, headers = {} } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { method, signal: ctrl.signal, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (!res.ok) throw new ProviderError(`${method} ${url} → HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status, retryable: res.status >= 500 });
    try { return JSON.parse(text); } catch { throw new ProviderError(`${url} did not return JSON`); }
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    const timedOut = e?.name === 'AbortError' || /timeout/.test(String(e?.message || e?.cause));
    const msg = timedOut ? `timed out after ${timeoutMs} ms` : (netCode(e) || e.cause?.message || e.message);
    throw new ProviderError(`Cannot reach ${url}: ${msg}`, { code: timedOut ? 'ETIMEDOUT' : netCode(e) || 'UNREACHABLE', retryable: true });
  } finally { clearTimeout(t); signal?.removeEventListener('abort', onAbort); }
}

/** Opens a streaming POST and yields decoded text lines (NDJSON or SSE). */
async function* streamLines(url, body, { signal, headers = {}, connectTimeoutMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const t = setTimeout(() => ctrl.abort(new Error('connect timeout')), connectTimeoutMs);
  let res;
  try {
    res = await fetch(url, { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  } catch (e) {
    clearTimeout(t); signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) throw new ProviderError('interrupted', { code: 'ABORTED' });
    throw new ProviderError(`Cannot reach ${url}: ${netCode(e) || e.message}`, { code: netCode(e) || 'UNREACHABLE', retryable: true });
  }
  clearTimeout(t); // model load can be slow; only the connect is time-limited, the stream is interruptible instead
  if (!res.ok) { const txt = await res.text().catch(() => ''); signal?.removeEventListener('abort', onAbort); throw new ProviderError(`HTTP ${res.status} from ${url}: ${txt.slice(0, 300)}`, { status: res.status }); }
  const dec = new TextDecoder(); let buf = '';
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); if (line.trim()) yield line; }
    }
    if (buf.trim()) yield buf;
  } catch (e) {
    if (signal?.aborted) throw new ProviderError('interrupted', { code: 'ABORTED' });
    throw new ProviderError(`Stream from ${url} broke: ${e.cause?.code || e.message}`, { code: 'STREAM_BROKEN', retryable: true });
  } finally { signal?.removeEventListener('abort', onAbort); }
}

// ---------------------------------------------------------------- Ollama (native API)
function ollama({ baseUrl = 'http://127.0.0.1:11434' } = {}) {
  const base = trimSlash(baseUrl);
  const toOllama = messages => messages.map(m => {
    if (m.role === 'assistant' && m.tool_calls?.length) return { role: 'assistant', content: m.content || '', tool_calls: m.tool_calls.map(tc => ({ function: { name: tc.name, arguments: tc.arguments } })) };
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_name: m.name };
    return { role: m.role, content: m.content };
  });
  return {
    kind: 'ollama', baseUrl: base,
    async health() { const t = Date.now(); const v = await fetchJson(`${base}/api/version`, { timeoutMs: 3000 }); return { ok: true, latency_ms: Date.now() - t, version: v.version }; },
    async listModels() {
      const r = await fetchJson(`${base}/api/tags`);
      return (r.models || []).map(m => ({ id: m.name || m.model, size_bytes: m.size, ...(m.modified_at ? { modified_at: m.modified_at } : {}), details: { family: m.details?.family, parameter_size: m.details?.parameter_size, quantization: m.details?.quantization_level } }));
    },
    async running() { try { return (await fetchJson(`${base}/api/ps`, { timeoutMs: 3000 })).models || []; } catch { return []; } },
    async capabilities(model) {
      try {
        const r = await fetchJson(`${base}/api/show`, { method: 'POST', body: { model } });
        const caps = r.capabilities || [];
        return { tools: caps.length ? caps.includes('tools') : (/\{\{-?\s*if \.Tools/.test(r.template || '') ? true : null), thinking: caps.includes('thinking'), embedding_only: caps.length > 0 && !caps.includes('completion'), streaming: true, context_length: Object.entries(r.model_info || {}).find(([k]) => k.endsWith('.context_length'))?.[1] ?? null };
      } catch { return { tools: null, streaming: true }; }
    },
    async *chat({ model, messages, tools, signal, options = {} }) {
      // num_ctx MUST be sent: Ollama's default window is small and it silently drops the start of longer prompts.
      const body = { model, messages: toOllama(messages), stream: true, options: { temperature: options.temperature ?? 0.3, num_ctx: options.num_ctx } };
      if (typeof options.think === 'boolean') body.think = options.think;   // only sent for models that report the 'thinking' capability
      if (tools?.length) body.tools = tools;
      let n = 0;
      for await (const line of streamLines(`${base}/api/chat`, body, { signal })) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.error) throw new ProviderError(`Ollama: ${j.error}`);
        const msg = j.message || {};
        if (msg.thinking) yield { type: 'thinking', text: msg.thinking };
        if (msg.content) yield { type: 'token', text: msg.content };
        for (const tc of msg.tool_calls || []) yield { type: 'tool_call', id: `call_${++n}`, name: tc.function?.name, arguments: tc.function?.arguments ?? {} };
        if (j.done) { yield { type: 'done', reason: j.done_reason || 'stop', usage: { prompt_tokens: j.prompt_eval_count, completion_tokens: j.eval_count, eval_ms: j.eval_duration ? Math.round(j.eval_duration / 1e6) : undefined } }; return; }
      }
      yield { type: 'done', reason: 'eof' };
    },
  };
}

// ---------------------------------------------------------------- OpenAI-compatible (LM Studio, llama.cpp server, vLLM, LocalAI, Jan, …)
function openaiCompatible({ baseUrl = 'http://127.0.0.1:1234/v1', apiKey = '', flavor = 'openai' } = {}) {
  let base = trimSlash(baseUrl); if (!/\/v1$/.test(base)) base += '/v1';
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const toOpenAI = messages => messages.map(m => {
    if (m.role === 'assistant' && m.tool_calls?.length) return { role: 'assistant', content: m.content || null, tool_calls: m.tool_calls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) } })) };
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
    return { role: m.role, content: m.content };
  });
  return {
    kind: flavor, baseUrl: base,
    async health() { const t = Date.now(); await fetchJson(`${base}/models`, { timeoutMs: 3000, headers }); return { ok: true, latency_ms: Date.now() - t }; },
    async listModels() { const r = await fetchJson(`${base}/models`, { headers }); return (r.data || []).map(m => ({ id: m.id, details: { owned_by: m.owned_by } })); },
    // Tool support is not advertised by this protocol (JARVIS calibrates it on first run). The loaded context size is
    // read where the server exposes it: llama.cpp GET /props, LM Studio GET /api/v0/models/<id>. Best effort.
    async capabilities(model) {
      const root = base.replace(/\/v1$/, '');
      let context_length = null;
      if (flavor === 'llamacpp') { const p = await fetchJson(`${root}/props`, { timeoutMs: 3000, headers }).catch(() => null); context_length = p?.default_generation_settings?.n_ctx ?? p?.n_ctx ?? null; }
      if (flavor === 'lmstudio' && model) { const m = await fetchJson(`${root}/api/v0/models/${encodeURIComponent(model)}`, { timeoutMs: 3000, headers }).catch(() => null); context_length = m?.loaded_context_length ?? null; }
      return { tools: null, thinking: null, streaming: true, context_length };
    },
    async *chat({ model, messages, tools, signal, options = {} }) {
      const body = { model, messages: toOpenAI(messages), stream: true, temperature: options.temperature ?? 0.3 };
      if (tools?.length) { body.tools = tools; body.tool_choice = 'auto'; }
      const pending = new Map(); // index -> {id, name, args}
      let reason = 'stop', usage;
      for await (const line of streamLines(`${base}/chat/completions`, body, { signal, headers })) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') break;
        let j; try { j = JSON.parse(data); } catch { continue; }
        if (j.error) throw new ProviderError(`${flavor}: ${j.error.message || JSON.stringify(j.error)}`);
        if (j.usage) usage = j.usage;
        const ch = j.choices?.[0]; if (!ch) continue;
        const d = ch.delta || {};
        const reasoning = d.reasoning_content ?? d.reasoning;   // llama.cpp --reasoning-format, LM Studio, vLLM
        if (reasoning) yield { type: 'thinking', text: reasoning };
        if (d.content) yield { type: 'token', text: d.content };
        for (const tc of d.tool_calls || []) {
          const k = tc.index ?? 0; const p = pending.get(k) || { id: tc.id, name: '', args: '' };
          if (tc.id) p.id = tc.id; if (tc.function?.name) p.name += tc.function.name; if (tc.function?.arguments) p.args += tc.function.arguments;
          pending.set(k, p);
        }
        if (ch.finish_reason) reason = ch.finish_reason;
      }
      for (const [k, p] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
        let args; try { args = p.args ? JSON.parse(p.args) : {}; } catch { args = { __unparseable: p.args }; }
        yield { type: 'tool_call', id: p.id || `call_${k}`, name: p.name, arguments: args };
      }
      yield { type: 'done', reason, usage };
    },
  };
}

// ---------------------------------------------------------------- Mock (deterministic; for tests, demos and offline UI work)
// Behaviour is driven only by the conversation it is given, never by NEXUS data it has not been shown:
//  - If the last message is a tool result, it summarises that result.
//  - If the user message matches a scripted rule (set via `script`), it emits that rule's tokens/tool calls.
//  - Otherwise it answers from the context block the server supplied ("[n] label" lines), citing [n].
function mock({ script = [], delayMs = 5, fail = null, models = ['mock-jarvis'] } = {}) {
  const state = { script: [...script], calls: [] };
  const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(new ProviderError('interrupted', { code: 'ABORTED' })); }, { once: true }); });
  return {
    kind: 'mock', baseUrl: 'mock://', state,
    async health() { if (fail === 'offline') throw new ProviderError('Cannot reach mock://: offline', { code: 'ECONNREFUSED', retryable: true }); return { ok: true, latency_ms: 0 }; },
    async listModels() { if (fail === 'offline') throw new ProviderError('offline', { code: 'ECONNREFUSED' }); return models.map(id => ({ id, size_bytes: 0, details: { family: 'mock' } })); },
    async capabilities() { return { tools: true, thinking: false, streaming: true, context_length: 32768 }; },
    setFail(f) { fail = f; },
    async *chat({ messages, tools, signal }) {
      state.calls.push({ messages, tools });
      if (fail === 'offline') throw new ProviderError('Cannot reach mock://: offline', { code: 'ECONNREFUSED', retryable: true });
      const last = messages[messages.length - 1];
      const user = [...messages].reverse().find(m => m.role === 'user')?.content || '';
      const emit = async function* (text) { for (const w of text.match(/\S+\s*/g) || []) { await sleep(delayMs, signal); yield { type: 'token', text: w }; if (fail === 'midstream') throw new ProviderError('Stream broke', { code: 'STREAM_BROKEN', retryable: true }); } };
      if (last.role === 'tool') {
        yield* emit(`Done. Tool result: ${String(last.content).slice(0, 300)}`);
        yield { type: 'done', reason: 'stop' }; return;
      }
      const rule = state.script.find(r => (r.match instanceof RegExp ? r.match.test(user) : user.includes(r.match)));
      if (rule) {
        if (rule.once) state.script.splice(state.script.indexOf(rule), 1);
        if (rule.text) yield* emit(rule.text);
        for (const tc of rule.tool_calls || []) yield { type: 'tool_call', id: `mock_${Math.random().toString(36).slice(2, 8)}`, name: tc.name, arguments: tc.arguments };
        yield { type: 'done', reason: rule.tool_calls?.length ? 'tool_calls' : 'stop' }; return;
      }
      const sys = messages.find(m => m.role === 'system')?.content || '';
      const refs = [...sys.matchAll(/^\[(\d+)\] ([^\n]+)/gm)].slice(0, 3);
      yield* emit(refs.length ? `From your records: ${refs.map(r => `${r[2].split(' — ')[0]} [${r[1]}]`).join('; ')}.` : 'I could not find anything in NEXUS about that.');
      yield { type: 'done', reason: 'stop' };
    },
  };
}

function createProvider(cfg) {
  switch (cfg.kind) {
    case 'ollama': return ollama(cfg);
    case 'lmstudio': return openaiCompatible({ ...cfg, flavor: 'lmstudio' });
    case 'llamacpp': return openaiCompatible({ ...cfg, flavor: 'llamacpp' });
    case 'openai': return openaiCompatible({ ...cfg, flavor: 'openai' });
    case 'mock': return mock(cfg);
    default: throw new ProviderError(`Unknown provider kind "${cfg.kind}"`);
  }
}

module.exports = { createProvider, ollama, openaiCompatible, mock, ProviderError, fetchJson };
