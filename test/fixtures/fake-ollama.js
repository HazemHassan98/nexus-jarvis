// A fake Ollama server speaking the real wire format, with a deterministic "model" that calls the tool a probe asks for.
// Used to test auto-selection, calibration and zero-config startup without a real model.
const http = require('http');

function startFakeOllama({ port = 0, models, loaded = [], behaviour = 'good' } = {}) {
  models ||= [
    { name: 'nomic-embed-text:latest', size: 274e6, modified_at: '2026-10-30T10:00:00Z', caps: ['embedding'] },
    { name: 'llama3.2:3b', size: 2.0e9, modified_at: '2026-09-01T10:00:00Z', caps: ['completion'] },
    { name: 'qwen2.5:7b', size: 4.7e9, modified_at: '2026-10-01T10:00:00Z', caps: ['completion', 'tools'] },
  ];
  const requests = [];
  const read = req => new Promise(r => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); });
  const server = http.createServer(async (req, res) => {
    const body = req.method === 'POST' ? await read(req) : {};
    requests.push({ url: req.url, body });
    const json = o => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return json({ version: '0.12.6' });
    if (req.url === '/api/tags') return json({ models: models.map(m => ({ name: m.name, model: m.name, size: m.size, modified_at: m.modified_at, details: { family: 'x', parameter_size: '7B', quantization_level: 'Q4_K_M' } })) });
    if (req.url === '/api/ps') return json({ models: loaded.map(n => ({ name: n, size: 5e9, size_vram: 5e9 })) });
    if (req.url === '/api/show') { const m = models.find(x => x.name === body.model); return json({ capabilities: m?.caps || ['completion'], model_info: { 'x.context_length': 32768 } }); }
    if (req.url === '/api/chat') {
      const user = [...(body.messages || [])].reverse().find(m => m.role === 'user')?.content || '';
      const w = o => res.write(JSON.stringify(o) + '\n');
      const done = () => res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 500, eval_count: 20 }) + '\n');
      if (behaviour === 'no-tools' || !body.tools) {
        // Grounding probe / prompt-mode probe / normal chat
        const sys = body.messages?.[0]?.content || '';
        if (/To use one, reply with ONLY this block/.test(sys) && /tasks/i.test(user)) { w({ message: { content: '```tool\n{"name":"list_tasks","arguments":{}}\n```' }, done: false }); return done(); }
        if (/To use one, reply with ONLY this block/.test(sys)) { w({ message: { content: '```tool\n{"name":"search_knowledge","arguments":{"query":"ClickHouse partitioning"}}\n```' }, done: false }); return done(); }
        w({ message: { content: 'We match identical properties ' }, done: false }); w({ message: { content: 'by normalised address first [1].' }, done: false }); return done();
      }
      const last = body.messages?.[body.messages.length - 1];
      if (last?.role === 'tool') { w({ message: { content: 'Here is what I found in your records.' }, done: false }); return done(); }   // answer once the tool result is in
      if (/tasks/i.test(user)) w({ message: { content: '', tool_calls: [{ function: { name: 'list_tasks', arguments: {} } }] }, done: false });
      else if (/search/i.test(user)) w({ message: { content: '', tool_calls: [{ function: { name: 'search_knowledge', arguments: { query: 'ClickHouse partitioning' } } }] }, done: false });
      else { w({ message: { content: 'We match identical properties ' }, done: false }); w({ message: { content: 'by normalised address first [1].' }, done: false }); }
      return done();
    }
    res.statusCode = 404; res.end('{}');
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, requests, close: () => new Promise(c => server.close(c)) })));
}

module.exports = { startFakeOllama };
