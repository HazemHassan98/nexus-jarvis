// Runs the synthetic validation scenario against a scratch DB and records the engine's ACTUAL outputs
// to eval/intelligence-transcript.md. Real imported records (if present) are loaded as noise; their labels are redacted.
// Usage: npm run validate:intel   (uses TEST_DATABASE_URL / nexus_test, which is wiped before and after)
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
const fs = require('fs'), path = require('path');
const { reset, start, pool } = require('../test/helpers');
const { loadScenario } = require('../test/fixtures/scenario');
(async () => {
  await reset();
  const app = await start();
  const corpus = path.join(__dirname, '..', 'data/private/corpus.jsonl');
  let noise = 0;
  if (fs.existsSync(corpus)) { const r = await require('../src/services').importRecords(fs.readFileSync(corpus, 'utf8').trim().split('\n').map(JSON.parse)); noise = r.inserted; }
  const S = await loadScenario(app.call);
  const mine = new Set([S.project, ...S.notes, S.extra, ...S.decisions, ...S.tasks, S.decoyProject, S.decoyDecision, S.decoyNote, S.decoyTask].map(x => x.id));
  const lab = (id, label) => (mine.has(id) ? label : '[real imported record — redacted]');
  const get = async p => (await app.call('GET', p)).body;
  await app.call('POST', '/recommendations/run');
  let md = `# Intelligence transcript (generated ${new Date().toISOString()})\n\nActual API responses for the synthetic scenario. Background noise: ${noise} real imported records (labels redacted).\n`;
  const t0 = Date.now(); const s1 = await get('/search?q=property%20matching&types=decision'); const ms = Date.now() - t0;
  md += `\n## Q1 \`GET /search?q=property matching&types=decision\` (${ms} ms)\n\n| rank | decision | score |\n|---|---|---|\n` + s1.map((r, i) => `| ${i + 1} | ${lab(r.id, r.label)} | ${Number(r.rank).toFixed(3)} |`).join('\n') + '\n';
  const un = await get('/unresolved?project_id=' + S.project.id);
  md += `\n## \`GET /unresolved?project_id=MarkeTrax\`\n\n| record | quoted span | topics | provenance |\n|---|---|---|---|\n` + un.map(u => `| ${u.record.type}: ${u.record.label} | “${u.text}” [${u.span_start}–${u.span_end}] | ${u.topics.join(', ')} | ${u.provenance.kind} / ${u.provenance.rule_id} |`).join('\n') + '\n';
  const recs = (await get('/recommendations')).filter(r => r.evidence.some(e => mine.has(e.id)));
  md += `\n## Recommendations citing scenario records\n`;
  for (const r of recs) md += `\n### P${r.priority} ${r.title}\n- rule: \`${r.rule_id}\` · provenance: ${r.provenance.kind}\n- explanation: ${r.explanation}\n- next action: **${r.suggested_action}**\n- evidence:\n${r.evidence.map(e => `  - [${e.role || 'evidence'}] ${e.type}: ${lab(e.id, e.label)}`).join('\n')}\n`;
  const b = (await app.call('POST', '/briefing')).body.content;
  md += `\n## Briefing (\`POST /briefing\`)\n\nPriorities:\n${b.priorities.map((p, i) => `${i + 1}. ${lab(p.id, p.label)} — why: ${mine.has(p.id) ? p.why : '[redacted]'} — \`${p.provenance.rule_id}\``).join('\n')}\n${b.priorities_note ? `\n> ${b.priorities_note}\n` : ''}\nUnresolved (scenario):\n${b.unresolved.filter(u => mine.has(u.record_id)).map(u => `- ${u.record_type}: “${u.text}”`).join('\n')}\n\nOpen decisions (scenario): ${b.decisions.filter(d => mine.has(d.id)).map(d => `“${d.title}”`).join(', ') || 'none'}\n`;
  const rel = await get(`/related/project/${S.project.id}`);
  md += `\n## \`GET /related/project/MarkeTrax\`\n\n${rel.linked.map(l => `- ${l.type} (${l.kind}): ${l.label}`).join('\n')}\n`;
  fs.writeFileSync(path.join(__dirname, '..', 'eval/intelligence-transcript.md'), md);
  await app.close(); await reset();
  const left = (await pool.query(`SELECT (SELECT count(*) FROM project)+(SELECT count(*) FROM note)+(SELECT count(*) FROM decision)+(SELECT count(*) FROM task)+(SELECT count(*) FROM recommendation)+(SELECT count(*) FROM source_record) n`)).rows[0].n;
  console.log(md); console.log(`cleanup: ${left} scenario/noise rows left in scratch DB`);
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
