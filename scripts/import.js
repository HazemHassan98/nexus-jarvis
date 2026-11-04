// Import a JSONL corpus of source records (Gmail/Calendar/Drive exports) and run extraction rules + radar.
// Usage: node scripts/import.js [path]   (default: data/private/corpus.jsonl). Idempotent (source, external_id).
const fs = require('fs'), path = require('path');
const { importRecords } = require('../src/services');
const { runRadar } = require('../src/intel/radar');
const { pool } = require('../src/db');
(async () => {
  const p = process.argv[2] || path.join(__dirname, '..', 'data/private/corpus.jsonl');
  const recs = fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch { throw new Error(`Line ${i + 1}: invalid JSON`); }
  });
  for (const [i, r] of recs.entries()) if (!r.id || !r.source) throw new Error(`Line ${i + 1}: id and source are required`);
  console.log('import:', await importRecords(recs));
  console.log('radar:', await runRadar());
  await pool.end();
})().catch(e => { console.error(e.message); process.exit(1); });
