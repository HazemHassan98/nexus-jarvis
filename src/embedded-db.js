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
  // Save the password BEFORE initdb uses it: if the first start fails later, the next start must still know it.
  const saveMeta = () => fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1), { mode: 0o600 });
  if (!fs.existsSync(metaFile)) saveMeta();
  if (!meta.port || meta.port >= 49152) meta.port = 15432;   // stay below Windows' dynamic/reserved port range
  const urlFor = (port, db = 'nexus') => `postgres://nexus:${encodeURIComponent(meta.password)}@127.0.0.1:${port}/${db}`;

  // Already running (another NEXUS window, or a previous run that was not stopped)? Reuse it.
  if (fs.existsSync(path.join(dir, 'PG_VERSION')) && await canConnect(urlFor(meta.port))) {
    log(`[db] built-in database already running on 127.0.0.1:${meta.port} — reusing it`);
    return { url: urlFor(meta.port), stop: async () => {}, dir, port: meta.port, reused: true };
  }
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;   // Docker / root-only Linux
  const firstRun = !fs.existsSync(path.join(dir, 'PG_VERSION'));
  const make = port => new EmbeddedPostgres({
    databaseDir: dir, port, user: 'nexus', password: meta.password, authMethod: 'scram-sha-256', persistent: true,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'], createPostgresUser: isRoot,
    onLog: m => { if (/error|fatal|panic/i.test(m)) log('[db] ' + String(m).trim()); }, onError: m => log('[db] ' + String(m?.message || m).trim()),
  });
  if (firstRun) { log(`[db] creating the built-in database in ${dir} (first run, ~10 s)…`); await make(meta.port).initialise(); }

  // Windows (Hyper-V / WSL / Docker) reserves blocks of ports inside 49152-65535, so a port that looks free can still be
  // refused when PostgreSQL binds it. Try the saved port, then ports below that range, and keep the first that works.
  const override = String(process.env.NEXUS_DB_PORTS || '').split(',').map(Number).filter(Boolean);   // tests / manual override
  const candidates = [...new Set(override.length ? override : [meta.port, 15432, 15433, 15434, 15435, 25432, 25433, 35432, 35433, 45432, 45433])];
  let pg = null, lastErr = null;
  for (const port of candidates) {
    if (!override.length && !(await portFree(port))) continue;
    const attempt = make(port);
    try { await attempt.start(); pg = attempt; meta.port = port; break; }
    catch (e) {
      // embedded-postgres rejects with no error when postgres exits, and its stop() then waits forever for an exit that
      // already happened (Node quits silently). Drop the dead process instead of stopping it.
      lastErr = e instanceof Error ? e : new Error(`PostgreSQL exited while starting on port ${port}`);
      attempt.process = undefined;
      log(`[db] port ${port} could not be used — trying another`);
    }
  }
  if (!pg) throw new Error(`the built-in database could not start on any of the ports ${candidates.join(', ')}${lastErr?.message ? ` (${lastErr.message})` : ''}. Another program or Windows' reserved ports may be blocking them; set NEXUS_DB_PORTS=<free port> in .env to choose one.`);
  saveMeta();

  // Always make sure the application database exists (a first run can be interrupted after initdb).
  { const { Client } = require('pg'); const c = new Client({ connectionString: urlFor(meta.port, 'postgres') });
    await c.connect();
    try { if (!(await c.query(`SELECT 1 FROM pg_database WHERE datname = 'nexus'`)).rowCount) await c.query('CREATE DATABASE nexus'); }
    catch (e) { if (e.code !== '42P04') throw e; } finally { await c.end(); } }
  log(`[db] built-in database ready on 127.0.0.1:${meta.port} (data: ${dir})`);
  let stopped = false;
  return { url: urlFor(meta.port), dir, port: meta.port, reused: false, stop: async () => { if (stopped) return; stopped = true; await pg.stop().catch(() => {}); } };
}

module.exports = { startEmbeddedDb, dataRoot };
