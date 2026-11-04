require('./env');
const { Pool, types } = require('pg');
const { localTimeZone } = require('./dates');
// DATE columns come back as plain 'YYYY-MM-DD' strings. The driver's default turns them into "midnight local time"
// Date objects, which serialise to the PREVIOUS day anywhere east of UTC (e.g. a task due 5 Feb shows as 4 Feb in Cairo).
types.setTypeParser(1082, v => v);
const url = process.env.DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus';
const pool = new Pool({ connectionString: url, max: 10 });
pool.on('error', (e) => console.error('[db] idle client error', e.message));
// Every session runs in this machine's timezone, so SQL's current_date agrees with "today" in the app.
// (Queries issued here run before any other query on the new connection.)
const TZ = localTimeZone();
pool.on('connect', c => { c.query('SELECT set_config($1, $2, false)', ['TimeZone', TZ]).catch(e => console.error(`[db] could not set timezone ${TZ}: ${e.message}`)); });

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Append to the audit log. Always call inside the same tx as the change it describes. */
async function logEvent(c, entity_type, entity_id, action, payload = {}, actor = 'user') {
  await c.query(
    'INSERT INTO activity_event (entity_type, entity_id, action, payload, actor) VALUES ($1,$2,$3,$4,$5)',
    [entity_type, entity_id, action, payload, actor]
  );
  if (entity_type === 'project' && entity_id) {
    await c.query('UPDATE project SET last_activity_at = now() WHERE id = $1', [entity_id]);
  }
}

async function touchProject(c, project_id) {
  if (project_id) await c.query('UPDATE project SET last_activity_at = now() WHERE id = $1', [project_id]);
}

module.exports = { pool, tx, logEvent, touchProject, url };
