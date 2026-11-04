// Starts NEXUS on the TEST database seeded with the validation scenario + (if present) the private corpus, for UX audits.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
const fs = require('fs'), path = require('path');
const { reset, pool } = require('../../test/helpers');
const { createApp } = require('../../src/server');
const { loadScenario } = require('../../test/fixtures/scenario');
(async () => {
  await reset();
  const corpus = path.join(__dirname, '../../data/private/corpus.jsonl');
  if (fs.existsSync(corpus)) await require('../../src/services').importRecords(fs.readFileSync(corpus, 'utf8').trim().split('\n').map(JSON.parse));
  const port = Number(process.env.PORT || 3100);
  const srv = createApp().listen(port, '127.0.0.1');
  const call = async (method, p, body) => { const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  await new Promise(r => srv.once('listening', r));
  await loadScenario(call);
  await call('POST', '/inbox', { content: 'Look into using address normalization (libpostal) before matching' });
  await call('POST', '/recommendations/run'); await call('POST', '/briefing');
  console.log(`seeded UX server on http://127.0.0.1:${port}`);
  const stop = async () => { srv.close(); await reset(); await pool.end(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
})();
