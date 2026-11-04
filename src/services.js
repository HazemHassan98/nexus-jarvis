// Domain operations. Every mutation runs in a transaction and appends an activity_event.
const { pool, tx, logEvent, touchProject } = require('./db');
const chrono = require('chrono-node');
const { runRules, extractFromText, extractUnresolved } = require('./intel/rules');

const TABLES = { project: 'project', task: 'task', note: 'note', decision: 'decision', inbox_item: 'inbox_item', source_record: 'source_record' };
const EDITABLE = {
  project: ['name', 'description', 'status', 'priority', 'due_date'],
  task: ['title', 'description', 'status', 'priority', 'due_date', 'project_id'],
  note: ['title', 'body', 'kind', 'project_id'],
  decision: ['title', 'context', 'options', 'outcome', 'reasoning', 'status', 'review_by', 'project_id'],
};

class NotFound extends Error { constructor(m = 'Not found') { super(m); this.status = 404; } }

async function create(type, data) {
  return tx(async c => {
    const cols = EDITABLE[type].filter(k => data[k] !== undefined);
    const extra = {};
    if (type === 'task' && data.origin_inbox_id) extra.origin_inbox_id = data.origin_inbox_id;
    if (type === 'task' && data.origin_source_id) extra.origin_source_id = data.origin_source_id;
    if (type === 'note' && data.origin_inbox_id) extra.origin_inbox_id = data.origin_inbox_id;
    if (type === 'decision' && data.status === 'decided') extra.decided_at = new Date();
    const all = [...cols, ...Object.keys(extra)];
    const vals = [...cols.map(k => data[k]), ...Object.values(extra)];
    const q = all.length
      ? `INSERT INTO ${TABLES[type]} (${all.join(',')}) VALUES (${all.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`
      : `INSERT INTO ${TABLES[type]} DEFAULT VALUES RETURNING *`;
    const row = (await c.query(q, vals)).rows[0];
    await logEvent(c, type, row.id, 'created', { fields: all });
    await touchProject(c, row.project_id);
    if (RECORD_TEXT[type]) await proposeFromText(c, type, row.id, RECORD_TEXT[type](row));
    return row;
  });
}

async function update(type, id, data) {
  return tx(async c => {
    const before = (await c.query(`SELECT * FROM ${TABLES[type]} WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw new NotFound();
    const cols = EDITABLE[type].filter(k => data[k] !== undefined);
    if (!cols.length) return before;
    const sets = cols.map((k, i) => `${k}=$${i + 2}`);
    if (type === 'task' && data.status) sets.push(`completed_at = CASE WHEN $${cols.indexOf('status') + 2} = 'done' THEN now() ELSE NULL END`);
    if (type === 'decision' && data.status === 'decided' && before.status !== 'decided') sets.push('decided_at = now()');
    const row = (await c.query(`UPDATE ${TABLES[type]} SET ${sets.join(',')}, updated_at=now() WHERE id=$1 RETURNING *`, [id, ...cols.map(k => data[k])])).rows[0];
    const diff = {}; for (const k of cols) if (String(before[k]) !== String(row[k])) diff[k] = { from: before[k], to: row[k] };
    await logEvent(c, type, id, 'updated', { diff });
    if (RECORD_TEXT[type] && RECORD_TEXT[type](before) !== RECORD_TEXT[type](row)) await proposeFromText(c, type, id, RECORD_TEXT[type](row), true);
    await touchProject(c, row.project_id || before.project_id);
    return row;
  });
}

async function remove(type, id) {
  return tx(async c => {
    const r = await c.query(`DELETE FROM ${TABLES[type]} WHERE id=$1 RETURNING *`, [id]);
    if (!r.rowCount) throw new NotFound();
    await c.query('DELETE FROM relationship WHERE (from_type=$1 AND from_id=$2) OR (to_type=$1 AND to_id=$2)', [type, id]);
    await logEvent(c, type, id, 'deleted', { snapshot: r.rows[0] });
    return { ok: true };
  });
}

async function get(type, id) {
  const row = (await pool.query(`SELECT * FROM ${TABLES[type]} WHERE id=$1`, [id])).rows[0];
  if (!row) throw new NotFound();
  delete row.tsv;
  return row;
}

async function list(type, { status, project_id, limit = 200 } = {}) {
  const where = [], vals = [];
  if (status) { vals.push(status); where.push(`status = $${vals.length}`); }
  if (project_id) { vals.push(project_id); where.push(`project_id = $${vals.length}`); }
  vals.push(Math.min(Number(limit) || 200, 500));
  const order = type === 'task' ? 'status, due_date NULLS LAST, priority' : type === 'project' ? 'status, priority, last_activity_at DESC' : 'created_at DESC';
  const orderBy = type === 'inbox_item' ? 'captured_at DESC' : order;
  const rows = (await pool.query(`SELECT * FROM ${TABLES[type]} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderBy} LIMIT $${vals.length}`, vals)).rows;
  rows.forEach(r => delete r.tsv);
  return rows;
}

// ---------- Extraction from the user's own text ----------
/** The exact text rules run over for each record type. Spans index into this string. */
const RECORD_TEXT = {
  note: r => `${r.title}\n${r.body || ''}`,
  decision: r => [r.title, r.context, r.options, r.outcome, r.reasoning].map(x => x || '').join('\n'),
  inbox: r => r.content,
};
const FK = { note: 'note_id', decision: 'decision_id', inbox: 'inbox_item_id' };
/** (Re)propose extractions. On edit, stale *proposed* items are replaced; accepted/rejected ones are history and kept. */
async function proposeFromText(c, kind, id, text, refresh = false) {
  if (refresh) await c.query(`DELETE FROM extraction WHERE ${FK[kind]} = $1 AND status = 'proposed'`, [id]);
  const found = [...(kind === 'decision' ? [] : extractFromText(text)), ...extractUnresolved(text)];
  for (const e of found) {
    await c.query(
      `INSERT INTO extraction (${FK[kind]}, rule_id, type, text, span_start, span_end, due_date, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [id, e.rule_id, e.type, e.text, e.span_start, e.span_end, e.due_date, e.meta]);
  }
}
const recordText = (type, row) => (type === 'inbox_item' ? RECORD_TEXT.inbox : RECORD_TEXT[type])(row);

/** Unresolved statements found in notes/decisions/captures, with their topic words (stemmed lexemes minus status words). */
const STATUS_WORDS = ['implement', 'yet', 'unresolv', 'resolv', 'still', 'remain', 'open', 'pend', 'undecid', 'decid', 'tbd', 'question', 'built', 'build', 'start', 'done', 'unclear', 'clear', 'unknown', 'finish', 'design', 'defin', 'agre', 'need'];
async function listUnresolved({ project_id } = {}, c = pool) {
  const rows = (await c.query(`
    SELECT e.id, e.text, e.span_start, e.span_end, e.rule_id,
      CASE WHEN e.note_id IS NOT NULL THEN 'note' WHEN e.decision_id IS NOT NULL THEN 'decision' ELSE 'inbox_item' END AS record_type,
      coalesce(e.note_id, e.decision_id, e.inbox_item_id) AS record_id,
      coalesce(n.project_id, d.project_id) AS project_id,
      coalesce(n.title, d.title, left(i.content, 80)) AS label,
      array(SELECT l FROM unnest(tsvector_to_array(to_tsvector('english', e.text))) l WHERE NOT l = ANY($2) ORDER BY l) AS topics,
      n.title n_title, n.body n_body, d.title d_title, d.context, d.options, d.outcome, d.reasoning, i.content
    FROM extraction e LEFT JOIN note n ON n.id = e.note_id LEFT JOIN decision d ON d.id = e.decision_id LEFT JOIN inbox_item i ON i.id = e.inbox_item_id
    WHERE e.type = 'unresolved' AND e.status = 'proposed' AND (i.id IS NULL OR i.status = 'new')
      AND ($1::uuid IS NULL OR coalesce(n.project_id, d.project_id) = $1)
    ORDER BY e.created_at`, [project_id || null, STATUS_WORDS])).rows;
  return rows.map(r => ({
    id: r.id, text: r.text, span_start: r.span_start, span_end: r.span_end, topics: r.topics, project_id: r.project_id,
    record: { type: r.record_type, id: r.record_id, label: r.label },
    record_text: r.record_type === 'note' ? RECORD_TEXT.note({ title: r.n_title, body: r.n_body }) : r.record_type === 'decision' ? RECORD_TEXT.decision({ title: r.d_title, context: r.context, options: r.options, outcome: r.outcome, reasoning: r.reasoning }) : r.content,
    provenance: { kind: 'interpretation', generator: 'rule', rule_id: r.rule_id },
  }));
}

// ---------- Inbox / capture ----------

async function capture(content) {
  return tx(async c => {
    const row = (await c.query('INSERT INTO inbox_item (content) VALUES ($1) RETURNING *', [content])).rows[0];
    await logEvent(c, 'inbox_item', row.id, 'captured', {});
    await proposeFromText(c, 'inbox', row.id, content);
    delete row.tsv;
    return row;
  });
}

/** Convert an inbox item into a task/note/decision/project. Source link is preserved both as FK and as a relationship edge. */
async function convertInbox(id, target, fields = {}) {
  return tx(async c => {
    const item = (await c.query('SELECT * FROM inbox_item WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!item) throw new NotFound();
    if (item.status === 'processed') { const e = new Error('Inbox item already converted'); e.status = 409; throw e; }
    const firstLine = item.content.split('\n')[0].slice(0, 200);
    let row, parsed = null;
    if (target === 'task') {
      // A date the user wrote ("by Friday") becomes the due date; the matched phrase is returned so the UI can show where it came from.
      let due = fields.due_date || null;
      if (due === null && fields.due_date === undefined) {
        const r = chrono.parse(item.content, new Date(), { forwardDate: true })[0];
        if (r) { due = require('./dates').localDate(r.start.date()); parsed = { due_date: due, from_text: r.text }; }
      }
      row = (await c.query(`INSERT INTO task (title, description, priority, due_date, project_id, origin_inbox_id, origin_source_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [fields.title || firstLine, fields.description ?? (item.content === (fields.title || firstLine) ? '' : item.content), fields.priority || 3, due, fields.project_id || null, id, item.source_record_id])).rows[0];
    } else if (target === 'note') {
      row = (await c.query(`INSERT INTO note (title, body, kind, project_id, origin_inbox_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [fields.title || firstLine, item.content, fields.kind || 'idea', fields.project_id || null, id])).rows[0];
    } else if (target === 'decision') {
      row = (await c.query(`INSERT INTO decision (title, context, project_id) VALUES ($1,$2,$3) RETURNING *`,
        [fields.title || firstLine, item.content, fields.project_id || null])).rows[0];
    } else if (target === 'project') {
      row = (await c.query(`INSERT INTO project (name, description) VALUES ($1,$2) RETURNING *`, [fields.title || firstLine, item.content])).rows[0];
    } else { const e = new Error('Invalid target'); e.status = 400; throw e; }
    await c.query(`UPDATE inbox_item SET status='processed', processed_at=now() WHERE id=$1`, [id]);
    await c.query(`INSERT INTO relationship (from_type, from_id, to_type, to_id, kind, origin) VALUES ($1,$2,'inbox_item',$3,'derived_from','system')`, [target, row.id, id]);
    await logEvent(c, 'inbox_item', id, 'converted', { target, target_id: row.id });
    await logEvent(c, target, row.id, 'created', { from_inbox: id });
    await touchProject(c, row.project_id);
    delete row.tsv;
    return { target, record: row, parsed };
  });
}

// ---------- Relationships ----------
async function link({ from_type, from_id, to_type, to_id, kind = 'relates_to' }) {
  return tx(async c => {
    for (const [t, i] of [[from_type, from_id], [to_type, to_id]]) {
      if (!(await c.query(`SELECT 1 FROM ${TABLES[t]} WHERE id=$1`, [i])).rowCount) throw new NotFound(`${t} ${i} not found`);
    }
    const r = await c.query(`INSERT INTO relationship (from_type, from_id, to_type, to_id, kind) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (from_type, from_id, to_type, to_id, kind) DO UPDATE SET kind = EXCLUDED.kind RETURNING *`, [from_type, from_id, to_type, to_id, kind]);
    await logEvent(c, 'relationship', r.rows[0].id, 'linked', { from_type, from_id, to_type, to_id, kind });
    // Linking a note/decision/task to a project also sets its project_id when empty (one source of truth for "belongs to").
    if (to_type === 'project' && ['note', 'task', 'decision'].includes(from_type)) {
      await c.query(`UPDATE ${from_type} SET project_id = $1 WHERE id = $2 AND project_id IS NULL`, [to_id, from_id]);
      await touchProject(c, to_id);
    }
    return r.rows[0];
  });
}

async function unlink(id) {
  return tx(async c => {
    const r = await c.query('DELETE FROM relationship WHERE id=$1 RETURNING *', [id]);
    if (!r.rowCount) throw new NotFound();
    await logEvent(c, 'relationship', id, 'unlinked', r.rows[0]);
    return { ok: true };
  });
}

const LABEL_SQL = {
  project: `SELECT id, 'project' AS type, name AS label, status FROM project WHERE id = ANY($1)`,
  task: `SELECT id, 'task' AS type, title AS label, status FROM task WHERE id = ANY($1)`,
  note: `SELECT id, 'note' AS type, title AS label, kind AS status FROM note WHERE id = ANY($1)`,
  decision: `SELECT id, 'decision' AS type, title AS label, status FROM decision WHERE id = ANY($1)`,
  inbox_item: `SELECT id, 'inbox_item' AS type, left(content, 80) AS label, status FROM inbox_item WHERE id = ANY($1)`,
  source_record: `SELECT id, 'source_record' AS type, coalesce(subject, '(no subject)') AS label, source AS status FROM source_record WHERE id = ANY($1)`,
};

async function labels(refs) {
  const by = {}; for (const r of refs) (by[r.type] ||= new Set()).add(r.id);
  const out = new Map();
  for (const [t, ids] of Object.entries(by)) for (const row of (await pool.query(LABEL_SQL[t], [[...ids]])).rows) out.set(`${t}:${row.id}`, row);
  return out;
}

/** Neighborhood: explicit edges + implicit project membership + text similarity suggestions. */
async function related(type, id) {
  await get(type, id);
  const edges = (await pool.query(`SELECT * FROM relationship WHERE (from_type=$1 AND from_id=$2) OR (to_type=$1 AND to_id=$2)`, [type, id])).rows;
  const refs = edges.map(e => (e.from_type === type && e.from_id === id) ? { type: e.to_type, id: e.to_id, kind: e.kind, edge_id: e.id, origin: e.origin } : { type: e.from_type, id: e.from_id, kind: e.kind, edge_id: e.id, origin: e.origin });
  if (type === 'project') {
    for (const t of ['task', 'note', 'decision'])
      for (const r of (await pool.query(`SELECT id FROM ${t} WHERE project_id=$1`, [id])).rows)
        if (!refs.some(x => x.id === r.id)) refs.push({ type: t, id: r.id, kind: 'belongs_to', origin: 'project_id' });
  } else if (['task', 'note', 'decision'].includes(type)) {
    const p = (await pool.query(`SELECT project_id FROM ${type} WHERE id=$1`, [id])).rows[0]?.project_id;
    if (p && !refs.some(x => x.id === p)) refs.push({ type: 'project', id: p, kind: 'belongs_to', origin: 'project_id' });
  }
  const lab = await labels(refs);
  const linked = refs.map(r => ({ ...r, ...(lab.get(`${r.type}:${r.id}`) || { label: '(deleted)' }) }));
  // Suggestions: same-words records not already linked (full-text on this record's own text). Labelled as suggestions, never as links.
  const self = await get(type, id);
  const text = [self.title, self.name, self.subject, self.body, self.content, self.context, self.description].filter(Boolean).join(' ').slice(0, 2000);
  const named = text ? (await pool.query(`SELECT 'project' AS type, id, name AS label, 'mentions project name' AS reason FROM project
      WHERE status <> 'archived' AND length(name) >= 3 AND $1 ~* ('\\m' || regexp_replace(name, '([.^$*+?()\\[\\]{}|\\\\])', '\\\\\\1', 'g') || '\\M')`, [text])).rows : [];
  const overlap = text ? (await searchAll(text, { mode: 'or', limit: 12 })).map(s => ({ ...s, reason: 'shared words' })) : [];
  const seenS = new Set();
  const suggestions = [...named, ...overlap].filter(s => !(s.type === type && s.id === id) && !linked.some(l => l.id === s.id) && !seenS.has(s.id) && seenS.add(s.id)).slice(0, 6);
  return { linked, suggestions };
}

// ---------- Search ----------
/**
 * Ranked retrieval. Every query word is optional (OR), records matching ALL words get a bonus, and records whose
 * project's other records cover more of the query get a context boost — so a two-word query finds a decision that
 * contains only one of the words when its project is about both, ahead of a same-word decision in an unrelated project.
 * Falls back to trigram similarity for typos.
 */
const SEARCH_TYPES = ['project', 'task', 'note', 'decision', 'inbox_item', 'source_record'];
async function searchAll(q, { mode = 'web', limit = 30, types } = {}) {
  q = String(q || '').trim(); if (!q) return [];
  if (mode === 'or') q = [...new Set(q.toLowerCase().match(/[\p{L}][\p{L}\p{N}]{3,}/gu) || [])].slice(0, 25).join(' ');
  if (!q) return [];
  const want = (types && types.length ? types : SEARCH_TYPES).filter(t => SEARCH_TYPES.includes(t));
  const sql = `
    WITH qe AS (
      SELECT tsvector_to_array(to_tsvector('english', $1)) AS lx, tsvector_to_array(to_tsvector('simple', $1)) AS ls
    ), q AS (
      SELECT CASE WHEN cardinality(lx) > 0 THEN to_tsquery('simple', array_to_string(array(SELECT quote_literal(x) FROM unnest(lx) x), ' | ')) END AS orq,
             CASE WHEN cardinality(lx) > 0 THEN to_tsquery('simple', array_to_string(array(SELECT quote_literal(x) FROM unnest(lx) x), ' & ')) END AS andq,
             CASE WHEN cardinality(ls) > 0 THEN to_tsquery('simple', array_to_string(array(SELECT quote_literal(x) FROM unnest(ls) x), ' | ')) END AS sorq,
             CASE WHEN cardinality(ls) > 0 THEN to_tsquery('simple', array_to_string(array(SELECT quote_literal(x) FROM unnest(ls) x), ' & ')) END AS sandq,
             cardinality(lx) AS n FROM qe
    ), ctx AS (   -- share of query words present anywhere in each project's own records
      SELECT p.id AS project_id,
        (SELECT count(*) FROM unnest((SELECT lx FROM qe)) w WHERE to_tsvector('english', p.name || ' ' || p.description || ' ' ||
          coalesce((SELECT string_agg(title || ' ' || body, ' ') FROM note WHERE project_id = p.id), '') || ' ' ||
          coalesce((SELECT string_agg(title || ' ' || context || ' ' || outcome, ' ') FROM decision WHERE project_id = p.id), '') || ' ' ||
          coalesce((SELECT string_agg(title || ' ' || description, ' ') FROM task WHERE project_id = p.id), '')) @@ to_tsquery('simple', quote_literal(w)))::float
          / greatest((SELECT n FROM q), 1) AS cover
      FROM project p
    ), hits AS (
      SELECT 'project' type, id, name label, description snippet, tsv, id AS project_id, updated_at at, 'english' cfg FROM project WHERE 'project' = ANY($2)
      UNION ALL SELECT 'task', id, title, description, tsv, project_id, updated_at, 'english' FROM task WHERE 'task' = ANY($2)
      UNION ALL SELECT 'note', id, title, body, tsv, project_id, updated_at, 'english' FROM note WHERE 'note' = ANY($2)
      UNION ALL SELECT 'decision', id, title, coalesce(nullif(outcome, ''), context), tsv, project_id, updated_at, 'english' FROM decision WHERE 'decision' = ANY($2)
      UNION ALL SELECT 'inbox_item', id, left(content, 120), content, tsv, NULL, captured_at, 'english' FROM inbox_item WHERE 'inbox_item' = ANY($2)
      UNION ALL SELECT 'source_record', id, coalesce(subject, '(no subject)'), left(body, 400), tsv, NULL, occurred_at, 'simple' FROM source_record WHERE 'source_record' = ANY($2)
    )
    SELECT h.type, h.id, h.label, h.snippet, h.at,
      CASE WHEN h.type = 'source_record' THEN 'imported' ELSE 'user' END AS origin,
      ts_rank(h.tsv, CASE WHEN h.cfg = 'simple' THEN q.sorq ELSE q.orq END)
        + CASE WHEN h.tsv @@ (CASE WHEN h.cfg = 'simple' THEN q.sandq ELSE q.andq END) THEN 0.5 ELSE 0 END
        + 0.3 * coalesce(ctx.cover, 0) AS rank
    FROM hits h CROSS JOIN q LEFT JOIN ctx ON ctx.project_id = h.project_id
    WHERE q.orq IS NOT NULL AND h.tsv @@ (CASE WHEN h.cfg = 'simple' THEN q.sorq ELSE q.orq END)
    ORDER BY rank DESC, at DESC NULLS LAST LIMIT ${Math.min(limit, 100)}`;
  let rows = (await pool.query(sql, [q, want])).rows;
  if (!rows.length && mode !== 'or') {
    rows = (await pool.query(`
      SELECT * FROM (
        SELECT 'project' type, id, name label, description snippet, similarity(name, $1) rank FROM project
        UNION ALL SELECT 'task', id, title, description, similarity(title, $1) FROM task
        UNION ALL SELECT 'note', id, title, body, similarity(title, $1) FROM note
        UNION ALL SELECT 'decision', id, title, context, similarity(title, $1) FROM decision
      ) r WHERE (rank > 0.2 OR label ILIKE '%' || $1 || '%') AND type = ANY($2) ORDER BY rank DESC LIMIT 20`, [q, want])).rows.map(r => ({ ...r, origin: 'user', fuzzy: true }));
  }
  return rows.map(r => ({ ...r, snippet: (r.snippet || '').slice(0, 200) }));
}

// ---------- Source import ----------
async function importRecords(records, actor = 'import') {
  let inserted = 0, skipped = 0, extractions = 0;
  await tx(async c => {
    for (const raw of records) {
      // Normalize first so rules see exactly what is stored.
      const rec = { ...raw, direction: raw.direction || 'in', body: raw.body || '', occurred_at: raw.date || raw.occurred_at || null, meta: raw.meta || {} };
      const { sender_class, extractions: ex } = runRules(rec);
      const ext = rec.id.includes(':') ? rec.id.split(':').slice(1).join(':') : rec.id;
      const r = await c.query(`INSERT INTO source_record (source, external_id, sender, subject, body, direction, sender_class, occurred_at, meta)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (source, external_id) DO NOTHING RETURNING id`,
        [rec.source, ext, rec.sender, rec.subject, rec.body, rec.direction, sender_class, rec.occurred_at, rec.meta]);
      if (!r.rowCount) { skipped++; continue; }
      inserted++;
      const sid = r.rows[0].id;
      for (const e of ex) {
        await c.query(`INSERT INTO extraction (source_record_id, rule_id, type, text, span_start, span_end, due_date, meta) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [sid, e.rule_id, e.type, e.text, e.span_start, e.span_end, e.due_date, e.meta]);
        extractions++;
      }
    }
    await logEvent(c, 'source_record', null, 'imported', { inserted, skipped, extractions }, actor);
  });
  return { inserted, skipped, extractions };
}

async function listExtractions({ status = 'proposed', actionable = true } = {}) {
  const actionableTypes = ['request_to_me', 'commitment_by_me', 'deadline', 'open_issue', 'application_sent', 'rejection', 'interview'];
  return (await pool.query(`
    SELECT e.*, coalesce(s.subject, left(i.content, 80), n.title, d.title) AS source_label,
           CASE WHEN e.source_record_id IS NOT NULL THEN 'source_record' WHEN e.inbox_item_id IS NOT NULL THEN 'inbox_item' WHEN e.note_id IS NOT NULL THEN 'note' ELSE 'decision' END AS source_type,
           coalesce(e.source_record_id, e.inbox_item_id, e.note_id, e.decision_id) AS source_id, s.occurred_at, s.sender
    FROM extraction e LEFT JOIN source_record s ON s.id = e.source_record_id LEFT JOIN inbox_item i ON i.id = e.inbox_item_id LEFT JOIN note n ON n.id = e.note_id LEFT JOIN decision d ON d.id = e.decision_id
    WHERE e.status = $1 ${actionable ? 'AND e.type = ANY($2)' : ''}
    ORDER BY coalesce(s.occurred_at, e.created_at) DESC LIMIT 200`, actionable ? [status, actionableTypes] : [status])).rows;
}

/** Accept a proposed extraction -> task (with source FK + evidence edge). Reject keeps it for eval feedback. */
async function decideExtraction(id, accept, fields = {}) {
  return tx(async c => {
    const e = (await c.query('SELECT * FROM extraction WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!e) throw new NotFound();
    if (e.status !== 'proposed') { const err = new Error('Already decided'); err.status = 409; throw err; }
    if (!accept) {
      await c.query(`UPDATE extraction SET status='rejected' WHERE id=$1`, [id]);
      await logEvent(c, 'extraction', id, 'rejected', { rule_id: e.rule_id, reason: fields.reason || null });
      return { ok: true };
    }
    const task = (await c.query(`INSERT INTO task (title, description, due_date, priority, project_id, origin_source_id, origin_inbox_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [fields.title || e.text.slice(0, 200), `Extracted by ${e.rule_id}: “${e.text}”`, fields.due_date || e.due_date, fields.priority || 2, fields.project_id || null, e.source_record_id, e.inbox_item_id])).rows[0];
    await c.query(`UPDATE extraction SET status='accepted', task_id=$2 WHERE id=$1`, [id, task.id]);
    const [st, sid] = e.source_record_id ? ['source_record', e.source_record_id] : e.inbox_item_id ? ['inbox_item', e.inbox_item_id] : e.note_id ? ['note', e.note_id] : ['decision', e.decision_id];
    await c.query(`INSERT INTO relationship (from_type, from_id, to_type, to_id, kind, origin) VALUES ('task',$1,$2,$3,'derived_from',$4) ON CONFLICT DO NOTHING`, [task.id, st, sid, 'rule:' + e.rule_id]);
    await logEvent(c, 'extraction', id, 'accepted', { rule_id: e.rule_id, task_id: task.id });
    await logEvent(c, 'task', task.id, 'created', { from_extraction: id });
    await touchProject(c, task.project_id);
    delete task.tsv;
    return { task };
  });
}

async function activity(limit = 50) {
  return (await pool.query('SELECT * FROM activity_event ORDER BY id DESC LIMIT $1', [Math.min(limit, 200)])).rows;
}

module.exports = { listUnresolved, STATUS_WORDS, recordText, create, update, remove, get, list, capture, convertInbox, link, unlink, related, searchAll, importRecords, listExtractions, decideExtraction, activity, labels, NotFound, EDITABLE };
