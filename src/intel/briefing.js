// Daily briefing: deterministic selection from stored records. Refuses to generate from empty data.
const { pool, tx, logEvent } = require('../db');
const { runRadar } = require('./radar');
const { listUnresolved } = require('../services');
const { localDate, addDays, daysUntil } = require('../dates');

async function generateBriefing(now = new Date()) {
  await runRadar(now);
  const today = localDate(now);          // the user's calendar day, not the UTC one
  const in7 = addDays(today, 7);
  const q = (s, v = []) => pool.query(s, v).then(r => r.rows);
  const [overdue, upcoming, decisions, recs, commitments, counts, unresolvedRecs, unresolved] = await Promise.all([
    q(`SELECT id, title, due_date, priority FROM task WHERE status NOT IN ('done','dropped') AND due_date < $1 ORDER BY priority, due_date LIMIT 10`, [today]),
    q(`SELECT id, title, due_date, priority FROM task WHERE status NOT IN ('done','dropped') AND due_date BETWEEN $1 AND $2 ORDER BY due_date, priority LIMIT 10`, [today, in7]),
    q(`SELECT id, title, created_at, review_by FROM decision WHERE status IN ('open','revisit') ORDER BY review_by NULLS LAST, created_at LIMIT 10`),
    q(`SELECT id, title, priority, rule_id, evidence, suggested_action FROM recommendation WHERE status='open' ORDER BY priority, created_at DESC LIMIT 6`),
    q(`SELECT e.id, e.type, e.text, coalesce(s.subject, left(i.content,80), n.title) label, coalesce(e.source_record_id, e.inbox_item_id, e.note_id) source_id,
              CASE WHEN e.source_record_id IS NOT NULL THEN 'source_record' WHEN e.inbox_item_id IS NOT NULL THEN 'inbox_item' ELSE 'note' END source_type, e.due_date
       FROM extraction e LEFT JOIN source_record s ON s.id=e.source_record_id LEFT JOIN inbox_item i ON i.id=e.inbox_item_id LEFT JOIN note n ON n.id=e.note_id
       WHERE e.status='proposed' AND e.decision_id IS NULL AND e.type IN ('commitment_by_me','request_to_me','deadline','open_issue') ORDER BY e.due_date NULLS LAST, e.created_at DESC LIMIT 10`),
    q(`SELECT (SELECT count(*) FROM task)::int tasks, (SELECT count(*) FROM project)::int projects, (SELECT count(*) FROM note)::int notes,
              (SELECT count(*) FROM decision)::int decisions, (SELECT count(*) FROM source_record)::int sources, (SELECT count(*) FROM inbox_item)::int inbox`),
    q(`SELECT id, title, evidence FROM recommendation WHERE status='open' AND rule_id='UNRESOLVED_TOPIC_v1'`),
    listUnresolved(),
  ]);
  const c = counts[0];
  if (!Object.values(c).some(n => n > 0)) {
    const e = new Error('Nothing to brief on yet: there are no projects, tasks, notes, decisions or imported records. Capture something first.');
    e.status = 422; throw e;
  }
  // Priority scoring — transparent: each candidate keeps its reason.
  const cands = [
    ...overdue.map(t => ({ score: 100 - t.priority * 10, ref: { type: 'task', id: t.id, label: t.title }, why: `overdue since ${localDate(t.due_date)}, P${t.priority}`, rule: 'BRIEF_OVERDUE' })),
    ...upcoming.map(t => ({ score: 70 - t.priority * 10 - Math.max(0, daysUntil(t.due_date, now)), ref: { type: 'task', id: t.id, label: t.title }, why: `due ${localDate(t.due_date)}, P${t.priority}`, rule: 'BRIEF_DUE_SOON' })),
    ...commitments.filter(x => x.type === 'commitment_by_me' || x.type === 'deadline').map(x => ({ score: 60, ref: { type: x.source_type, id: x.source_id, label: x.label }, why: `untracked ${x.type.replace(/_/g, ' ')}: “${x.text.slice(0, 80)}”`, rule: 'BRIEF_UNTRACKED_COMMITMENT' })),
    ...decisions.filter(d => d.review_by && localDate(d.review_by) <= today).map(d => ({ score: 55, ref: { type: 'decision', id: d.id, label: d.title }, why: 'decision review date reached', rule: 'BRIEF_DECISION_REVIEW' })),
    ...recs.filter(r => r.priority === 1).map(r => ({ score: 50, ref: r.evidence[0], why: `radar: ${r.title}`, rule: r.rule_id })),
    ...unresolvedRecs.flatMap(r => {
      const st = r.evidence.filter(e => e.role === 'statement'), work = r.evidence.filter(e => e.role === 'open_work');
      return work.slice(0, 1).map(w => ({ score: 45, ref: { type: 'task', id: w.id, label: w.label }, why: `would resolve something your records call unresolved (${st.length} record${st.length === 1 ? '' : 's'}: ${st.map(x => `“${x.label}”`).join(', ')})`, rule: 'UNRESOLVED_TOPIC_v1' }));
    }),
  ].sort((a, b) => b.score - a.score);
  const seen = new Set(), priorities = [];
  for (const x of cands) { const k = `${x.ref.type}:${x.ref.id}`; if (seen.has(k)) continue; seen.add(k); priorities.push(x); if (priorities.length === 3) break; }
  const content = {
    priorities: priorities.map(({ ref, why, rule }) => ({ ...ref, why, provenance: { kind: 'interpretation', generator: 'rule', rule_id: rule } })),
    unresolved: unresolved.map(u => ({ record_type: u.record.type, record_id: u.record.id, label: u.record.label, text: u.text, provenance: u.provenance })),
    priorities_note: priorities.length < 3 ? `Only ${priorities.length} item(s) qualified as a priority from stored data; NEXUS does not pad this list.` : null,
    commitments, overdue, upcoming, decisions, recommendations: recs,
  };
  return tx(async cl => {
    const row = (await cl.query('INSERT INTO daily_briefing (briefing_date, content, input_counts) VALUES ($1,$2,$3) RETURNING *', [today, content, c])).rows[0];
    await logEvent(cl, 'daily_briefing', row.id, 'generated', { counts: c }, 'system');
    return row;
  });
}

async function latestBriefing() {
  return (await pool.query('SELECT * FROM daily_briefing ORDER BY generated_at DESC LIMIT 1')).rows[0] || null;
}

module.exports = { generateBriefing, latestBriefing };
