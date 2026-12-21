// Calendar dates must be the user's LOCAL dates. Every other test runs in whatever timezone the machine has (UTC in CI),
// where these bugs are invisible; these tests force Cairo (UTC+2, east) and Los Angeles (UTC-8, west) in child processes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const inTZ = (tz, code) => {
  const out = execFileSync(process.execPath, ['-e', code], { cwd: root, env: { ...process.env, TZ: tz } }).toString().trim().split('\n');
  return JSON.parse(out[out.length - 1]);
};

test('local calendar dates around midnight, east and west of UTC, across DST', () => {
  const code = `const d = require('./src/dates'); console.log(JSON.stringify({
    late: d.localDate(new Date('2026-11-04T22:30:00Z')), early: d.localDate(new Date('2026-11-05T05:30:00Z')),
    same: d.localDate('2026-02-05'), next: d.addDays('2026-03-28', 1), overDst: d.addDays('2026-03-08', 1),
    until: d.daysUntil('2026-11-06', new Date('2026-11-04T22:30:00Z')) }))`;
  // 22:30 UTC on 4 Nov is already 00:30 on 5 Nov in Cairo — the UTC date would be a day behind.
  assert.deepEqual(inTZ('Africa/Cairo', code), { late: '2026-11-05', early: '2026-11-05', same: '2026-02-05', next: '2026-03-29', overDst: '2026-03-09', until: 1 });
  assert.deepEqual(inTZ('America/Los_Angeles', code), { late: '2026-11-04', early: '2026-11-04', same: '2026-02-05', next: '2026-03-29', overDst: '2026-03-09', until: 2 });
});

test('Cairo, full stack: a due date survives create → read → autosave edit, and "today" agrees everywhere', () => {
  const code = `(async () => {
    const { reset, start, pool } = require('./test/helpers');
    await reset(); const app = await start();
    const t = (await app.call('POST', '/tasks', { title: 'Cairo date check', due_date: '2030-02-01' })).body;
    const read1 = (await app.call('GET', '/tasks/' + t.id)).body.due_date;
    await app.call('PATCH', '/tasks/' + t.id, { priority: 2, due_date: read1 });          // exactly what the UI autosave sends back
    const read2 = (await app.call('GET', '/tasks/' + t.id)).body.due_date;
    const today = require('./src/dates').localDate();
    await app.call('POST', '/tasks', { title: 'Due today', due_date: today });
    const dash = (await app.call('GET', '/dashboard')).body;
    const hud = (await app.call('GET', '/assistant/hud')).body;
    const dbToday = (await pool.query('SELECT current_date::text d')).rows[0].d;
    const briefing = (await app.call('POST', '/briefing')).body.briefing_date;
    console.log(JSON.stringify({ read1, read2, today, dbToday, briefing, upcoming: dash.upcoming.some(x => x.title === 'Due today'), overdue: dash.overdue.some(x => x.title === 'Due today'), hudDueToday: hud.due_today }));
    require('./src/assistant').stopScheduler(); await reset(); await app.close(); await pool.end();
  })().catch(e => { console.error(e); process.exit(1); })`;
  const r = inTZ('Africa/Cairo', code);
  assert.equal(r.read1, '2030-02-01', 'stored date is returned unchanged (was 2030-01-31 before the fix)');
  assert.equal(r.read2, '2030-02-01', 'an autosave round-trip does not shift it');
  assert.equal(r.dbToday, r.today, 'SQL current_date = app "today" (session timezone = machine timezone)');
  assert.equal(r.briefing, r.today, 'briefing is dated with the local day');
  assert.deepEqual([r.upcoming, r.overdue, r.hudDueToday], [true, false, 1], 'a task due today is "today", not overdue');
});
