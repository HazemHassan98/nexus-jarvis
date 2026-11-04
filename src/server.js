require('./env');   // must run before any process.env read below
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { z } = require('zod');
const svc = require('./services');
const radar = require('./intel/radar');
const briefing = require('./intel/briefing');
const ai = require('./intel/ai');
const { pool } = require('./db');

const TOKEN = process.env.NEXUS_TOKEN || '';
const HOST = process.env.HOST || '127.0.0.1';

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:" });
    next();
  });

  // ---- Auth: single-user bearer token (cookie or header). Required whenever NEXUS_TOKEN is set. ----
  const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const cookieTok = req => (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('nexus_token='))?.slice(12) || '';
  app.post('/api/login', (req, res) => {
    const t = String(req.body?.token || '');
    if (!TOKEN) return res.json({ ok: true, auth: 'disabled' });
    if (!safeEq(t, TOKEN)) return res.status(401).json({ error: 'Invalid token' });
    res.set('Set-Cookie', `nexus_token=${encodeURIComponent(t)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`);
    res.json({ ok: true });
  });
  app.use('/api', (req, res, next) => {
    if (!TOKEN) return next();
    const h = (req.headers.authorization || '').replace(/^Bearer /, '');
    const c = decodeURIComponent(cookieTok(req));
    if ((h && safeEq(h, TOKEN)) || (c && safeEq(c, TOKEN))) return next();
    res.status(401).json({ error: 'Unauthorized' });
  });

  const h = fn => async (req, res) => {
    try { res.json(await fn(req, res)); }
    catch (e) {
      if (e instanceof z.ZodError) return res.status(400).json({ error: 'Validation failed', issues: e.issues.map(i => ({ path: i.path.join('.'), message: i.message })) });
      if (e.status) return res.status(e.status).json({ error: e.message });
      if (e.code === '23505') return res.status(409).json({ error: 'Already exists', detail: e.detail });
      if (e.code === '23503') return res.status(400).json({ error: 'Referenced record does not exist' });
      if (e.code === '23514' || e.code === '22P02' || e.code === '22007' || e.code === '22008') return res.status(400).json({ error: 'Invalid value', detail: e.message });
      console.error('[api]', req.method, req.path, e);
      res.status(500).json({ error: 'Internal error' });
    }
  };

  // ---- Validation schemas ----
  const uuid = z.string().uuid();
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable();
  const pri = z.coerce.number().int().min(1).max(4);
  const S = {
    project: z.object({ name: z.string().trim().min(1).max(200), description: z.string().max(20000).optional(), status: z.enum(['active', 'paused', 'done', 'archived']).optional(), priority: pri.optional(), due_date: date.optional() }),
    task: z.object({ title: z.string().trim().min(1).max(500), description: z.string().max(20000).optional(), status: z.enum(['todo', 'in_progress', 'blocked', 'done', 'dropped']).optional(), priority: pri.optional(), due_date: date.optional(), project_id: uuid.nullable().optional() }),
    note: z.object({ title: z.string().trim().min(1).max(500), body: z.string().max(100000).optional(), kind: z.enum(['note', 'idea', 'solution', 'reference']).optional(), project_id: uuid.nullable().optional() }),
    decision: z.object({ title: z.string().trim().min(1).max(500), context: z.string().max(20000).optional(), options: z.string().max(20000).optional(), outcome: z.string().max(20000).optional(), reasoning: z.string().max(20000).optional(), status: z.enum(['open', 'decided', 'revisit']).optional(), review_by: date.optional(), project_id: uuid.nullable().optional() }),
  };
  const types = Object.keys(S);
  const plural = { project: 'projects', task: 'tasks', note: 'notes', decision: 'decisions' };
  for (const t of types) {
    const base = `/api/${plural[t]}`;
    app.get(base, h(req => svc.list(t, { status: req.query.status, project_id: req.query.project_id && uuid.parse(req.query.project_id) })));
    app.post(base, h(async req => {
      const d = S[t].parse(req.body);
      if (t === 'decision' && d.status === 'decided' && !d.outcome?.trim()) throw Object.assign(new Error('A decided decision needs an outcome'), { status: 400 });
      return svc.create(t, d);
    }));
    app.get(`${base}/:id`, h(req => svc.get(t, uuid.parse(req.params.id))));
    app.patch(`${base}/:id`, h(req => svc.update(t, uuid.parse(req.params.id), S[t].partial().parse(req.body))));
    app.delete(`${base}/:id`, h(req => svc.remove(t, uuid.parse(req.params.id))));
  }

  app.get('/api/inbox', h(req => svc.list('inbox_item', { status: req.query.status || 'new' })));
  app.post('/api/inbox', h(req => svc.capture(z.object({ content: z.string().trim().min(1).max(20000) }).parse(req.body).content)));
  app.delete('/api/inbox/:id', h(req => svc.remove('inbox_item', uuid.parse(req.params.id))));
  app.post('/api/inbox/:id/convert', h(req => {
    const b = z.object({ target: z.enum(['task', 'note', 'decision', 'project']), title: z.string().trim().min(1).max(500).optional(), project_id: uuid.nullable().optional(), due_date: date.optional(), priority: pri.optional(), kind: z.enum(['note', 'idea', 'solution', 'reference']).optional() }).parse(req.body);
    return svc.convertInbox(uuid.parse(req.params.id), b.target, b);
  }));

  const refType = z.enum(['project', 'task', 'note', 'decision', 'inbox_item', 'source_record']);
  app.post('/api/links', h(req => svc.link(z.object({ from_type: refType, from_id: uuid, to_type: refType, to_id: uuid, kind: z.enum(['relates_to', 'derived_from', 'blocks', 'mentions', 'evidence_for']).optional() }).parse(req.body))));
  app.delete('/api/links/:id', h(req => svc.unlink(uuid.parse(req.params.id))));
  app.get('/api/related/:type/:id', h(req => svc.related(refType.parse(req.params.type), uuid.parse(req.params.id))));
  app.get('/api/records/:type/:id', h(req => svc.get(refType.parse(req.params.type), uuid.parse(req.params.id))));

  app.get('/api/search', h(req => svc.searchAll(z.string().max(500).parse(req.query.q || ''), { types: req.query.types ? z.array(refType).parse(String(req.query.types).split(',')) : undefined })));
  app.get('/api/unresolved', h(req => svc.listUnresolved({ project_id: req.query.project_id ? uuid.parse(req.query.project_id) : null })));

  app.get('/api/extractions', h(req => svc.listExtractions({ status: z.enum(['proposed', 'accepted', 'rejected']).parse(req.query.status || 'proposed') })));
  app.post('/api/extractions/:id/accept', h(req => svc.decideExtraction(uuid.parse(req.params.id), true, z.object({ title: z.string().trim().min(1).max(500).optional(), project_id: uuid.nullable().optional(), due_date: date.optional(), priority: pri.optional() }).parse(req.body || {}))));
  app.post('/api/extractions/:id/reject', h(req => svc.decideExtraction(uuid.parse(req.params.id), false, z.object({ reason: z.string().max(500).optional() }).parse(req.body || {}))));

  app.get('/api/recommendations', h(req => radar.listRecs(req.query.status && z.enum(['open', 'accepted', 'dismissed', 'snoozed', 'resolved']).parse(req.query.status))));
  app.post('/api/recommendations/run', h(() => radar.runRadar()));
  app.get('/api/recommendations/stats', h(() => radar.ruleStats()));
  app.post('/api/recommendations/:id/feedback', h(req => {
    const b = z.object({ status: z.enum(['accepted', 'dismissed', 'snoozed', 'open']), reason: z.string().max(500).optional(), snoozed_until: date.optional() }).parse(req.body);
    if (b.status === 'snoozed' && !b.snoozed_until) throw Object.assign(new Error('snoozed_until is required to snooze'), { status: 400 });
    return radar.feedback(uuid.parse(req.params.id), b);
  }));

  app.get('/api/briefing', h(() => briefing.latestBriefing()));
  app.post('/api/briefing', h(() => briefing.generateBriefing()));

  app.get('/api/activity', h(req => svc.activity(Number(req.query.limit) || 50)));
  app.get('/api/graph', h(async () => {
    const q = s => pool.query(s).then(r => r.rows);
    const [projects, tasks, notes, decisions, edges] = await Promise.all([
      q(`SELECT id, name label, status FROM project WHERE status <> 'archived'`),
      q(`SELECT id, title label, status, project_id FROM task WHERE status <> 'dropped' ORDER BY updated_at DESC LIMIT 200`),
      q(`SELECT id, title label, kind status, project_id FROM note ORDER BY updated_at DESC LIMIT 200`),
      q(`SELECT id, title label, status, project_id FROM decision ORDER BY updated_at DESC LIMIT 100`),
      q(`SELECT id, from_type, from_id, to_type, to_id, kind FROM relationship WHERE from_type IN ('project','task','note','decision') AND to_type IN ('project','task','note','decision')`),
    ]);
    const nodes = [...projects.map(n => ({ ...n, type: 'project' })), ...tasks.map(n => ({ ...n, type: 'task' })), ...notes.map(n => ({ ...n, type: n.status === 'idea' ? 'idea' : 'note' })), ...decisions.map(n => ({ ...n, type: 'decision' }))];
    const ids = new Set(nodes.map(n => n.id));
    const links = edges.filter(e => ids.has(e.from_id) && ids.has(e.to_id)).map(e => ({ source: e.from_id, target: e.to_id, kind: e.kind }));
    for (const n of nodes) if (n.project_id && ids.has(n.project_id) && !links.some(l => (l.source === n.id && l.target === n.project_id))) links.push({ source: n.id, target: n.project_id, kind: 'belongs_to' });
    return { nodes, links };
  }));
  app.get('/api/dashboard', h(async () => {
    const q = (s, v) => pool.query(s, v).then(r => r.rows);
    const today = new Date().toISOString().slice(0, 10);
    const [overdue, upcoming, projects, ideas, decisions, recs, week, counts] = await Promise.all([
      q(`SELECT id, title, due_date, priority, project_id FROM task WHERE status NOT IN ('done','dropped') AND due_date < $1 ORDER BY due_date LIMIT 10`, [today]),
      q(`SELECT id, title, due_date, priority, project_id FROM task WHERE status NOT IN ('done','dropped') AND due_date >= $1 ORDER BY due_date, priority LIMIT 10`, [today]),
      q(`SELECT p.id, p.name, p.priority, p.last_activity_at, count(t.id) FILTER (WHERE t.status NOT IN ('done','dropped'))::int open_tasks, count(t.id) FILTER (WHERE t.status='done')::int done_tasks
         FROM project p LEFT JOIN task t ON t.project_id=p.id WHERE p.status='active' GROUP BY p.id ORDER BY p.priority, p.last_activity_at DESC LIMIT 8`),
      q(`SELECT id, content, captured_at FROM inbox_item WHERE status='new' ORDER BY captured_at DESC LIMIT 6`),
      q(`SELECT id, title, created_at, review_by FROM decision WHERE status IN ('open','revisit') ORDER BY review_by NULLS LAST, created_at LIMIT 6`),
      q(`SELECT id, title, priority, rule_id FROM recommendation WHERE status='open' ORDER BY priority, created_at DESC LIMIT 5`),
      q(`SELECT (SELECT count(*) FROM task WHERE completed_at > now() - interval '7 days')::int done7,
                (SELECT count(*) FROM task WHERE created_at > now() - interval '7 days')::int created7,
                (SELECT count(*) FROM note WHERE created_at > now() - interval '7 days')::int notes7,
                (SELECT count(*) FROM decision WHERE decided_at > now() - interval '7 days')::int decided7,
                (SELECT coalesce(json_agg(d ORDER BY d.day), '[]') FROM (SELECT gs::date AS day, (SELECT count(*) FROM task WHERE completed_at::date = gs::date)::int n
                   FROM generate_series(current_date - 6, current_date, '1 day') gs) d) AS daily`),
      q(`SELECT (SELECT count(*) FROM extraction WHERE status='proposed' AND type IN ('request_to_me','commitment_by_me','deadline','open_issue','application_sent','rejection','interview'))::int proposals,
                (SELECT count(*) FROM source_record)::int sources,
                (SELECT count(*) FROM recommendation WHERE status='open')::int open_recs,
                (SELECT count(*) FROM inbox_item WHERE status='new')::int inbox_new`),
    ]);
    return { overdue, upcoming, projects, ideas, decisions, recs, week: week[0], counts: counts[0], briefing: await briefing.latestBriefing(), ai: { provider: ai.provider().name, enabled: ai.provider().enabled } };
  }));
  app.get('/api/health', h(async () => { await pool.query('SELECT 1'); return { ok: true }; }));
  require('./assistant').mount(app, h);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));
  return app;
}

if (require.main === module) {
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
  if (!isLocal && TOKEN.length < 24) {
    console.error(`Refusing to listen on ${HOST} without NEXUS_TOKEN (>=24 chars). NEXUS is a private dashboard.`);
    process.exit(1);
  }
  const port = Number(process.env.PORT || 3000);
  const server = createServer();
  server.listen(port, HOST, () => {
    console.log(`NEXUS on http://${HOST}:${port}  ·  JARVIS on http://${HOST}:${port}/jarvis.html  ·  auth=${TOKEN ? 'token' : 'off (localhost only)'}`);
    const a = require('./assistant'); a.startScheduler(); a.checkLlm().then(s => console.log(`[jarvis] model: ${s.ok ? `${s.kind} ${s.model} ok` : `not ready — ${s.error}`}`));
  });
}
/** HTTP server = Express app + assistant WebSocket (/ws/assistant). */
function createServer() {
  const server = require('http').createServer(createApp());
  require('./assistant').attachWs(server);
  return server;
}
module.exports = { createApp, createServer };
