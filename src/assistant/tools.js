// Tool registry. The model can only *request* tools; this module decides.
//  - Unknown tool names and invalid arguments are refused and logged.
//  - access 'read'     → runs immediately.
//  - access 'write'    → never runs on the model's say-so: it is parked as awaiting_confirmation until the USER confirms
//                        through the UI (a separate WebSocket/HTTP message the model cannot produce).
//  - access 'external' → like write, and additionally disabled unless desktop_tools is enabled in settings.
// There is no shell, file-system, clipboard, power or browser-automation tool, by design.
const os = require('os');
const { z } = require('zod');
const { pool, tx, logEvent } = require('../db');
const svc = require('../services');
const radar = require('../intel/radar');
const briefing = require('../intel/briefing');

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const MAX_RESULT_CHARS = 3500;   // ≈1k tokens: tool results must leave room in an 8k context window

async function resolveProject(ref) {
  if (!ref) return null;
  const r = uuid.safeParse(ref).success
    ? await pool.query('SELECT id, name FROM project WHERE id=$1', [ref])
    : await pool.query(`SELECT id, name FROM project WHERE status <> 'archived' AND (lower(name) = lower($1) OR name ILIKE $1 || '%') ORDER BY lower(name) = lower($1) DESC, length(name) LIMIT 1`, [ref]);
  if (!r.rows[0]) throw Object.assign(new Error(`No project matches "${ref}"`), { code: 'NOT_FOUND' });
  return r.rows[0];
}
const rec = (type, id, label) => ({ type, id, label });

const TOOLS = {
  search_knowledge: {
    access: 'read', timeoutMs: 5000,
    description: 'Full-text search across the user\'s NEXUS records (projects, tasks, notes, decisions, inbox, imported mail/calendar). Use for any question about what the user has written, decided or planned.',
    schema: z.object({ query: z.string().min(1).max(300), types: z.array(z.enum(['project', 'task', 'note', 'decision', 'inbox_item', 'source_record'])).optional(), limit: z.number().int().min(1).max(20).optional() }),
    async run({ query, types, limit = 8 }) {
      const r = (await svc.searchAll(query, { types })).slice(0, limit);
      return { results: r.map(x => ({ type: x.type, id: x.id, title: x.label, snippet: x.snippet, origin: x.origin })), records: r.map(x => rec(x.type, x.id, x.label)) };
    },
  },
  get_project: {
    access: 'read', timeoutMs: 5000,
    description: 'Get one project by name or id, with its open tasks, notes, decisions and unresolved statements.',
    schema: z.object({ project: z.string().min(1).max(200) }),
    async run({ project }) {
      const p = await resolveProject(project);
      const full = await svc.get('project', p.id);
      const [tasks, notes, decisions, unresolved] = await Promise.all([
        pool.query(`SELECT id, title, status, priority, due_date FROM task WHERE project_id=$1 AND status NOT IN ('done','dropped') ORDER BY priority, due_date NULLS LAST`, [p.id]),
        pool.query(`SELECT id, title, kind, left(body, 300) body FROM note WHERE project_id=$1 ORDER BY updated_at DESC LIMIT 15`, [p.id]),
        pool.query(`SELECT id, title, status, outcome, reasoning FROM decision WHERE project_id=$1 ORDER BY created_at`, [p.id]),
        svc.listUnresolved({ project_id: p.id }),
      ]);
      return {
        project: { id: full.id, name: full.name, description: full.description, status: full.status, priority: full.priority, last_activity_at: full.last_activity_at },
        open_tasks: tasks.rows, notes: notes.rows, decisions: decisions.rows, unresolved: unresolved.map(u => ({ text: u.text, record: u.record })),
        records: [rec('project', p.id, p.name), ...tasks.rows.map(t => rec('task', t.id, t.title)), ...notes.rows.map(n => rec('note', n.id, n.title)), ...decisions.rows.map(d => rec('decision', d.id, d.title))],
      };
    },
  },
  list_tasks: {
    access: 'read', timeoutMs: 5000,
    description: 'List tasks, optionally filtered by project, status, or due on/before a date.',
    schema: z.object({ project: z.string().max(200).optional(), status: z.enum(['open', 'todo', 'in_progress', 'blocked', 'done', 'dropped']).optional(), due_before: date.optional(), limit: z.number().int().min(1).max(50).optional() }),
    async run({ project, status = 'open', due_before, limit = 20 }) {
      const p = project ? await resolveProject(project) : null;
      const where = [], v = [];
      if (status === 'open') where.push(`t.status NOT IN ('done','dropped')`); else { v.push(status); where.push(`t.status = $${v.length}`); }
      if (p) { v.push(p.id); where.push(`t.project_id = $${v.length}`); }
      if (due_before) { v.push(due_before); where.push(`t.due_date <= $${v.length}`); }
      v.push(limit);
      const r = (await pool.query(`SELECT t.id, t.title, t.status, t.priority, t.due_date, p.name project FROM task t LEFT JOIN project p ON p.id = t.project_id WHERE ${where.join(' AND ')} ORDER BY t.due_date NULLS LAST, t.priority LIMIT $${v.length}`, v)).rows;
      return { tasks: r, records: r.map(t => rec('task', t.id, t.title)) };
    },
  },
  search_decisions: {
    access: 'read', timeoutMs: 5000,
    description: 'Find decisions (what was decided and why). Optional query text and status filter (open, decided, revisit).',
    schema: z.object({ query: z.string().max(300).optional(), status: z.enum(['open', 'decided', 'revisit']).optional() }),
    async run({ query, status }) {
      let ids = null;
      if (query) ids = (await svc.searchAll(query, { types: ['decision'] })).map(r => r.id);
      const r = (await pool.query(`SELECT d.id, d.title, d.status, d.outcome, d.reasoning, d.context, d.decided_at, p.name project FROM decision d LEFT JOIN project p ON p.id = d.project_id
        WHERE ($1::uuid[] IS NULL OR d.id = ANY($1)) AND ($2::text IS NULL OR d.status = $2) ORDER BY ${ids ? 'array_position($1, d.id)' : 'd.created_at DESC'} LIMIT 15`, [ids, status || null])).rows;
      return { decisions: r, records: r.map(d => rec('decision', d.id, d.title)) };
    },
  },
  get_recommendations: {
    access: 'read', timeoutMs: 8000,
    description: 'Current Opportunity Radar recommendations (rule-generated, each with evidence and a suggested next action).',
    schema: z.object({ status: z.enum(['open', 'accepted', 'dismissed', 'snoozed', 'resolved']).optional() }),
    async run({ status = 'open' }) {
      const r = (await radar.listRecs(status)).slice(0, 12);
      return { recommendations: r.map(x => ({ title: x.title, priority: x.priority, explanation: x.explanation, suggested_action: x.suggested_action, rule: x.rule_id, evidence: x.evidence.map(e => ({ type: e.type, id: e.id, label: e.label, role: e.role })) })), records: r.flatMap(x => x.evidence.map(e => rec(e.type, e.id, e.label))) };
    },
  },
  get_unresolved: {
    access: 'read', timeoutMs: 5000,
    description: 'Statements in the user\'s notes/decisions saying something is not done, not decided or unresolved.',
    schema: z.object({ project: z.string().max(200).optional() }),
    async run({ project }) {
      const p = project ? await resolveProject(project) : null;
      const u = await svc.listUnresolved({ project_id: p?.id });
      return { unresolved: u.map(x => ({ text: x.text, record: x.record, topics: x.topics })), records: u.map(x => rec(x.record.type, x.record.id, x.record.label)) };
    },
  },
  generate_daily_briefing: {
    access: 'read', timeoutMs: 15000,   // writes only a derived briefing snapshot, never user records
    description: 'Regenerate today\'s briefing from current records: top priorities with reasons, commitments, overdue, upcoming, unresolved, decisions.',
    schema: z.object({}),
    async run() {
      const b = (await briefing.generateBriefing()).content;
      return { priorities: b.priorities.map(p => ({ title: p.label, why: p.why, type: p.type, id: p.id })), note: b.priorities_note, overdue: b.overdue, upcoming: b.upcoming, unresolved: b.unresolved?.map(u => u.text), open_decisions: b.decisions.map(d => d.title), commitments: b.commitments.map(c => ({ type: c.type, text: c.text, source: c.label })),
        records: [...b.priorities.map(p => rec(p.type, p.id, p.label)), ...b.overdue.map(t => rec('task', t.id, t.title)), ...b.decisions.map(d => rec('decision', d.id, d.title))] };
    },
  },
  get_system_status: {
    access: 'read', timeoutMs: 3000,
    description: 'CPU load, memory and uptime of the machine running the NEXUS server.',
    schema: z.object({}),
    async run() { return { ...systemStatus(), records: [] }; },
  },
  // ---- write: always need the user's confirmation
  create_task: {
    access: 'write', timeoutMs: 5000,
    description: 'Create a task. Requires the user to confirm in the UI before it is created.',
    schema: z.object({ title: z.string().trim().min(1).max(500), project: z.string().max(200).optional(), due_date: date.optional(), priority: z.number().int().min(1).max(4).optional(), description: z.string().max(5000).optional() }),
    async run({ title, project, due_date, priority, description }) {
      const p = project ? await resolveProject(project) : null;
      const t = await svc.create('task', { title, project_id: p?.id, due_date, priority, description });
      return { created: { id: t.id, title: t.title, project: p?.name || null, due_date: t.due_date, priority: t.priority }, records: [rec('task', t.id, t.title)] };
    },
  },
  update_task: {
    access: 'write', timeoutMs: 5000,
    description: 'Change a task\'s title, status, priority, due date or project. Requires user confirmation.',
    schema: z.object({ task_id: uuid, title: z.string().trim().min(1).max(500).optional(), status: z.enum(['todo', 'in_progress', 'blocked', 'done', 'dropped']).optional(), priority: z.number().int().min(1).max(4).optional(), due_date: date.nullable().optional(), project: z.string().max(200).optional() }),
    async run({ task_id, project, ...f }) {
      if (project) f.project_id = (await resolveProject(project)).id;
      const t = await svc.update('task', task_id, f);
      return { updated: { id: t.id, title: t.title, status: t.status, priority: t.priority, due_date: t.due_date }, records: [rec('task', t.id, t.title)] };
    },
  },
  complete_task: {
    access: 'write', timeoutMs: 5000,
    description: 'Mark a task done. Requires user confirmation.',
    schema: z.object({ task_id: uuid }),
    async run({ task_id }) { const t = await svc.update('task', task_id, { status: 'done' }); return { completed: { id: t.id, title: t.title }, records: [rec('task', t.id, t.title)] }; },
  },
  create_note: {
    access: 'write', timeoutMs: 5000,
    description: 'Create a note (kind: note, idea, solution, reference). Requires user confirmation.',
    schema: z.object({ title: z.string().trim().min(1).max(500), body: z.string().max(20000).optional(), kind: z.enum(['note', 'idea', 'solution', 'reference']).optional(), project: z.string().max(200).optional() }),
    async run({ title, body, kind, project }) {
      const p = project ? await resolveProject(project) : null;
      const n = await svc.create('note', { title, body, kind, project_id: p?.id });
      return { created: { id: n.id, title: n.title, project: p?.name || null }, records: [rec('note', n.id, n.title)] };
    },
  },
  create_local_reminder: {
    access: 'write', timeoutMs: 5000,
    description: 'Create a reminder in the NEXUS notification center at a given time (ISO 8601). Requires user confirmation.',
    schema: z.object({ title: z.string().trim().min(1).max(300), due_at: z.string().datetime({ offset: true }), body: z.string().max(2000).optional() }),
    async run({ title, due_at, body }) {
      const n = await tx(async c => { const r = (await c.query(`INSERT INTO notification (kind, title, body, due_at) VALUES ('reminder', $1, $2, $3) RETURNING *`, [title, body || '', due_at])).rows[0]; await logEvent(c, 'notification', r.id, 'created', { by: 'assistant' }); return r; });
      return { reminder: { id: n.id, title: n.title, due_at: n.due_at }, records: [] };
    },
  },
  // ---- external: off by default; executed by the user's browser after confirmation, never by the server
  open_url: {
    access: 'external', timeoutMs: 3000,
    description: 'Open an http(s) URL in the user\'s browser. Disabled unless desktop tools are enabled; requires confirmation.',
    schema: z.object({ url: z.string().url().refine(u => /^https?:\/\//i.test(u), 'only http(s) URLs') }),
    async run({ url }) { return { client_action: { type: 'open_url', url }, records: [] }; },
  },
};

// CPU utilisation from per-core time counters between two calls. Works on Windows, where os.loadavg() is always 0.
const cpuTimes = () => os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, total: 0 });
let lastCpu = cpuTimes();
function cpuPercent() {
  const now = cpuTimes(), dt = now.total - lastCpu.total, di = now.idle - lastCpu.idle; lastCpu = now;
  return dt > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - di / dt)))) : null;
}
function systemStatus() {
  const cpus = os.cpus();
  return {
    host: os.hostname(), platform: `${os.platform()} ${os.release()}`, cpu_model: cpus[0]?.model, cpu_cores: cpus.length,
    cpu_pct: cpuPercent(),
    load_1m: os.loadavg()[0], // always 0 on Windows
    memory: { total_gb: +(os.totalmem() / 2 ** 30).toFixed(1), free_gb: +(os.freemem() / 2 ** 30).toFixed(1), used_pct: Math.round((1 - os.freemem() / os.totalmem()) * 100) },
    uptime_h: +(os.uptime() / 3600).toFixed(1),
  };
}

/** JSON-schema tool definitions for native tool calling (OpenAI/Ollama format). */
function toolDefinitions({ desktop = false } = {}) {
  return Object.entries(TOOLS).filter(([, t]) => desktop || t.access !== 'external').map(([name, t]) => {
    const params = z.toJSONSchema(t.schema); delete params.$schema;
    return { type: 'function', function: { name, description: t.description + (t.access === 'read' ? '' : ' (The user must confirm before this runs.)'), parameters: params } };
  });
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`Tool timed out after ${ms} ms`), { code: 'TIMEOUT' })), ms))]);
const clip = obj => { const s = JSON.stringify(obj); return s.length <= MAX_RESULT_CHARS ? s : s.slice(0, MAX_RESULT_CHARS) + '… [truncated]'; };

/**
 * Handle one tool request from the model. Never throws: returns a structured outcome that is both logged and fed back to the model.
 * { id, status, result?, error?, needs_confirmation?, records }
 */
async function requestTool({ name, args, conversation_id, message_id, desktop = false }) {
  const t = TOOLS[name];
  const log = async (status, extra = {}) => (await pool.query(
    `INSERT INTO tool_call (conversation_id, message_id, name, args, access, status, result, error, finished_at, duration_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $6 = 'awaiting_confirmation' THEN NULL ELSE now() END, $9) RETURNING id`,
    [conversation_id || null, message_id || null, String(name).slice(0, 100), JSON.stringify(args ?? {}).length > 20000 ? '{"__too_large":true}' : JSON.stringify(args ?? {}), t?.access || 'unknown', status, extra.result ? JSON.stringify(extra.result) : null, extra.error || null, extra.duration_ms ?? null])).rows[0].id;
  if (!t) { const id = await log('denied', { error: 'unknown tool' }); return { id, status: 'denied', error: `Tool "${name}" does not exist. Available: ${Object.keys(TOOLS).join(', ')}`, records: [] }; }
  if (t.access === 'external' && !desktop) { const id = await log('denied', { error: 'desktop tools disabled' }); return { id, status: 'denied', error: 'Desktop tools are disabled in settings.', records: [] }; }
  const parsed = t.schema.safeParse(args ?? {});
  if (!parsed.success) { const msg = parsed.error.issues.map(i => `${i.path.join('.') || 'args'}: ${i.message}`).join('; '); const id = await log('invalid', { error: msg }); return { id, status: 'invalid', error: `Invalid arguments: ${msg}`, records: [] }; }
  if (t.access !== 'read') { const id = await log('awaiting_confirmation'); return { id, status: 'awaiting_confirmation', needs_confirmation: true, name, args: parsed.data, access: t.access, records: [] }; }
  return runLogged(null, t, name, parsed.data, log);
}

async function runLogged(existingId, t, name, args, log) {
  const t0 = Date.now();
  try {
    const out = await withTimeout(t.run(args), t.timeoutMs);
    const { records = [], ...result } = out;
    const dur = Date.now() - t0;
    const id = existingId ? (await pool.query(`UPDATE tool_call SET status='succeeded', result=$2, finished_at=now(), duration_ms=$3 WHERE id=$1 RETURNING id`, [existingId, JSON.stringify(result), dur])).rows[0].id : await log('succeeded', { result, duration_ms: dur });
    return { id, status: 'succeeded', result, records };
  } catch (e) {
    const status = e.code === 'TIMEOUT' ? 'timeout' : 'failed';
    const err = e.code === 'NOT_FOUND' || e.status === 404 ? e.message : e.status ? e.message : (e.code === 'TIMEOUT' ? e.message : `Tool failed: ${e.message}`);
    const dur = Date.now() - t0;
    const id = existingId ? (await pool.query(`UPDATE tool_call SET status=$2, error=$3, finished_at=now(), duration_ms=$4 WHERE id=$1 RETURNING id`, [existingId, status, err, dur])).rows[0].id : await log(status, { error: err, duration_ms: dur });
    return { id, status, error: err, records: [] };
  }
}

/** The user's answer to a pending confirmation. Only reachable from the UI/API, never from model output. */
async function resolveConfirmation(id, approve, { desktop = false } = {}) {
  const row = (await pool.query(`UPDATE tool_call SET status = CASE WHEN $2 THEN 'running' ELSE 'rejected' END, confirmed_by = 'user', finished_at = CASE WHEN $2 THEN NULL ELSE now() END
    WHERE id = $1 AND status = 'awaiting_confirmation' AND created_at > now() - interval '30 minutes' RETURNING *`, [id, approve])).rows[0];
  if (!row) throw Object.assign(new Error('No pending confirmation with that id (already handled or expired).'), { status: 409 });
  if (!approve) return { id, status: 'rejected', error: 'The user declined.', records: [] };
  const t = TOOLS[row.name];
  if (t.access === 'external' && !desktop) { await pool.query(`UPDATE tool_call SET status='denied', error='desktop tools disabled', finished_at=now() WHERE id=$1`, [id]); return { id, status: 'denied', error: 'Desktop tools are disabled.', records: [] }; }
  const args = t.schema.parse(row.args);   // re-validate what is stored
  return runLogged(id, t, row.name, args);
}

module.exports = { TOOLS, toolDefinitions, requestTool, resolveConfirmation, systemStatus, clip, resolveProject };
