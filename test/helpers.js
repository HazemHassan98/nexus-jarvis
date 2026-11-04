// Tests run against a dedicated database (TEST_DATABASE_URL / nexus_test), wiped before each file.
const { pool } = require('../src/db');
const { createServer } = require('../src/server');
async function reset() {
  // Safety: tests TRUNCATE. Refuse unless the target database is explicitly a test database.
  const db = (await pool.query('SELECT current_database() d')).rows[0].d;
  if (!/_test$/.test(db)) throw new Error(`Refusing to wipe database "${db}": tests only run against a *_test database (set TEST_DATABASE_URL).`);
  await pool.query('TRUNCATE recommendation, extraction, relationship, task, note, decision, inbox_item, project, source_record, daily_briefing, tool_call, message, conversation, notification, assistant_setting CASCADE');
}
async function start() {
  const server = createServer().listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { server, base, call, close: () => new Promise(r => server.close(r)) };
}
module.exports = { reset, start, pool };
