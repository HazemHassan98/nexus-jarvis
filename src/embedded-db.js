// Built-in PostgreSQL for zero-setup installs (embedded-postgres: real PostgreSQL binaries shipped via npm, MIT).
// Used only when DATABASE_URL is not set. Data lives OUTSIDE the app folder so re-downloading/updating the app keeps it:
//   Windows: %LOCALAPPDATA%\NEXUS\pgdata      other: ~/.nexus/pgdata      (override: NEXUS_DATA_DIR)
// Listens on 127.0.0.1 only, on a private port, with a random password generated on first run.
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), crypto = require('crypto');

function dataRoot() {
  if (process.env.NEXUS_DATA_DIR) return process.env.NEXUS_DATA_DIR;
  return process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'NEXUS') : path.join(os.homedir(), '.nexus');
}
const portFree = port => new Promise(res => { const s = net.createServer().once('error', () => res(false)).once('listening', () => s.close(() => res(true))).listen(port, '127.0.0.1'); });
const canConnect = async (url) => { const { Client } = require('pg'); const c = new Client({ connectionString: url, connectionTimeoutMillis: 2000 }); try { await c.connect(); await c.end(); return true; } catch { return false; } };

/** Starts (initialising on first run) the embedded server and returns { url, stop, dir, port, reused }. */
async function startEmbeddedDb({ log = console.log } = {}) {
  let EmbeddedPostgres;
  try { EmbeddedPostgres = require('embedded-postgres').default || require('embedded-postgres'); }
  catch (e) { throw new Error('The built-in database package is missing — run `npm install` (or set DATABASE_URL to use your own PostgreSQL).'); }
  const root = dataRoot(), dir = path.join(root, 'pgdata'), metaFile = path.join(root, 'db.json');
  fs.mkdirSync(root, { recursive: true });
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { /* first run */ }
  if (!meta.password) meta.password = crypto.randomBytes(18).toString('base64url');
  meta.port ||= 54329;
  const urlFor = (port, db = 'nexus') => `postgres://nexus:${encodeURIComponent(meta.password)}@127.0.0.1:${port}/${db}`;

  // Already running (another NEXUS window, or a previous run that was not stopped)? Reuse it.
  if (fs.existsSync(path.join(dir, 'PG_VERSION')) && await canConnect(urlFor(meta.port))) {
    log(`[db] built-in database already running on 127.0.0.1:${meta.port} — reusing it`);
    return { url: urlFor(meta.port), stop: async () => {}, dir, port: meta.port, reused: true };
  }
  if (!(await portFree(meta.port))) { for (let p = 54330; p < 54400; p++) if (await portFree(p)) { meta.port = p; break; } }
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1), { mode: 0o600 });

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;   // Docker / root-only Linux
  const pg = new EmbeddedPostgres({
    databaseDir: dir, port: meta.port, user: 'nexus', password: meta.password, authMethod: 'scram-sha-256', persistent: true,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'], createPostgresUser: isRoot,
    onLog: m => { if (/error|fatal|panic/i.test(m)) log('[db] ' + String(m).trim()); }, onError: m => log('[db] ' + String(m?.message || m).trim()),
  });
  const firstRun = !fs.existsSync(path.join(dir, 'PG_VERSION'));
  if (firstRun) { log(`[db] creating the built-in database in ${dir} (first run, ~10 s)…`); await pg.initialise(); }
  await pg.start();
  if (firstRun) {
    // The superuser is "nexus"; create the application database owned by it.
    const { Client } = require('pg'); const c = new Client({ connectionString: urlFor(meta.port, 'postgres') });
    await c.connect(); try { await c.query('CREATE DATABASE nexus'); } catch (e) { if (e.code !== '42P04') throw e; } finally { await c.end(); }
  }
  log(`[db] built-in database ready on 127.0.0.1:${meta.port} (data: ${dir})`);
  let stopped = false;
  return { url: urlFor(meta.port), dir, port: meta.port, reused: false, stop: async () => { if (stopped) return; stopped = true; await pg.stop().catch(() => {}); } };
}

module.exports = { startEmbeddedDb, dataRoot };
