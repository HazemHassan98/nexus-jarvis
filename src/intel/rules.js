// Deterministic extraction rules. Pure functions: record -> { sender_class, extractions[] }.
// Every extraction carries rule_id + the exact character span it matched in `subject + "\n" + body`.
// Rules were derived from FINDINGS.md (real inbox sample). See eval/ for their measured precision/recall.
const chrono = require('chrono-node');

const AUTOMATED_LOCAL = /^(no-?reply(-[a-z]+)?|noreply(-[a-z]+)?|do-?not-?reply|notifications?|newsletters?(-noreply)?|jobalerts?-noreply|jobs-noreply|alerts?|store|order-update|shipment-tracking|auto-confirm|estatement|tickets|careers|hello|support|uber|linkedin|theoutput|thetip|raycfu|askgta|hiring|mailer-daemon|[a-z0-9-]*jobnotification)$/i;
const AUTOMATED_DOMAIN = /(shopifyemail\.com|beehiiv\.com|jobs2web\.com|workablemail\.com|em\.linkedin\.com|email\.careers\.|notification\.circle\.so|mail\.thegitcity\.com|recruiting\.)/i;

function classifySender(rec) {
  if (rec.source === 'calendar' || rec.source === 'drive' || rec.source === 'manual') return 'human';
  if (rec.direction === 'out') return 'human';
  const s = (rec.sender || '').toLowerCase();
  const [local, domain = ''] = s.split('@');
  if (AUTOMATED_DOMAIN.test(domain) || AUTOMATED_LOCAL.test(local)) return 'automated';
  return 'human';
}

function textOf(rec) { return `${rec.subject || ''}\n${rec.body || ''}`; }

function firstMatch(re, text) {
  const m = re.exec(text);
  return m ? { text: m[0].trim(), span_start: m.index, span_end: m.index + m[0].length } : null;
}

function parseDue(text, ref) {
  const r = chrono.parse(text, ref ? new Date(ref) : new Date(), { forwardDate: true });
  if (!r.length) return null;
  const d = r[0].start.date();
  return d.toISOString().slice(0, 10);
}

/** Each rule: { id, type, test(rec, text, sender_class) -> match|null } */
const RULES = [
  {
    id: 'APP_SENT_v1', type: 'application_sent',
    test(rec, t) {
      if (rec.direction !== 'out') return null;
      const m = firstMatch(/\b(interest in the .{2,80}? (position|role)|applying (on|for) [^\n]{2,80})/i, t);
      if (!m) return null;
      const co = /team at ([A-Z][\w&.\- ]{1,40}?)(?:[.\n]|\s+Thank|$)/.exec(t);
      return { ...m, meta: { company: co ? co[1].trim() : null } };
    },
  },
  {
    id: 'APP_ACK_v1', type: 'application_ack',
    test(rec, t, cls) {
      if (rec.direction !== 'in' || cls !== 'automated') return null;
      const m = firstMatch(/thanks?( you)? for (applying|your interest)/i, t)
        || (/workablemail\.com$/i.test(rec.sender || '') ? { text: rec.subject, span_start: 0, span_end: (rec.subject || '').length } : null);
      return m;
    },
  },
  {
    id: 'REJECTION_v1', type: 'rejection',
    test(rec, t) {
      if (rec.direction !== 'in') return null;
      return firstMatch(/(regret to inform[^.]*|not (be )?moving forward with your application[^.]*|decided to (move|proceed) (forward )?with other candidates[^.]*)/i, t);
    },
  },
  {
    id: 'INTERVIEW_v1', type: 'interview',
    test(rec, t) {
      if (rec.source !== 'calendar') return null;
      return firstMatch(/\binterview\b[^\n]*/i, rec.subject || '');
    },
  },
  {
    id: 'MEETING_v1', type: 'meeting',
    test(rec) {
      if (rec.source !== 'calendar') return null;
      if (/\binterview\b/i.test(rec.subject || '')) return null;
      if (!/\b(meeting|call|sync|standup|catch ?up|1:1|review)\b/i.test(rec.subject || '')) return null;
      return { text: rec.subject, span_start: 0, span_end: rec.subject.length, meta: { series: rec.meta?.series || null } };
    },
  },
  {
    id: 'DEADLINE_v1', type: 'deadline',
    test(rec, t) {
      const m = firstMatch(/\b(expir(es|ing) on|deadline[: ]|due (by|on)|no later than)\s+[^\n.,:]{3,30}/i, t);
      if (!m) return null;
      const due = parseDue(m.text, rec.occurred_at);
      return due ? { ...m, due_date: due } : null;
    },
  },
  {
    id: 'REQUEST_TO_ME_v1', type: 'request_to_me',
    test(rec, t, cls) {
      if (rec.direction !== 'in' || cls !== 'human' || rec.source !== 'gmail') return null;
      return firstMatch(/(\bwe need to [^.\n]{5,160}|\bcould you [^?\n]{5,160}\??|\bcan you (please )?[^?\n]{5,160}\?|\bplease (review|send|share|confirm|prepare|update|fix)[^.\n]{3,160}|acceptance criteria)/i, t);
    },
  },
  {
    id: 'COMMIT_BY_ME_v1', type: 'commitment_by_me',
    test(rec, t) {
      if (rec.direction !== 'out') return null;
      const body = rec.body || '';
      const own = body.split(/\n\s*(>|On .{5,80}wrote:)/)[0];   // ignore quoted text
      const off = (rec.subject || '').length + 1;
      const explicit = /\b(I('| wi)ll|I will|I am going to|let me) (send|share|prepare|review|check|get back|follow up|do|finish|deliver|start|look into)[^.\n]{0,120}/i.exec(own);
      if (explicit) return { text: explicit[0].trim(), span_start: off + explicit.index, span_end: off + explicit.index + explicit[0].length };
      // Short affirmative reply to a quoted request ("yala", "ok", "on it", "sure") = accepting the ask.
      const ack = /^\s*(yala|yalla|ok(ay)?|sure|on it|will do|done|tamam|deal|noted)\b[!. ]*$/i.exec(own.split('\n')[0] || '');
      if (ack && /^Re:/i.test(rec.subject || '') && /\n\s*>/.test(body)) return { text: ack[0].trim(), span_start: off + ack.index, span_end: off + ack.index + ack[0].length, meta: { form: 'affirmative_reply' } };
      return null;
    },
  },
  {
    id: 'OPEN_ISSUE_v1', type: 'open_issue',
    test(rec, t) {
      if (rec.direction === 'out') return firstMatch(/(\b(refund(ed)?|cancell?ed|charged twice|not received|wrong item)\b[^.\n]{0,160})/i, t);
      return firstMatch(/\b(support request received|ticket (has been )?(created|opened)|case (number|#))[^\n]{0,80}/i, t);
    },
  },
];

function runRules(rec) {
  const sender_class = classifySender(rec);
  const t = textOf(rec);
  const extractions = [];
  for (const r of RULES) {
    let m = null;
    try { m = r.test(rec, t, sender_class); } catch { m = null; }
    if (m) extractions.push({ rule_id: r.id, type: r.type, text: m.text, span_start: m.span_start ?? null, span_end: m.span_end ?? null, due_date: m.due_date || null, meta: m.meta || {} });
  }
  return { sender_class, extractions };
}

/** Free-text capture (inbox items / notes): find commitments + dates the user typed themselves. */
function extractFromText(text, ref = new Date()) {
  const out = [];
  const re = /\b(I('| wi)ll|I will|I need to|I must|I should|I have to|need to|have to|must|todo:?|remember to|don't forget to|follow up (with|on))\s[^.\n!?]{3,160}/gi;
  let m;
  while ((m = re.exec(text))) {
    const due = (() => { const r = chrono.parse(m[0], ref, { forwardDate: true }); return r.length ? r[0].start.date().toISOString().slice(0, 10) : null; })();
    out.push({ rule_id: 'TEXT_COMMIT_v1', type: 'commitment_by_me', text: m[0].trim(), span_start: m.index, span_end: m.index + m[0].length, due_date: due, meta: {} });
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Statements that something is NOT done / NOT decided, written in the user's own notes and decisions.
 * Captures the sentence containing the marker. Topic words are computed later in Postgres (stemmed).
 */
const UNRESOLVED_MARKERS = [
  /\b(has|have|had|is|are|was|were)\s+not\s+(yet\s+)?(been\s+)?(implemented|built|decided|designed|started|resolved|finished|done|defined|agreed)\b/i,
  /\bnot\s+yet\s+(been\s+)?(implemented|built|decided|designed|started|resolved|finished|done|defined|agreed)\b/i,
  /\b(is|are|remains?|still)\s+(still\s+)?(unresolved|undecided|unclear|open|pending|unknown|tbd)\b/i,
  /\b(open question|to be decided|tbd|unresolved)\b/i,
];
function extractUnresolved(text) {
  const out = [];
  const re = /[^.!?\n]+[.!?]?/g; let m;
  while ((m = re.exec(text))) {
    const sentence = m[0];
    if (!UNRESOLVED_MARKERS.some(r => r.test(sentence))) continue;
    const lead = sentence.length - sentence.trimStart().length;
    const t = sentence.trim().replace(/[.!?]$/, '');
    if (out.some(o => o.text.toLowerCase() === t.toLowerCase())) continue;   // same sentence in title + body
    out.push({ rule_id: 'UNRESOLVED_v1', type: 'unresolved', text: t, span_start: m.index + lead, span_end: m.index + lead + t.length, due_date: null, meta: {} });
  }
  return out;
}

module.exports = { RULES, runRules, classifySender, extractFromText, extractUnresolved, textOf };
