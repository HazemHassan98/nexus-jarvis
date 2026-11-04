// Usage: node scripts/migrate.js [up|down]   — plain SQL migrations, tracked in schema_migrations.
const fs = require('fs'), path = require('path');
const { pool } = require('../src/db');
const dir = path.join(__dirname, '..', 'db', 'migrations');
(async () => {
  const mode = process.argv[2] || 'up';
  const c = await pool.connect();
  try {
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Set((await c.query('SELECT version FROM schema_migrations')).rows.map(r => r.version));
    const versions = [...new Set(fs.readdirSync(dir).map(f => f.split('.')[0]))].sort();
    if (mode === 'up') {
      for (const v of versions) if (!applied.has(v)) {
        await c.query('BEGIN');
        await c.query(fs.readFileSync(path.join(dir, `${v}.up.sql`), 'utf8'));
        await c.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v]);
        await c.query('COMMIT');
        console.log('applied', v);
      }
    } else if (mode === 'down') {
      const last = [...applied].sort().pop();
      if (!last) return console.log('nothing to roll back');
      await c.query('BEGIN');
      await c.query(fs.readFileSync(path.join(dir, `${last}.down.sql`), 'utf8'));
      await c.query('DELETE FROM schema_migrations WHERE version = $1', [last]);
      await c.query('COMMIT');
      console.log('rolled back', last);
    }
  } catch (e) { await c.query('ROLLBACK').catch(()=>{}); console.error(e.message); process.exitCode = 1; }
  finally { c.release(); await pool.end(); }
})();
