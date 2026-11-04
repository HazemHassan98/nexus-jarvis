// Loads the project's .env (if present) into process.env before anything reads configuration.
// Variables already set in the environment always win, so a command like
//   DATABASE_URL=postgres://…/nexus_test npm test
// can never be redirected to the dev database by .env. Requires Node ≥ 20.12 (process.loadEnvFile).
const path = require('path');

function loadEnv(file = process.env.NEXUS_ENV_FILE || path.join(__dirname, '..', '.env')) {
  if (typeof process.loadEnvFile !== 'function') return false;
  try { process.loadEnvFile(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

loadEnv();
module.exports = { loadEnv };
