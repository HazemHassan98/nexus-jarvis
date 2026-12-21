// Zero-touch setup: find the model runtime already on this PC, pick an installed model, and calibrate JARVIS for it.
// Nothing is downloaded or changed in the runtime — JARVIS only chooses among models you already have.
const cfgMod = require('./config');
const { createProvider, fetchJson } = require('./providers');
const { toolDefinitions, TOOLS } = require('./tools');
const { systemPrompt, promptToolsText } = require('./persona');
const { contextBlock } = require('./memory');
const { parsePromptToolCall } = require('./conversation');
const { contextBudget, thinkFilter } = require('./context');

const KIND_RANK = { ollama: 0, lmstudio: 1, llamacpp: 2, openai: 3 };
const isEmbedding = m => m.capabilities?.embedding_only === true || m.lmstudio_type === 'embeddings' ||
  /(^|[-_/:.])(embed|embedding|embeddings|bge|e5-|minilm|rerank|reranker)([-_/:.]|$)/i.test(m.id);

/** LM Studio exposes which models are actually loaded via its REST API (best effort; older versions lack it). */
async function lmStudioState(r) {
  const root = r.baseUrl.replace(/\/v1$/, '');
  const j = await fetchJson(`${root}/api/v0/models`, { timeoutMs: 2500 }).catch(() => null);
  for (const m of j?.data || []) { const x = r.models.find(y => y.id === m.id); if (x) { x.lmstudio_type = m.type; if (m.state === 'loaded') (r.loaded ||= []).push({ id: m.id }); } }
}

/**
 * Chooses one installed chat model. Preference: already loaded in memory (instant, and clearly what you use) >
 * supports tool calling > most recently installed/updated. Ollama's native API wins over the same server's /v1 duplicate.
 */
async function chooseModel(runtimes) {
  const live = runtimes.filter(r => r.reachable && r.models?.length);
  for (const r of live) if (r.kind === 'lmstudio') await lmStudioState(r);
  const seenHosts = new Set(); const cands = [];
  for (const r of live.sort((a, b) => (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9))) {
    const host = new URL(r.baseUrl).host; if (seenHosts.has(host)) continue; seenHosts.add(host);
    const loaded = new Set((r.loaded || []).map(l => l.id));
    for (const m of r.models) {
      if (isEmbedding(m)) continue;
      const t = m.modified_at ? Date.parse(m.modified_at) || 0 : 0;
      cands.push({ kind: r.kind, baseUrl: r.baseUrl, model: m.id, loaded: loaded.has(m.id), tools: m.capabilities?.tools ?? null, t, rank: KIND_RANK[r.kind] ?? 9 });
    }
  }
  if (!cands.length) return null;
  cands.sort((a, b) => (b.loaded - a.loaded) || ((b.tools === true) - (a.tools === true)) || (a.rank - b.rank) || (b.t - a.t));
  const c = cands[0];
  const reason = c.loaded ? 'it is already loaded in memory' : c.tools === true ? 'it supports tool calling' + (c.t ? ' and is your most recently installed such model' : '') : c.t ? 'it is your most recently installed chat model' : 'it is the first chat model the runtime lists';
  return { kind: c.kind, baseUrl: c.baseUrl, model: c.model, reason, alternatives: cands.slice(1, 6).map(x => `${x.kind}:${x.model}`) };
}

async function once(provider, model, messages, tools, options, timeoutMs) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now(); let ttft = null, text = '', calls = [], chunks = 0; const tf = thinkFilter();
  try {
    for await (const e of provider.chat({ model, messages, tools, signal: ctrl.signal, options })) {
      if (e.type === 'token') { const r = tf.push(e.text); if (r.reset) text = ''; if (r.visible) { if (ttft === null) ttft = Date.now() - t0; text += r.visible; chunks++; } }
      else if (e.type === 'tool_call') calls.push(e);
    }
    text += tf.flush().visible;
    return { ttft, ms: Date.now() - t0, text, calls, chunks };
  } finally { clearTimeout(t); }
}

const PROBES = [
  { q: 'List my open tasks.', tool: 'list_tasks' },
  { q: 'Search my notes for anything about ClickHouse partitioning.', tool: 'search_knowledge' },
];
const GROUNDING = [{ n: 1, type: 'decision', id: 'cal', label: 'Match properties by normalised address first', detail: 'Decision (decided) — outcome: identical properties are matched by normalised address before any fuzzy matching.' }];

/** A few short probes against the real model: which tool-calling mode works, does it stream, does it cite. */
async function calibrate({ provider, model, log = () => {} }) {
  const caps = await provider.capabilities(model).catch(() => ({}));
  const budget = contextBudget(provider.kind, caps, (await cfgMod.getConfig()).context_tokens);
  const options = { num_ctx: provider.kind === 'ollama' ? budget : undefined, think: caps.thinking ? false : undefined, temperature: 0 };
  const defs = toolDefinitions();
  const out = { model, kind: provider.kind, at: new Date().toISOString(), context_budget: budget, thinking_model: !!caps.thinking, results: {} };
  const run = async mode => {
    let ok = 0; const details = [];
    for (const p of PROBES) {
      const sys = systemPrompt({ persona: { name: 'JARVIS', style: 'concise' }, toolMode: mode, toolsText: mode === 'prompt' ? promptToolsText(defs) : '', context: contextBlock([]) });
      const r = await once(provider, model, [{ role: 'system', content: sys }, { role: 'user', content: p.q }], mode === 'native' ? defs : undefined, options, details.length ? 60000 : 180000);
      const call = mode === 'native' ? r.calls[0] : parsePromptToolCall(r.text);
      const valid = !!call && call.name === p.tool && TOOLS[p.tool].schema.safeParse(call.arguments ?? {}).success;
      if (valid) ok++;
      details.push({ q: p.q, expect: p.tool, got: call?.name || null, valid, ms: r.ms });
      if (out.ttft_ms == null && r.ttft != null) out.ttft_ms = r.ttft;
      if (out.streaming == null) out.streaming = r.chunks > 1 || !!call;
    }
    return { ok, of: PROBES.length, details };
  };
  try {
    log(`[jarvis] self-test: probing ${model} (tool calling, streaming, grounding)…`);
    out.results.native = await run('native');
    if (out.results.native.ok < PROBES.length) out.results.prompt = await run('prompt');
    const n = out.results.native.ok, p = out.results.prompt?.ok ?? -1;
    out.tool_mode = n >= p && n > 0 ? 'native' : p > 0 ? 'prompt' : 'off';
    const g = await once(provider, model, [{ role: 'system', content: systemPrompt({ persona: { name: 'JARVIS', style: 'concise' }, toolMode: 'off', context: contextBlock(GROUNDING) }) }, { role: 'user', content: 'What did we decide about matching identical properties?' }], undefined, options, 90000);
    out.results.grounding = { cites_record: /\[1\]/.test(g.text), mentions_fact: /address/i.test(g.text), answer: g.text.slice(0, 240) };
    out.ok = true;
  } catch (e) {
    out.ok = false; out.error = e.name === 'AbortError' ? 'The model did not answer within 3 minutes (it may be too large for this PC, or still loading).' : e.message;
    out.tool_mode = null;
  }
  log(`[jarvis] self-test: ${out.ok ? `tool mode ${out.tool_mode} (native ${out.results.native?.ok}/${PROBES.length}${out.results.prompt ? `, prompt ${out.results.prompt.ok}/${PROBES.length}` : ''}), streaming ${out.streaming ? 'yes' : 'no'}, cites records ${out.results.grounding?.cites_record ? 'yes' : 'no'}` : `failed — ${out.error}`}`);
  return out;
}

let running = null;
/**
 * Make JARVIS ready: if no model is configured, discover and choose one; then calibrate if this model has not been.
 * Safe to call repeatedly (concurrent calls share one run). Returns a status object for the diagnostics panel.
 */
function autoConfigure(opts = {}) { return (running ||= doAutoConfigure(opts).finally(() => { running = null; })); }
async function doAutoConfigure({ force = false, recalibrate = false, log = console.log, notify = async () => {} } = {}) {
  let cfg = await cfgMod.getConfig();
  if (cfg.provider.kind === 'mock') return { ok: true, skipped: 'mock provider' };
  if (force || !cfg.provider.model) {
    let chose;
    if (process.env.NEXUS_LLM_MODEL && !force) chose = { kind: cfg.provider.kind, baseUrl: cfg.provider.baseUrl, model: process.env.NEXUS_LLM_MODEL, reason: 'it is set in .env (NEXUS_LLM_MODEL)' };
    else {
      const found = await cfgMod.discover();
      chose = await chooseModel(found);
      if (!chose) {
        const status = { ok: false, reason: 'No local model runtime is answering yet (looked for Ollama, LM Studio, llama.cpp and other OpenAI-compatible servers on their usual ports). JARVIS will connect automatically as soon as one is running.', probed: found.map(f => `${f.kind} ${f.baseUrl}: ${f.reachable ? `${f.models?.length || 0} models` : 'not running'}`) };
        await cfgMod.setConfig({ auto_selected: { ok: false, reason: status.reason, at: new Date().toISOString() } });
        return status;
      }
    }
    await cfgMod.setConfig({ provider: { kind: chose.kind, baseUrl: chose.baseUrl, model: chose.model, apiKey: '' }, auto_selected: { ok: true, ...chose, at: new Date().toISOString() } });
    log(`[jarvis] using ${chose.kind} model "${chose.model}" because ${chose.reason}`);
    await notify({ kind: 'system', title: `Connected to your local model: ${chose.model}`, body: `Chosen automatically because ${chose.reason}. You can switch models in Settings.`, dedupe_key: `autoselect:${chose.kind}:${chose.model}` });
    cfg = await cfgMod.getConfig();
  }
  if (recalibrate || force || cfg.calibration?.model !== cfg.provider.model || cfg.calibration?.ok === false) {
    await cfgMod.assertLocalEndpoint(cfg.provider.baseUrl);
    const cal = await calibrate({ provider: createProvider(cfg.provider), model: cfg.provider.model, log });
    await cfgMod.setConfig({ calibration: cal });
    await notify({ kind: 'system', title: cal.ok ? `Self-test passed for ${cal.model}` : `Self-test could not complete for ${cal.model}`, body: cal.ok ? `Tool calling: ${cal.tool_mode}. Streaming: ${cal.streaming ? 'yes' : 'no'}. Cites your records: ${cal.results.grounding?.cites_record ? 'yes' : 'not reliably'}.` : cal.error, dedupe_key: `calibration:${cal.model}:${cal.at}` });
    return { ok: cal.ok, provider: cfg.provider, calibration: cal };
  }
  return { ok: true, provider: cfg.provider, calibration: cfg.calibration };
}

module.exports = { autoConfigure, chooseModel, calibrate, isEmbedding };
