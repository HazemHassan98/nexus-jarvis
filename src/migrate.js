// Plain-SQL migrations (db/migrations/NNN_name.{up,down}.sql), tracked in schema_migrations. Used by
// scripts/migrate.js (CLI) and by src/main.js, which migrates automatically on every start (idempotent).
const fs = require('fs'), path = require('path');
const dir = path.join(__dirname, '..', 'db', 'migrations');

async function migrate(pool, mode = 'up', log = console.log) {
  const c = await pool.connect();
  try {
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Set((await c.query('SELECT version FROM schema_migrations')).rows.map(r => r.version));
    const versions = [...new Set(fs.readdirSync(dir).filter(f => /\.(up|down)\.sql$/.test(f)).map(f => f.split('.')[0]))].sort();
    const done = [];
    if (mode === 'up') {
      for (const v of versions) if (!applied.has(v)) {
        await c.query('BEGIN');
        try {
          await c.query(fs.readFileSync(path.join(dir, `${v}.up.sql`), 'utf8'));
          await c.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v]);
          await c.query('COMMIT');
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw new Error(`Migration ${v} failed: ${e.message}`); }
        done.push(v); log(`applied ${v}`);
      }
    } else if (mode === 'down') {
      const last = [...applied].sort().pop();
      if (!last) { log('nothing to roll back'); return done; }
      await c.query('BEGIN');
      try {
        await c.query(fs.readFileSync(path.join(dir, `${last}.down.sql`), 'utf8'));
        await c.query('DELETE FROM schema_migrations WHERE version = $1', [last]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw new Error(`Rollback of ${last} failed: ${e.message}`); }
      done.push(last); log(`rolled back ${last}`);
    }
    return done;
  } finally { c.release(); }
}

module.exports = { migrate };
