// Assistant configuration (persisted in assistant_setting) + endpoint safety + local runtime discovery.
const fs = require('fs');
const dns = require('dns').promises;
const net = require('net');
const { pool } = require('../db');
const { createProvider, ProviderError } = require('./providers');

const IN_DOCKER = process.env.NEXUS_IN_DOCKER === '1' || fs.existsSync('/.dockerenv');

const DEFAULTS = {
  provider: { kind: process.env.NEXUS_LLM_PROVIDER || 'ollama', baseUrl: process.env.NEXUS_LLM_BASE_URL || '', model: process.env.NEXUS_LLM_MODEL || '', apiKey: '' },
  tool_mode: process.env.NEXUS_TOOL_MODE || 'auto',            // auto | native | prompt | off
  persona: { name: 'JARVIS', style: 'default', custom: '' },
  voice: {
    stt: { kind: process.env.NEXUS_STT || 'none', baseUrl: process.env.NEXUS_VOICE_URL || 'http://127.0.0.1:8765' },     // none | sidecar
    tts: { kind: process.env.NEXUS_TTS || 'browser', baseUrl: process.env.NEXUS_VOICE_URL || 'http://127.0.0.1:8765', voice: '' }, // none | browser | sidecar
    wake: { enabled: false, phrase: 'hey jarvis' },
  },
  desktop_tools: false,
};

const DEFAULT_URLS = {
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234/v1',
  llamacpp: 'http://127.0.0.1:8080/v1',
  openai: 'http://127.0.0.1:8000/v1',
};
/** Inside Docker, "localhost" is the container. The Windows host is host.docker.internal (Docker Desktop). */
const hostUrl = u => (IN_DOCKER ? u.replace('127.0.0.1', 'host.docker.internal') : u);

async function getConfig() {
  const rows = (await pool.query('SELECT key, value FROM assistant_setting')).rows;
  const saved = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const cfg = JSON.parse(JSON.stringify(DEFAULTS));
  for (const k of Object.keys(saved)) cfg[k] = typeof cfg[k] === 'object' && !Array.isArray(cfg[k]) ? deepMerge(cfg[k], saved[k]) : saved[k];
  if (!cfg.provider.baseUrl) cfg.provider.baseUrl = hostUrl(DEFAULT_URLS[cfg.provider.kind] || '');
  return cfg;
}
function deepMerge(a, b) { const o = { ...a }; for (const [k, v] of Object.entries(b || {})) o[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? deepMerge(a[k], v) : v; return o; }

async function setConfig(patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULTS)) throw Object.assign(new Error(`Unknown setting "${k}"`), { status: 400 });
    await pool.query(`INSERT INTO assistant_setting (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, JSON.stringify(v)]);
  }
  return getConfig();
}

/**
 * Model endpoints must be local: loopback, private LAN, link-local, or the Docker host alias.
 * Anything else would send your NEXUS records to a third party, so it requires NEXUS_ALLOW_REMOTE_LLM=1.
 */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
  }
  const v = ip.toLowerCase();
  return v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:127.') || v.startsWith('::ffff:10.') || v.startsWith('::ffff:192.168.');
}
async function assertLocalEndpoint(url) {
  if (!url || url.startsWith('mock://')) return;
  let u; try { u = new URL(url); } catch { throw Object.assign(new Error(`Invalid URL: ${url}`), { status: 400 }); }
  if (!['http:', 'https:'].includes(u.protocol)) throw Object.assign(new Error('Endpoint must be http(s)'), { status: 400 });
  if (process.env.NEXUS_ALLOW_REMOTE_LLM === '1') return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (['localhost', 'host.docker.internal', 'gateway.docker.internal'].includes(host)) return;
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map(x => x.address);
  if (!ips.length || !ips.every(isPrivateIp))
    throw Object.assign(new Error(`Refusing non-local model endpoint "${host}". NEXUS sends your records to the model; set NEXUS_ALLOW_REMOTE_LLM=1 only if you trust that host.`), { status: 400 });
}

/** Probe the well-known local ports for each runtime. Returns what actually answered. */
async function discover({ extra = [] } = {}) {
  const cands = [
    ...Object.entries(DEFAULT_URLS).map(([kind, url]) => ({ kind, baseUrl: url })),
    ...(IN_DOCKER ? Object.entries(DEFAULT_URLS).map(([kind, url]) => ({ kind, baseUrl: url.replace('127.0.0.1', 'host.docker.internal') })) : []),
    { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8081/v1' },
    { kind: 'openai', baseUrl: 'http://127.0.0.1:5000/v1' },   // text-generation-webui
    { kind: 'openai', baseUrl: 'http://127.0.0.1:1337/v1' },   // Jan
    ...extra,
  ];
  const out = [];
  await Promise.all(cands.map(async c => {
    const p = createProvider(c);
    const r = { kind: c.kind, baseUrl: p.baseUrl, reachable: false };
    try {
      const h = await p.health(); r.reachable = true; r.latency_ms = h.latency_ms; if (h.version) r.version = h.version;
      r.models = await p.listModels();
      if (c.kind === 'ollama') {
        for (const m of r.models.slice(0, 20)) m.capabilities = await p.capabilities(m.id);
        r.loaded = (await p.running()).map(m => ({ id: m.name, size_vram: m.size_vram }));
      }
    } catch (e) { r.error = e.message; }
    out.push(r);
  }));
  // A server can answer on both the native and OpenAI-compatible path (Ollama serves /v1 too); keep the native one first.
  return out.sort((a, b) => Number(b.reachable) - Number(a.reachable) || a.kind.localeCompare(b.kind));
}

let override = null; // tests inject a provider instance here
function setProviderOverride(p) { override = p; }
async function activeProvider() {
  const cfg = await getConfig();
  if (override) return { provider: override, cfg, model: cfg.provider.model || (await override.listModels())[0]?.id };
  if (!cfg.provider.model && cfg.provider.kind !== 'mock') throw new ProviderError('No model selected. Open JARVIS → Settings and pick one of your installed models.', { code: 'NO_MODEL' });
  await assertLocalEndpoint(cfg.provider.baseUrl);
  return { provider: createProvider(cfg.provider), cfg, model: cfg.provider.model || 'mock-jarvis' };
}

module.exports = { getConfig, setConfig, discover, assertLocalEndpoint, isPrivateIp, activeProvider, setProviderOverride, DEFAULTS, DEFAULT_URLS, IN_DOCKER };
