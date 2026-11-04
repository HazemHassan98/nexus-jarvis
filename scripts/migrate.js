// Usage: node scripts/migrate.js [up|down]   — plain SQL migrations, tracked in schema_migrations.
const { pool } = require('../src/db');
const { migrate } = require('../src/migrate');
migrate(pool, process.argv[2] || 'up')
  .catch(e => { console.error(e.message); process.exitCode = 1; })
  .finally(() => pool.end());
