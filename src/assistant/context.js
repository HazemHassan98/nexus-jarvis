// Fitting a turn into the model's context window, and separating "reasoning" output from the answer.
// Pure functions — unit-tested in test/assistant.test.js.

/** Conservative token estimate (~3.2 chars/token for English + JSON). Over-estimating is the safe direction. */
const estTokens = s => Math.ceil(String(s ?? '').length / 3.2);

/**
 * Context window to use for a model, in tokens. It must stay CONSTANT for a given model:
 * Ollama reloads the model whenever num_ctx changes between requests.
 */
function contextBudget(kind, caps = {}, configured) {
  const set = Number(configured) || 0;
  if (set) return set;
  const cap = Number(process.env.NEXUS_LLM_MAX_CTX || 8192);           // more context = more VRAM; 8k is a safe default
  if (caps.context_length) return Math.max(2048, Math.min(caps.context_length, cap));
  if (kind === 'ollama') return Math.min(cap, 8192);
  return Number(process.env.NEXUS_LLM_CTX || 4096);                    // OpenAI-compatible servers often don't say; assume the common default
}

/**
 * Shrinks a turn until it fits `budget - reserve` tokens, in this order:
 *  1. drop the oldest exchanges (never the current one: the last user message and everything after it),
 *  2. shorten tool results inside the current exchange,
 *  3. include fewer retrieved records (never fewer than 3).
 * The system prompt (rules + records) is therefore never the part that gets cut — unlike a runtime that
 * silently truncates the *beginning* of an over-long prompt.
 */
function fitPrompt({ build, records, history, tools, budget, reserve = 1024 }) {
  const limit = budget - reserve;
  const toolTok = tools?.length ? estTokens(JSON.stringify(tools)) : 0;
  let recs = [...records];
  const hist = history.map(m => ({ ...m }));
  const msgTok = m => estTokens(m.content) + (m.tool_calls ? estTokens(JSON.stringify(m.tool_calls)) : 0) + 4;
  const size = () => estTokens(build(recs)) + toolTok + hist.reduce((a, m) => a + msgTok(m), 0);
  const steps = new Set();
  const lastUser = () => { for (let i = hist.length - 1; i >= 0; i--) if (hist[i].role === 'user') return i; return 0; };
  while (size() > limit && lastUser() > 0) {
    hist.shift();
    while (hist.length && hist[0].role !== 'user') hist.shift();   // never leave an orphaned tool result / tool call at the front
    steps.add('history');
  }
  if (size() > limit) for (const m of hist) if (m.role === 'tool' && m.content.length > 1200) { m.content = m.content.slice(0, 1200) + '… [shortened to fit the context window]'; steps.add('tool_results'); }
  while (size() > limit && recs.length > 3) { recs = recs.slice(0, -1); steps.add('records'); }
  return { system: build(recs), records: recs, history: hist, est_tokens: size(), budget, fits: size() <= limit, steps: [...steps], history_dropped: history.length - hist.length };
}

/**
 * Streaming filter for reasoning models that write their chain of thought inline as <think>…</think>
 * (DeepSeek-R1, Qwen3 and others on runtimes that don't separate it). Tags may be split across chunks.
 * push(chunk) → { visible, thinking, reset }. `reset` means a closing tag arrived without an opening one:
 * everything shown so far was reasoning and must be withdrawn.
 */
function thinkFilter(open = '<think>', close = '</think>') {
  let inside = false, pending = '', sawAny = false;
  const tail = (s, tag) => { for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (tag.startsWith(s.slice(-k))) return k; return 0; };
  return {
    push(chunk) {
      let s = pending + chunk, visible = '', thinking = '', reset = false; pending = '';
      while (s.length) {
        if (!inside) {
          const i = s.indexOf(open), j = s.indexOf(close);
          if (j !== -1 && (i === -1 || j < i) && !sawAny) { thinking += visible + s.slice(0, j); visible = ''; s = s.slice(j + close.length); reset = true; sawAny = true; continue; }
          if (i === -1) { const k = Math.max(tail(s, open), sawAny ? 0 : tail(s, close)); visible += s.slice(0, s.length - k); pending = s.slice(s.length - k); break; }
          visible += s.slice(0, i); s = s.slice(i + open.length); inside = true; sawAny = true;
        } else {
          const j = s.indexOf(close);
          if (j === -1) { const k = tail(s, close); thinking += s.slice(0, s.length - k); pending = s.slice(s.length - k); break; }
          thinking += s.slice(0, j); s = s.slice(j + close.length); inside = false;
        }
      }
      return { visible, thinking, reset };
    },
    flush() { const p = pending; pending = ''; return inside ? { visible: '', thinking: p } : { visible: p, thinking: '' }; },
    get inside() { return inside; },
  };
}

/** Heuristic: is this provider error the prompt not fitting the loaded context? */
const isContextError = msg => /context (length|size|window)|n_ctx|exceeds? (the )?(available )?context|too many tokens|prompt is too long|maximum context/i.test(String(msg || ''));

module.exports = { estTokens, contextBudget, fitPrompt, thinkFilter, isContextError };
