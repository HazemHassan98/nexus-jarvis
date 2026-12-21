// Backtest: replay the corpus day by day into an isolated DB and record when each radar rule would first have fired.
// Requires DATABASE_URL pointing at a scratch database (it is wiped). Writes eval/backtest.md (titles redacted to rule + date).
const fs = require('fs'), path = require('path');
process.env.DATABASE_URL = process.env.BACKTEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
const { pool } = require('../src/db');
const { importRecords } = require('../src/services');
const { runRadar } = require('../src/intel/radar');
(async () => {
  const p = process.argv[2] || path.join(__dirname, '..', 'data/private/corpus.jsonl');
  const recs = fs.readFileSync(p, 'utf8').trim().split('\n').map(JSON.parse);
  await pool.query('TRUNCATE recommendation, extraction, relationship, task, note, decision, inbox_item, project, source_record, daily_briefing CASCADE');
  const dated = recs.filter(r => r.date).sort((a, b) => new Date(a.date) - new Date(b.date));
  const undated = recs.length - dated.length;
  const start = new Date(dated[0].date.slice(0, 10)), end = new Date();
  const first = new Map();
  for (let d = new Date(start); d <= end; d = new Date(d.getTime() + 86400000)) {
    const dayEnd = new Date(d.getTime() + 86400000);
    await importRecords(dated.filter(r => new Date(r.date) < dayEnd), 'backtest');
    await runRadar(dayEnd);
    for (const r of (await pool.query(`SELECT fingerprint, rule_id, title, evidence FROM recommendation`)).rows)
      if (!first.has(r.fingerprint)) first.set(r.fingerprint, { rule: r.rule_id, day: d.toISOString().slice(0, 10), title: r.title, ev: r.evidence });
  }
  // Observed outcome per flagged source record, from the data itself.
  const rows = [...first.values()];
  let md = `# Radar backtest\n\nReplayed ${dated.length} dated records from ${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)} (${undated} undated records excluded — Gmail summary view did not return dates).\n\n` +
    `Each row: the first simulated day a rule would have raised the finding.\n\n| rule | first fired | finding |\n|---|---|---|\n` +
    rows.sort((a, b) => a.day.localeCompare(b.day)).map(r => `| ${r.rule} | ${r.day} | ${r.title.replace(/\|/g, '/')} |`).join('\n') +
    `\n\n**Ground truth is not established by this script.** Whether each flagged item actually slipped must be confirmed by the owner; see TESTING.md.\n`;
  // Full table (with subjects) stays private; the committed report is redacted to rule + date + evidence id.
  fs.mkdirSync(path.join(__dirname, '..', 'eval/private'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'eval/private/backtest_full.md'), md);
  const red = md.replace(/\| ([A-Za-z_0-9]+) \| (\d{4}-\d{2}-\d{2}) \| [^\n]*\|/g, (m, rule, day) => {
    const r = rows.find(x => x.rule === rule && x.day === day); return `| ${rule} | ${day} | evidence: ${(r?.ev || []).map(e => e.type).join(', ')} |`; });
  fs.writeFileSync(path.join(__dirname, '..', 'eval/backtest.md'), red);
  console.log(md);
  await pool.query('TRUNCATE recommendation, extraction, relationship, task, note, decision, inbox_item, project, source_record, daily_briefing CASCADE');
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
