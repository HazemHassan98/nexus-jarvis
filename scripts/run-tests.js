// Cross-platform test runner (works in cmd.exe, PowerShell and sh).
//   npm test                         unit, integration and startup tests
//   npm run test:e2e                 browser tests (needs Playwright + Chromium)
//   npm run test:tz                  the unit suite in Cairo and Los Angeles time (date-boundary bugs hide in UTC)
// Database: TEST_DATABASE_URL if set; else a local PostgreSQL at the default test URL if one answers; else a throwaway
// built-in PostgreSQL (no install needed). The database name must end in _test — tests wipe it.
const fs = require('fs'), path = require('path'), os = require('os');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const e2e = args.includes('--e2e');
const tz = (args.find(a => a.startsWith('--tz=')) || '').slice(5);
const dir = path.join(root, e2e ? 'e2e' : 'test');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.test.js')).sort().map(f => path.join(e2e ? 'e2e' : 'test', f));

async function canConnect(url) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try { await c.connect(); await c.end(); return true; } catch { return false; }
}

(async () => {
  let url = process.env.TEST_DATABASE_URL, embedded = null;
  if (!url) {
    const local = 'postgres://nexus:nexus@localhost:5432/nexus_test';
    if (await canConnect(local)) url = local;
    else {
      process.env.NEXUS_DATA_DIR = process.env.NEXUS_TEST_PG_DIR || path.join(os.tmpdir(), 'nexus-test-pg');
      embedded = await require('../src/embedded-db').startEmbeddedDb({ log: () => {} });
      const { Client } = require('pg');
      const c = new Client({ connectionString: embedded.url.replace(/\/nexus$/, '/postgres') });
      await c.connect();
      try { await c.query('CREATE DATABASE nexus_test'); } catch (e) { if (e.code !== '42P04') throw e; } finally { await c.end(); }
      url = embedded.url.replace(/\/nexus$/, '/nexus_test');
      console.log(`[tests] using a throwaway built-in PostgreSQL (${process.env.NEXUS_DATA_DIR})`);
    }
  }
  if (!/_test$/.test(new URL(url).pathname)) { console.error('Refusing: the test database name must end in _test (tests wipe it).'); process.exit(2); }
  const env = { ...process.env, DATABASE_URL: url, ...(tz ? { TZ: tz } : {}) };
  delete env.NEXUS_DATA_DIR;   // boot.test.js manages its own data dir
  const m = spawnSync(process.execPath, ['scripts/migrate.js', 'up'], { cwd: root, env, encoding: 'utf8' });
  if (m.status !== 0) { console.error(m.stderr || m.stdout); process.exit(m.status || 1); }
  if (tz) console.log(`[tests] TZ=${tz}`);
  const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { cwd: root, env, stdio: 'inherit' });
  if (embedded) await embedded.stop();
  process.exit(r.status ?? 1);
})().catch(e => { console.error(e.message || e); process.exit(1); });
