// Integration tests: real HTTP server + real Postgres (nexus_test).
const test = require('node:test');
const assert = require('node:assert/strict');
const { reset, start, pool } = require('./helpers');

let app;
test.before(async () => { await reset(); app = await start(); });
test.after(async () => { await app.close(); await pool.end(); });

test('definition of done: project → capture → task → note → link → decision → search → briefing → recommendation', async () => {
  const { call } = app;
  const p = await call('POST', '/projects', { name: 'Risk register config migration', description: 'Move config.json settings to a BigQuery table' });
  assert.equal(p.status, 200); const project = p.body;

  const cap = await call('POST', '/inbox', { content: 'Idea: generate the BigQuery settings table DDL straight from config.json keys' });
  assert.equal(cap.status, 200);
  const conv = await call('POST', `/inbox/${cap.body.id}/convert`, { target: 'task', project_id: project.id, due_date: '2020-01-01', priority: 1 });
  assert.equal(conv.status, 200); const task = conv.body.record;
  assert.equal(task.origin_inbox_id, cap.body.id, 'task keeps its source inbox item');
  const again = await call('POST', `/inbox/${cap.body.id}/convert`, { target: 'task' });
  assert.equal(again.status, 409, 'an inbox item cannot be converted twice');

  const n = await call('POST', '/notes', { title: 'config.json audit findings', body: 'Redundant keys: legacy_sso, old_theme. I need to confirm with the client which flags are still read.', kind: 'solution' });
  assert.equal(n.status, 200);
  const link = await call('POST', '/links', { from_type: 'note', from_id: n.body.id, to_type: 'project', to_id: project.id });
  assert.equal(link.status, 200);
  const noteAfter = await call('GET', `/notes/${n.body.id}`);
  assert.equal(noteAfter.body.project_id, project.id, 'linking a note to a project sets its project');

  const d = await call('POST', '/decisions', { title: 'Read config from BigQuery at runtime or cache at startup?', context: 'Admins edit via SQL console', project_id: project.id });
  assert.equal(d.status, 200);
  const badDecided = await call('POST', '/decisions', { title: 'x', status: 'decided' });
  assert.equal(badDecided.status, 400, 'decided requires an outcome');

  const s = await call('GET', '/search?q=bigquery');
  assert.equal(s.status, 200);
  const types = new Set(s.body.map(r => r.type));
  for (const t of ['project', 'task', 'decision']) assert.ok(types.has(t), `search finds ${t}`);
  const fuzzy = await call('GET', '/search?q=' + encodeURIComponent('cnfig.json audit'));
  assert.ok(fuzzy.body.some(r => r.id === n.body.id), 'trigram fallback finds typo');

  const rel = await call('GET', `/related/project/${project.id}`);
  const relIds = new Set(rel.body.linked.map(l => l.id));
  for (const id of [task.id, n.body.id, d.body.id]) assert.ok(relIds.has(id), 'project neighborhood includes its records');

  const b = await call('POST', '/briefing');
  assert.equal(b.status, 200);
  assert.equal(b.body.content.priorities[0].id, task.id, 'overdue P1 task is the top priority');
  assert.match(b.body.content.priorities[0].why, /overdue/);
  assert.ok(b.body.content.commitments.some(c => /confirm with the client/.test(c.text)), 'note commitment surfaces');

  const recs = await call('GET', '/recommendations');
  const overdue = recs.body.find(r => r.rule_id === 'OVERDUE_TASKS_v1');
  assert.ok(overdue, 'overdue recommendation exists');
  assert.deepEqual(overdue.evidence.map(e => e.id), [task.id], 'recommendation cites the actual task');
  assert.ok(overdue.explanation && overdue.suggested_action && overdue.priority);

  const fb = await call('POST', `/recommendations/${overdue.id}/feedback`, { status: 'dismissed', reason: 'test' });
  assert.equal(fb.body.status, 'dismissed');
  await call('POST', '/recommendations/run');
  const after = (await call('GET', '/recommendations?status=dismissed')).body;
  assert.ok(after.some(r => r.id === overdue.id), 'dismissed recommendations stay dismissed across radar runs');

  const done = await call('PATCH', `/tasks/${task.id}`, { status: 'done' });
  assert.ok(done.body.completed_at);
  await call('POST', '/recommendations/run');
  const resolved = (await call('GET', '/recommendations?status=resolved')).body;
  assert.ok(!resolved.some(r => r.id === overdue.id), 'dismissed is not silently flipped to resolved');
});

test('briefing refuses to generate from empty data', async () => {
  await reset();
  const r = await app.call('POST', '/briefing');
  assert.equal(r.status, 422);
  assert.match(r.body.error, /Nothing to brief/);
});

test('validation: rejects bad input with 400 and does not write', async () => {
  const { call } = app;
  assert.equal((await call('POST', '/projects', { name: '' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', priority: 9 })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', due_date: 'tomorrow' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', project_id: '00000000-0000-4000-8000-000000000000' })).status, 400);
  assert.equal((await call('GET', '/tasks/not-a-uuid')).status, 400);
  assert.equal((await call('GET', '/tasks/00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await call('POST', '/inbox', { content: '   ' })).status, 400);
  const { rows } = await pool.query('SELECT count(*)::int n FROM task');
  assert.equal(rows[0].n, 0);
});

test('transactions: a failing conversion leaves the inbox item untouched', async () => {
  const { call } = app;
  const cap = await call('POST', '/inbox', { content: 'something' });
  const bad = await call('POST', `/inbox/${cap.body.id}/convert`, { target: 'task', project_id: '00000000-0000-4000-8000-000000000000' });
  assert.equal(bad.status, 400);
  const item = await call('GET', `/records/inbox_item/${cap.body.id}`);
  assert.equal(item.body.status, 'new', 'rolled back');
});

test('activity log is append-only and records every mutation', async () => {
  const { call } = app;
  const t = await call('POST', '/tasks', { title: 'audit me' });
  await call('PATCH', `/tasks/${t.body.id}`, { due_date: '2030-01-01' });
  await call('PATCH', `/tasks/${t.body.id}`, { due_date: '2030-02-01' });
  const ev = (await pool.query(`SELECT action, payload FROM activity_event WHERE entity_id=$1 ORDER BY id`, [t.body.id])).rows;
  assert.deepEqual(ev.map(e => e.action), ['created', 'updated', 'updated']);
  assert.equal(ev[2].payload.diff.due_date.to.slice(0, 10), '2030-02-01');
  await assert.rejects(pool.query('DELETE FROM activity_event'), /append-only/);
  await call('POST', '/recommendations/run');
  const recs = (await call('GET', '/recommendations')).body;
  assert.ok(recs.some(r => r.rule_id === 'REPEATED_DEFERRAL_v1' && r.evidence[0].id === t.body.id), 'deferral detected from the log');
});

test('import: extractions keep source + span, accept creates task linked to the source', async () => {
  await reset();
  const { importRecords } = require('../src/services');
  const r = await importRecords([{ id: 'gmail:t1', source: 'gmail', sender: 'boss@corp.com', subject: 'idea', body: 'We need to move settings to BigQuery.', date: '2026-09-21T10:00:00Z' }]);
  assert.deepEqual(r, { inserted: 1, skipped: 0, extractions: 1 });
  assert.equal((await importRecords([{ id: 'gmail:t1', source: 'gmail', subject: 'idea' }])).skipped, 1, 'idempotent');
  const ex = (await app.call('GET', '/extractions')).body;
  assert.equal(ex.length, 1); assert.equal(ex[0].type, 'request_to_me');
  const src = (await app.call('GET', `/records/source_record/${ex[0].source_id}`)).body;
  assert.equal(`${src.subject}\n${src.body}`.slice(ex[0].span_start, ex[0].span_end), ex[0].text);
  const acc = await app.call('POST', `/extractions/${ex[0].id}/accept`, {});
  assert.equal(acc.body.task.origin_source_id, ex[0].source_id);
  const rel = (await app.call('GET', `/related/task/${acc.body.task.id}`)).body.linked;
  assert.ok(rel.some(l => l.type === 'source_record' && l.kind === 'derived_from'));
  assert.equal((await app.call('POST', `/extractions/${ex[0].id}/accept`, {})).status, 409);
});

test('auth: when NEXUS_TOKEN is set, API requires it', async () => {
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, ['-e', `
    process.env.NEXUS_TOKEN='x'.repeat(32);
    const { createApp } = require('./src/server');
    const s = createApp().listen(0, async () => {
      const b = 'http://127.0.0.1:' + s.address().port + '/api';
      const a = (await fetch(b + '/tasks')).status;
      const c = (await fetch(b + '/tasks', { headers: { authorization: 'Bearer ' + 'x'.repeat(32) } })).status;
      const d = (await fetch(b + '/tasks', { headers: { authorization: 'Bearer wrong' } })).status;
      const l = await fetch(b + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'x'.repeat(32) }) });
      const ck = l.headers.get('set-cookie').split(';')[0];
      const e = (await fetch(b + '/tasks', { headers: { cookie: ck } })).status;
      console.log(JSON.stringify([a, c, d, e, /HttpOnly/.test(l.headers.get('set-cookie'))])); s.close(); process.exit(0);
    });`], { env: process.env, cwd: require('path').join(__dirname, '..') }).toString().trim();
  assert.deepEqual(JSON.parse(out), [401, 200, 401, 200, true]);
});

test('server refuses to bind publicly without a token', () => {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['src/server.js'], { env: { ...process.env, HOST: '0.0.0.0', NEXUS_TOKEN: '' }, cwd: require('path').join(__dirname, '..'), timeout: 5000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /Refusing to listen/);
});
