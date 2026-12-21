// Opportunity Radar: deterministic rules over stored records. Each finding cites evidence records.
// Findings are phrased as observations + suggestions, never as facts about the world beyond the data.
const { pool, tx, logEvent } = require('../db');
const { listUnresolved } = require('../services');

const DAY = 86400000;
const { localDate } = require('../dates');
const fmtDate = d => (d ? localDate(d) : '?');

const RADAR_RULES = [
  {
    id: 'OVERDUE_TASKS_v1',
    async run(c, now) {
      const rows = (await c.query(`SELECT id, title, due_date, priority FROM task WHERE status NOT IN ('done','dropped') AND due_date < $1::date ORDER BY due_date`, [now])).rows;
      return rows.map(t => ({
        key: t.id, priority: t.priority <= 2 ? 1 : 2,
        title: `Overdue: ${t.title}`,
        explanation: `Task was due ${fmtDate(t.due_date)} and is still open (${Math.round((now - new Date(t.due_date)) / DAY)} days).`,
        suggested_action: 'Finish it, move the due date with a reason, or drop it explicitly.',
        evidence: [{ type: 'task', id: t.id, label: t.title }],
      }));
    },
  },
  {
    id: 'REPEATED_DEFERRAL_v1',
    async run(c) {
      const rows = (await c.query(`
        SELECT t.id, t.title, count(*) n FROM activity_event e JOIN task t ON t.id = e.entity_id
        WHERE e.entity_type='task' AND e.action='updated' AND e.payload->'diff' ? 'due_date' AND t.status NOT IN ('done','dropped')
        GROUP BY t.id, t.title HAVING count(*) >= 2`)).rows;
      return rows.map(t => ({
        key: t.id, priority: 2,
        title: `Deferred ${t.n}×: ${t.title}`,
        explanation: `The due date of this task has been changed ${t.n} times (from the activity log). Repeated deferral often means the task is unclear, blocked, or not actually wanted.`,
        suggested_action: 'Split it into a smaller first step, mark it blocked with the blocker, or drop it.',
        evidence: [{ type: 'task', id: t.id, label: t.title }],
      }));
    },
  },
  {
    id: 'STALE_PROJECT_v1',
    async run(c, now) {
      const rows = (await c.query(`SELECT id, name, last_activity_at FROM project WHERE status='active' AND last_activity_at < $1`, [new Date(now - 14 * DAY)])).rows;
      return rows.map(p => ({
        key: p.id, priority: 3,
        title: `No activity on “${p.name}” for ${Math.round((now - new Date(p.last_activity_at)) / DAY)} days`,
        explanation: `Project is marked active but nothing linked to it has changed since ${fmtDate(p.last_activity_at)}.`,
        suggested_action: 'Add the next concrete task, or set the project to paused so it stops competing for attention.',
        evidence: [{ type: 'project', id: p.id, label: p.name }],
      }));
    },
  },
  {
    id: 'DECISION_AWAITING_v1',
    async run(c, now) {
      const rows = (await c.query(`SELECT id, title, created_at, review_by FROM decision WHERE status IN ('open','revisit') AND (created_at < $1 OR review_by <= $2::date)`, [new Date(now - 7 * DAY), now])).rows;
      return rows.map(d => ({
        key: d.id, priority: d.review_by && new Date(d.review_by) <= now ? 1 : 2,
        title: `Decision pending: ${d.title}`,
        explanation: d.review_by ? `Review date ${fmtDate(d.review_by)} has arrived and the decision is still open.` : `Open since ${fmtDate(d.created_at)} (over 7 days).`,
        suggested_action: 'Write down the outcome and reasoning, or set a review date and what information you are waiting for.',
        evidence: [{ type: 'decision', id: d.id, label: d.title }],
      }));
    },
  },
  {
    id: 'APPLICATION_NO_RESPONSE_v1',
    async run(c, now) {
      // Outbound application with no inbound email from the same recipient domain afterwards, after 14 days.
      const rows = (await c.query(`
        SELECT s.id, s.subject, s.occurred_at, e.meta->>'company' company, s.meta FROM extraction e JOIN source_record s ON s.id = e.source_record_id
        WHERE e.type='application_sent' AND e.status <> 'rejected' AND s.occurred_at < $1`, [new Date(now - 14 * DAY)])).rows;
      const out = [];
      for (const r of rows) {
        const domains = (r.meta?.to || []).map(a => a.split('@')[1]).filter(Boolean);
        const reply = domains.length ? (await c.query(`SELECT 1 FROM source_record WHERE direction='in' AND occurred_at > $1 AND split_part(lower(sender),'@',2) = ANY($2) LIMIT 1`, [r.occurred_at, domains])).rowCount : 0;
        if (reply) continue;
        out.push({
          key: r.id, priority: 2,
          title: `No reply in imported mail to “${r.subject}”${r.company ? ` (${r.company})` : ''}`,
          explanation: `Application sent ${fmtDate(r.occurred_at)}; no later email from ${domains.join(', ') || 'the recipient'} is in the imported records. This only reflects imported mail — a reply may exist elsewhere.`,
          suggested_action: 'Send a short follow-up, or close it out as no-response so it stops occupying attention.',
          evidence: [{ type: 'source_record', id: r.id, label: r.subject }],
        });
      }
      return out;
    },
  },
  {
    id: 'UNCONVERTED_REQUEST_v1',
    async run(c, now) {
      const rows = (await c.query(`
        SELECT e.id eid, e.type, e.text, e.due_date, s.id, s.subject, s.occurred_at FROM extraction e JOIN source_record s ON s.id = e.source_record_id
        WHERE e.type IN ('request_to_me','commitment_by_me','open_issue','deadline') AND e.status='proposed'
          AND (s.occurred_at < $1 OR (e.due_date IS NOT NULL AND e.due_date <= $2::date))`, [new Date(now - 3 * DAY), new Date(now.getTime() + 7 * DAY)])).rows;
      return rows.map(r => ({
        key: r.eid, priority: r.type === 'commitment_by_me' || r.type === 'deadline' ? 1 : 2,
        title: `${{ request_to_me: 'Request to you', commitment_by_me: 'You committed', open_issue: 'Open issue', deadline: 'Deadline' }[r.type]}: ${r.subject}`,
        explanation: `Rule-detected ${r.type.replace(/_/g, ' ')} (“${r.text.slice(0, 120)}”)${r.occurred_at ? ` from ${fmtDate(r.occurred_at)}` : ''}${r.due_date ? `, due ${fmtDate(r.due_date)}` : ''} is not tracked as a task yet. Detection is a pattern match and may be wrong.`,
        suggested_action: 'Review the proposal in Inbox → Proposals: accept it as a task or reject it.',
        evidence: [{ type: 'source_record', id: r.id, label: r.subject }],
      }));
    },
  },
  {
    id: 'AUTOMATION_NOISE_v1',
    async run(c) {
      const rows = (await c.query(`
        SELECT split_part(lower(sender),'@',2) domain, count(*) n, array_agg(id ORDER BY occurred_at DESC NULLS LAST) ids, array_agg(subject ORDER BY occurred_at DESC NULLS LAST) subs
        FROM source_record WHERE sender_class='automated' AND source='gmail' GROUP BY 1 HAVING count(*) >= 5 ORDER BY 2 DESC`)).rows;
      return rows.map(r => ({
        key: r.domain, priority: 4,
        title: `${r.n} automated emails from ${r.domain}`,
        explanation: `${r.n} imported messages from ${r.domain} were classified as automated (sender pattern). None produced an actionable extraction.`,
        suggested_action: `Create a Gmail filter to label/skip-inbox ${r.domain}, so human mail is easier to see.`,
        evidence: r.ids.slice(0, 5).map((id, i) => ({ type: 'source_record', id, label: r.subs[i] })),
      }));
    },
  },
  {
    id: 'MEETING_SERIES_NO_NOTES_v1',
    async run(c) {
      const rows = (await c.query(`
        SELECT s.subject, count(*) n, array_agg(s.id ORDER BY s.occurred_at DESC) ids, max(s.occurred_at) last
        FROM extraction e JOIN source_record s ON s.id = e.source_record_id
        WHERE e.type='meeting' GROUP BY s.subject HAVING count(*) >= 4`)).rows;
      const out = [];
      for (const r of rows) {
        const notes = (await c.query(`SELECT count(*)::int n FROM note WHERE title ILIKE '%' || $1 || '%' OR body ILIKE '%' || $1 || '%'`, [r.subject])).rows[0].n;
        const linked = (await c.query(`SELECT count(*)::int n FROM relationship WHERE (to_type='source_record' AND to_id = ANY($1)) OR (from_type='source_record' AND from_id = ANY($1))`, [r.ids])).rows[0].n;
        if (notes || linked) continue;
        out.push({
          key: r.subject, priority: 3,
          title: `${r.n} “${r.subject}” occurrences, no notes`,
          explanation: `Calendar shows ${r.n} occurrences (last ${fmtDate(r.last)}), and no note or task references them. Outcomes of these meetings are not captured anywhere NEXUS can see.`,
          suggested_action: 'Create a running note for this series and capture decisions/actions after the next occurrence.',
          evidence: r.ids.slice(0, 5).map(id => ({ type: 'source_record', id, label: r.subject })),
        });
      }
      return out;
    },
  },
  {
    // Statements in the user's own notes/decisions that something is not done/decided, clustered by shared topic words
    // within a project, joined to (a) open tasks that cover the topic and (b) already-decided decisions on the topic.
    id: 'UNRESOLVED_TOPIC_v1',
    async run(c) {
      const items = await listUnresolved({}, c);
      const groups = new Map();
      for (const u of items) { const k = u.project_id || 'none'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(u); }
      const out = [];
      for (const [pk, us] of groups) {
        // union-find over shared topic lexemes
        const parent = us.map((_, i) => i), f = i => (parent[i] === i ? i : (parent[i] = f(parent[i])));
        for (let i = 0; i < us.length; i++) for (let j = i + 1; j < us.length; j++) if (us[i].topics.some(t => us[j].topics.includes(t))) parent[f(i)] = f(j);
        const clusters = new Map(); us.forEach((u, i) => { const r = f(i); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push(u); });
        for (const cl of clusters.values()) {
          const topics = [...new Set(cl.flatMap(u => u.topics))];
          if (!topics.length) continue;
          const tq = topics.map(t => `'${t.replace(/'/g, "''")}'`).join(' | ');
          const scope = pk === 'none' ? 'project_id IS NULL' : 'project_id = $2';
          const args = pk === 'none' ? [tq] : [tq, pk];
          const own = new Set(cl.map(u => u.record.id));
          const tasks = (await c.query(`SELECT id, title, ts_rank(tsv, to_tsquery('simple', $1)) r FROM task WHERE status NOT IN ('done','dropped') AND ${scope} AND tsv @@ to_tsquery('simple', $1) ORDER BY r DESC, created_at LIMIT 3`, args)).rows;
          const decided = (await c.query(`SELECT id, title FROM decision WHERE status = 'decided' AND ${scope} AND tsv @@ to_tsquery('simple', $1) ORDER BY decided_at NULLS LAST`, args)).rows.filter(d => !own.has(d.id));
          const proj = pk === 'none' ? null : (await c.query('SELECT name FROM project WHERE id=$1', [pk])).rows[0]?.name;
          const quotes = cl.slice(0, 2).map(u => `“${u.text}”`).join(' and ');
          const constraint = decided.length ? ` Already decided and still binding: ${decided.map(d => `“${d.title}”`).join(', ')}.` : '';
          out.push({
            key: `${pk}:${cl.map(u => u.id).sort().join(',')}`, priority: 2,
            title: `Unresolved${proj ? ` in ${proj}` : ''}: ${cl[0].text}`,
            explanation: `Your own records state this is not done: ${quotes}${cl.length > 2 ? ` (+${cl.length - 2} more)` : ''}. Shared topic words: ${topics.join(', ')}.${constraint} ${tasks.length ? `${tasks.length} open task(s) cover the topic.` : 'No open task covers the topic.'}`,
            suggested_action: tasks.length
              ? `Start “${tasks[0].title}”${decided.length ? `, designing within ${decided.map(d => `“${d.title}”`).join(', ')}` : ''}; when it is done, update the records that say it is unresolved.`
              : `No open task covers this — create a task to resolve it${decided.length ? `, respecting ${decided.map(d => `“${d.title}”`).join(', ')}` : ''}.`,
            evidence: [
              ...cl.map(u => ({ type: u.record.type, id: u.record.id, label: u.record.label, role: 'statement' })),
              ...tasks.map(t => ({ type: 'task', id: t.id, label: t.title, role: 'open_work' })),
              ...decided.map(d => ({ type: 'decision', id: d.id, label: d.title, role: 'decided_constraint' })),
            ],
          });
        }
      }
      return out;
    },
  },
  {
    id: 'PRIORITY_CONFLICT_v1',
    async run(c) {
      const rows = (await c.query(`
        SELECT due_date, array_agg(id) ids, array_agg(title) titles FROM task
        WHERE status NOT IN ('done','dropped') AND priority = 1 AND due_date IS NOT NULL GROUP BY due_date HAVING count(*) >= 3`)).rows;
      return rows.map(r => ({
        key: fmtDate(r.due_date), priority: 1,
        title: `${r.ids.length} P1 tasks all due ${fmtDate(r.due_date)}`,
        explanation: 'Several top-priority tasks share the same due date; they cannot all be the single most important thing that day.',
        suggested_action: 'Pick one to keep at P1 and re-prioritise or reschedule the rest.',
        evidence: r.ids.map((id, i) => ({ type: 'task', id, label: r.titles[i] })),
      }));
    },
  },
];

/** Runs all rules, upserts by fingerprint, resolves open recs whose condition no longer holds. Respects dismiss/snooze. */
// Operational switch for noisy rules: NEXUS_DISABLE_RULES=RULE_A,RULE_B
const activeRules = () => { const off = new Set((process.env.NEXUS_DISABLE_RULES || '').split(',').map(x => x.trim()).filter(Boolean)); return RADAR_RULES.filter(r => !off.has(r.id)); };
async function runRadar(now = new Date()) {
  return tx(async c => {
    const seen = new Set(); let created = 0;
    for (const rule of activeRules()) {
      for (const f of await rule.run(c, now)) {
        const fp = `${rule.id}:${f.key}`; seen.add(fp);
        const r = await c.query(`
          INSERT INTO recommendation (rule_id, fingerprint, title, explanation, priority, suggested_action, evidence)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (fingerprint) DO UPDATE SET title=EXCLUDED.title, explanation=EXCLUDED.explanation, evidence=EXCLUDED.evidence, suggested_action=EXCLUDED.suggested_action, priority=EXCLUDED.priority, last_seen_at=now(),
            updated_at = CASE WHEN recommendation.suggested_action IS DISTINCT FROM EXCLUDED.suggested_action OR recommendation.evidence IS DISTINCT FROM EXCLUDED.evidence THEN now() ELSE recommendation.updated_at END,
            status = CASE WHEN recommendation.status='resolved' THEN 'open'
                          WHEN recommendation.status='snoozed' AND recommendation.snoozed_until <= $8::date THEN 'open'
                          ELSE recommendation.status END
          RETURNING (xmax = 0) AS inserted`,
          [rule.id, fp, f.title, f.explanation, f.priority, f.suggested_action, JSON.stringify(f.evidence.map(e => ({ ...e, kind: 'record' }))), now]);
        if (r.rows[0].inserted) created++;
      }
    }
    const resolved = (await c.query(`UPDATE recommendation SET status='resolved', updated_at=now() WHERE status='open' AND NOT (fingerprint = ANY($1)) RETURNING id`, [[...seen]])).rowCount;
    await logEvent(c, 'recommendation', null, 'radar_run', { created, resolved, active: seen.size }, 'system');
    return { created, resolved, active: seen.size };
  });
}

const withProvenance = r => ({ ...r, provenance: { kind: 'interpretation', generator: 'rule', rule_id: r.rule_id } });
async function listRecs(status) {
  const where = status ? 'WHERE status = $1' : `WHERE status IN ('open','snoozed','accepted')`;
  return (await pool.query(`SELECT * FROM recommendation ${where} ORDER BY status='open' DESC, priority, created_at DESC`, status ? [status] : [])).rows.map(withProvenance);
}

async function feedback(id, { status, reason, snoozed_until }) {
  return tx(async c => {
    const r = await c.query(`UPDATE recommendation SET status=$2, feedback_reason=$3, snoozed_until=$4, updated_at=now() WHERE id=$1 RETURNING *`, [id, status, reason || null, status === 'snoozed' ? snoozed_until : null]);
    if (!r.rowCount) { const e = new Error('Not found'); e.status = 404; throw e; }
    await logEvent(c, 'recommendation', id, 'feedback', { status, reason, rule_id: r.rows[0].rule_id });
    return r.rows[0];
  });
}

/** Per-rule feedback stats — the signal for demoting noisy rules. */
async function ruleStats() {
  return (await pool.query(`
    SELECT rule_id, count(*)::int total,
      count(*) FILTER (WHERE status='accepted')::int accepted,
      count(*) FILTER (WHERE status='dismissed')::int dismissed,
      count(*) FILTER (WHERE status='open')::int open
    FROM recommendation GROUP BY rule_id ORDER BY rule_id`)).rows.map(r => ({ ...r, dismissal_rate: r.accepted + r.dismissed ? r.dismissed / (r.accepted + r.dismissed) : null }));
}

module.exports = { runRadar, listRecs, feedback, ruleStats, RADAR_RULES };
