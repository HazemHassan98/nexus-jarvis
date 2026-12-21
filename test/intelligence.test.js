// Intelligence-engine validation (NEXUS_INTELLIGENCE_VALIDATION.md).
// The scenario is loaded through the public HTTP API — the same path a user takes — into the test DB,
// optionally on top of the owner's private real corpus as background noise. Expected answers live ONLY here;
// the engine contains no scenario-specific strings (enforced by the last test).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const { reset, start, pool } = require('./helpers');

const CORPUS = path.join(__dirname, '..', 'data/private/corpus.jsonl');
let app, S = {}; // ids of scenario records
const call = (...a) => app.call(...a);
const ok = async (p) => { const r = await p; assert.ok(r.status < 300, `HTTP ${r.status}: ${JSON.stringify(r.body)}`); return r.body; };

const { loadScenario: load } = require('./fixtures/scenario');
const loadScenario = async () => { S = await load(call); };

test.before(async () => {
  await reset();
  app = await start();
  if (fs.existsSync(CORPUS)) {
    const { importRecords } = require('../src/services');
    await importRecords(fs.readFileSync(CORPUS, 'utf8').trim().split('\n').map(JSON.parse));
  }
  await loadScenario();
  await ok(call('POST', '/recommendations/run'));
});
test.after(async () => {
  await reset();
  const left = (await pool.query(`SELECT (SELECT count(*) FROM project)+(SELECT count(*) FROM note)+(SELECT count(*) FROM decision)+(SELECT count(*) FROM task)+(SELECT count(*) FROM recommendation) n`)).rows[0].n;
  assert.equal(Number(left), 0, 'temporary scenario data removed');
  await app.close(); await pool.end();
});

const ids = xs => new Set(xs.map(x => x.id));

test('S1 retrieval: decisions about property matching — the matching decisions, ranked above decoys', async () => {
  const res = await ok(call('GET', '/search?q=' + encodeURIComponent('property matching') + '&types=decision'));
  assert.ok(res.every(r => r.type === 'decision'), 'type filter honoured');
  const relevant = [S.decisions[1].id, S.decisions[3].id]; // matched-entity layer, matching not implemented
  const top = res.slice(0, relevant.length).map(r => r.id);
  for (const id of relevant) assert.ok(top.includes(id), `relevant decision ${id} in top-${relevant.length}: got ${res.map(r => r.label).join(' | ')}`);
  const decoyRank = res.findIndex(r => r.id === S.decoyDecision.id);
  assert.ok(decoyRank === -1 || decoyRank >= relevant.length, 'decoy "matching button styles" ranks below the real ones');
  assert.ok(!res.some(r => r.id === S.decisions[2].id), 'price-history decision is not returned for matching');
});

test('S2 decided architecture vs unfinished implementation are kept apart', async () => {
  const unresolved = await ok(call('GET', '/unresolved?project_id=' + S.project.id));
  const u = new Set(unresolved.map(x => x.record.id));
  for (const d of S.decisions.slice(0, 3)) assert.ok(!u.has(d.id), `decided "${d.title}" is not reported as unresolved`);
  assert.ok(u.has(S.decisions[3].id), '"not yet implemented" statement is unresolved');
  const rec = (await ok(call('GET', '/recommendations'))).find(r => r.rule_id.startsWith('UNRESOLVED_TOPIC') && r.evidence.some(e => e.id === S.tasks[0].id));
  assert.ok(rec, 'unresolved-topic recommendation exists for the matching task');
  const decided = rec.evidence.filter(e => e.role === 'decided_constraint').map(e => e.id);
  assert.ok(decided.includes(S.decisions[1].id), 'matched-entity decision cited as a decided constraint, not as done work');
  const work = rec.evidence.filter(e => e.role === 'open_work').map(e => e.id);
  assert.deepEqual(work, [S.tasks[0].id], 'only the matching task is the open work for this topic');
});

test('S3 unresolved work: all open tasks + unresolved statements of the project, nothing from the decoy', async () => {
  const tasks = await ok(call('GET', '/tasks?project_id=' + S.project.id));
  assert.deepEqual(ids(tasks.filter(t => t.status === 'todo')), ids(S.tasks));
  const unresolved = await ok(call('GET', '/unresolved?project_id=' + S.project.id));
  const u = new Set(unresolved.map(x => x.record.id));
  assert.ok(u.has(S.extra.id) && u.has(S.decisions[3].id));
  assert.ok(!u.has(S.decoyNote.id), 'decoy project statement excluded when scoped to MarkeTrax');
  for (const x of unresolved) assert.equal(x.record_text.slice(x.span_start, x.span_end), x.text, 'each finding quotes its record exactly');
});

test('S4 multiple notes connected to the same project', async () => {
  const rel = await ok(call('GET', `/related/project/${S.project.id}`));
  const linked = ids(rel.linked);
  for (const n of [...S.notes, S.extra]) assert.ok(linked.has(n.id), `note "${n.title}" linked`);
  assert.ok(!linked.has(S.decoyNote.id));
  // A note written without choosing a project still surfaces the project as a suggestion.
  const loose = await ok(call('POST', '/notes', { title: 'Dedup idea', body: 'For MarkeTrax: hash address + area to find identical properties across websites.' }));
  const r2 = await ok(call('GET', `/related/note/${loose.id}`));
  assert.ok(r2.suggestions.some(s => s.id === S.project.id), 'unlinked note suggests MarkeTrax');
  await ok(call('DELETE', `/notes/${loose.id}`));
});

test('S5 detects that matching logic is not implemented', async () => {
  const unresolved = await ok(call('GET', '/unresolved?project_id=' + S.project.id));
  const m = unresolved.filter(x => x.topics.includes('match'));
  assert.ok(m.length >= 2, `matching flagged in ≥2 records, got ${m.length}`);
  assert.ok(m.some(x => /not yet been implemented/.test(x.text)));
});

test('S6 daily briefing is useful for this project state', async () => {
  const b = (await ok(call('POST', '/briefing'))).content;
  assert.ok(b.priorities.length >= 1, 'at least one priority');
  // With real imported mail present, a dated deadline may legitimately outrank an undated design task,
  // so the requirement is: the matching task is in the top 3, with a reason, and no signal-free task outranks it.
  const i = b.priorities.findIndex(p => p.id === S.tasks[0].id);
  assert.ok(i >= 0, `matching task among priorities: ${b.priorities.map(p => p.label).join(' | ')}`);
  assert.match(b.priorities[i].why, /unresolved/i);
  for (const t of S.tasks.slice(1)) { const j = b.priorities.findIndex(p => p.id === t.id); assert.ok(j === -1 || j > i, `"${t.title}" has no signal and must not outrank it`); }
  assert.ok(b.unresolved?.some(u => u.record_id === S.decisions[3].id), 'briefing lists unresolved statements');
  assert.ok(!b.decisions.some(d => S.decisions.slice(0, 3).some(x => x.id === d.id)), 'decided decisions are not listed as unresolved decisions');
  assert.ok(!b.priorities.some(p => p.id === S.decoyTask.id), 'no unrelated low-signal task promoted');
});

test('S7 recommends a logical next action that names the existing task', async () => {
  const rec = (await ok(call('GET', '/recommendations'))).find(r => r.rule_id.startsWith('UNRESOLVED_TOPIC') && r.evidence.some(e => e.id === S.tasks[0].id));
  assert.match(rec.suggested_action, /Design a matching mechanism/);
  assert.match(rec.suggested_action, /matched-entity layer/i, 'carries the decided constraint into the next action');
  // Ablation: without the task, the next action becomes "create a task".
  await ok(call('PATCH', `/tasks/${S.tasks[0].id}`, { status: 'dropped' }));
  await ok(call('POST', '/recommendations/run'));
  const after = (await ok(call('GET', '/recommendations'))).filter(r => r.rule_id.startsWith('UNRESOLVED_TOPIC') && r.evidence.some(e => e.id === S.extra.id));
  assert.ok(after.length && after.every(r => /create a task/i.test(r.suggested_action)), 'no open task → suggests creating one');
  await ok(call('PATCH', `/tasks/${S.tasks[0].id}`, { status: 'todo' }));
  await ok(call('POST', '/recommendations/run'));
});

test('S8 every recommendation has resolvable evidence', async () => {
  const recs = await ok(call('GET', '/recommendations'));
  assert.ok(recs.length > 0);
  for (const r of recs) {
    assert.ok(r.evidence.length > 0, r.title);
    for (const e of r.evidence) assert.equal((await call('GET', `/records/${e.type}/${e.id}`)).status, 200, `evidence ${e.type}:${e.id} of "${r.title}" exists`);
  }
});

test('S9 no invented facts: quotes are verbatim, no dates/deadlines that are not in the data', async () => {
  const recs = (await ok(call('GET', '/recommendations'))).filter(r => r.evidence.some(e => [S.project.id, ...S.tasks.map(t => t.id), ...S.notes.map(n => n.id), S.extra.id, ...S.decisions.map(d => d.id)].includes(e.id)));
  for (const r of recs) {
    assert.ok(!['OVERDUE_TASKS_v1', 'PRIORITY_CONFLICT_v1', 'STALE_PROJECT_v1', 'DECISION_AWAITING_v1'].includes(r.rule_id), `no ${r.rule_id}: the scenario has no dates and is fresh`);
    const texts = await Promise.all(r.evidence.map(async e => { const x = (await call('GET', `/records/${e.type}/${e.id}`)).body; return [x.title, x.name, x.body, x.context, x.outcome, x.subject, x.description].filter(Boolean).join('\n'); }));
    for (const q of [...`${r.explanation} ${r.suggested_action}`.matchAll(/“([^”]+)”/g)].map(m => m[1]))
      assert.ok(texts.some(t => t.includes(q.replace(/…$/, ''))), `quote “${q}” appears verbatim in cited evidence`);
  }
  const b = (await ok(call('GET', '/briefing'))).content;
  assert.ok(!b.overdue.some(t => S.tasks.some(s => s.id === t.id)) && !b.upcoming.some(t => S.tasks.some(s => s.id === t.id)), 'no due dates invented for scenario tasks');
  const tasks = await ok(call('GET', '/tasks?project_id=' + S.project.id));
  assert.ok(tasks.every(t => t.due_date === null && t.priority === 3), 'engine did not mutate user records');
});

test('S10 source records vs interpretations are distinguishable', async () => {
  const recs = await ok(call('GET', '/recommendations'));
  for (const r of recs) {
    assert.equal(r.provenance?.kind, 'interpretation'); assert.equal(r.provenance.generator, 'rule'); assert.equal(r.provenance.rule_id, r.rule_id);
    for (const e of r.evidence) assert.equal(e.kind, 'record');
  }
  const b = (await ok(call('GET', '/briefing'))).content;
  for (const p of b.priorities) { assert.equal(p.provenance?.kind, 'interpretation'); assert.ok(p.provenance.rule_id); }
  const unresolved = await ok(call('GET', '/unresolved'));
  for (const u of unresolved) assert.equal(u.provenance.kind, 'interpretation');
  // Interpretations are never stored as user records: search only returns records, each labelled with its origin.
  const s = await ok(call('GET', '/search?q=unresolved'));
  assert.ok(s.length && s.every(x => ['user', 'imported'].includes(x.origin)));
  assert.ok(!s.some(x => /Unresolved:/.test(x.label)), 'recommendation text is not searchable as if it were a record');
});

test('M1 metamorphic: same reasoning on a different domain (engine is not scenario-specific)', async () => {
  const p = await ok(call('POST', '/projects', { name: 'Ledger', description: 'Finance ops' }));
  const n = await ok(call('POST', '/notes', { title: 'Recon', body: 'Reconciliation logic remains unresolved.', project_id: p.id }));
  const t = await ok(call('POST', '/tasks', { title: 'Build the reconciliation job', project_id: p.id }));
  await ok(call('POST', '/recommendations/run'));
  const rec = (await ok(call('GET', '/recommendations'))).find(r => r.rule_id.startsWith('UNRESOLVED_TOPIC') && r.evidence.some(e => e.id === n.id));
  assert.ok(rec && rec.evidence.some(e => e.id === t.id && e.role === 'open_work'));
  for (const x of [['tasks', t], ['notes', n], ['projects', p]]) await ok(call('DELETE', `/${x[0]}/${x[1].id}`));
  await ok(call('POST', '/recommendations/run'));
});

test('M2 metamorphic: editing the statement to "implemented" clears the finding', async () => {
  // Changing only the context is NOT enough while the title still says "not yet implemented" (first run of this test assumed it was — test defect).
  await ok(call('PATCH', `/decisions/${S.decisions[3].id}`, { context: 'Matching logic implemented in v2 (exact address match).' }));
  let u = await ok(call('GET', '/unresolved?project_id=' + S.project.id));
  assert.ok(u.some(x => x.record.id === S.decisions[3].id && /not yet been implemented/.test(x.text)), 'title still states it');
  assert.ok(!u.some(x => x.record.id === S.decisions[3].id && /exact address/.test(x.text)));
  await ok(call('PATCH', `/decisions/${S.decisions[3].id}`, { title: 'Matching logic implemented' }));
  u = await ok(call('GET', '/unresolved?project_id=' + S.project.id));
  assert.ok(!u.some(x => x.record.id === S.decisions[3].id), 'edit re-runs extraction and clears it');
  await ok(call('POST', '/recommendations/run'));
  const rec = (await ok(call('GET', '/recommendations'))).find(r => r.rule_id === 'UNRESOLVED_TOPIC_v1' && r.evidence.some(e => e.id === S.extra.id));
  assert.ok(rec && !rec.evidence.some(e => e.id === S.decisions[3].id), 'recommendation evidence follows the edit');
  await ok(call('PATCH', `/decisions/${S.decisions[3].id}`, { title: 'Matching logic has not yet been implemented', context: 'Matching logic has not yet been implemented.' }));
});

test('engine contains no scenario-specific strings', () => {
  const src = ['src/intel/rules.js', 'src/intel/radar.js', 'src/intel/briefing.js', 'src/services.js', 'src/server.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n').toLowerCase();
  for (const w of ['marketrax', 'crawl', 'property', 'properties', 'matched-entity', 'price history', 'reconciliation']) assert.ok(!src.includes(w), `engine source mentions "${w}"`);
});
