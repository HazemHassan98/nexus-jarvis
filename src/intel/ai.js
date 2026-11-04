// Optional AI provider interface. Off by default; nothing in NEXUS requires it.
// A provider must implement extract(text) -> [{type, text, due_date}] and is scored by the same eval harness as rules.
const providers = {
  none: { name: 'none', enabled: false, async extract() { return []; } },
  anthropic: {
    name: 'anthropic',
    get enabled() { return Boolean(process.env.ANTHROPIC_API_KEY); },
    async extract(text) {
      if (!this.enabled) return [];
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: process.env.NEXUS_AI_MODEL || 'claude-haiku-5-5', max_tokens: 1024,
          system: 'Extract commitments, requests, and deadlines from the text. Return ONLY a JSON array of {"type": "commitment_by_me"|"request_to_me"|"deadline", "text": exact quote, "due_date": "YYYY-MM-DD"|null}. Return [] if none. Never invent items not present in the text.',
          messages: [{ role: 'user', content: text.slice(0, 20000) }],
        }),
      });
      if (!res.ok) throw new Error(`AI provider error ${res.status}`);
      const body = await res.json();
      const out = JSON.parse((body.content?.[0]?.text || '[]').match(/\[[\s\S]*\]/)?.[0] || '[]');
      // Keep only quotes that literally occur in the source text -> every AI item has a verifiable span.
      return out.filter(x => x && typeof x.text === 'string' && text.includes(x.text)).map(x => ({ ...x, rule_id: 'AI_' + this.name, span_start: text.indexOf(x.text), span_end: text.indexOf(x.text) + x.text.length }));
    },
  },
};
function provider() { const p = providers[process.env.NEXUS_AI_PROVIDER || 'none'] || providers.none; return p; }
module.exports = { provider, providers };
