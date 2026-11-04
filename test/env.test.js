// .env loading: file values fill gaps, explicit environment always wins, a missing file is fine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const run = (envFile, extraEnv = {}) => JSON.parse(execFileSync(process.execPath, ['-e', `
  require('./src/env');
  console.log(JSON.stringify({ db: process.env.DATABASE_URL || null, model: process.env.NEXUS_LLM_MODEL || null }));`],
  { cwd: root, env: { PATH: process.env.PATH, NEXUS_ENV_FILE: envFile, ...extraEnv } }).toString());

test('.env fills unset variables but never overrides the environment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-env-'));
  const f = path.join(dir, '.env');
  fs.writeFileSync(f, 'DATABASE_URL=postgres://from-dotenv/nexus\nNEXUS_LLM_MODEL=qwen2.5:7b\n');
  assert.deepEqual(run(f), { db: 'postgres://from-dotenv/nexus', model: 'qwen2.5:7b' }, 'values come from .env');
  assert.deepEqual(run(f, { DATABASE_URL: 'postgres://shell/nexus_test' }), { db: 'postgres://shell/nexus_test', model: 'qwen2.5:7b' }, 'shell wins (tests can never be pointed at the dev DB by .env)');
  assert.deepEqual(run(path.join(dir, 'missing.env')), { db: null, model: null }, 'missing .env is not an error');
  fs.rmSync(dir, { recursive: true, force: true });
});
