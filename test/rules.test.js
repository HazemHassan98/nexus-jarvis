const test = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { runRules, classifySender, extractFromText } = require('../src/intel/rules');

const mail = (o) => ({ source: 'gmail', direction: 'in', sender: 'a@b.com', subject: '', body: '', ...o });

test('sender classification: automated senders vs humans', () => {
  for (const s of ['noreply@wise.com', 'no-reply@x.io', 'jobalerts-noreply@linkedin.com', 'store@t.shopifyemail.com', 'noreply-accounts@google.com', 'x@mail.beehiiv.com'])
    assert.equal(classifySender(mail({ sender: s })), 'automated', s);
  for (const s of ['colleague@bigcorp.com', 'jane@acme.com'])
    assert.equal(classifySender(mail({ sender: s })), 'human', s);
  assert.equal(classifySender(mail({ direction: 'out', sender: 'noreply@x.com' })), 'human', 'own sent mail is always human');
});

test('affirmative reply to a quoted request is a commitment; same word unquoted is not', () => {
  const yes = runRules(mail({ direction: 'out', subject: 'Re: idea', body: 'yala\n\nOn Mon wrote:\n> We need to review the config' }));
  assert.ok(yes.extractions.some(e => e.type === 'commitment_by_me' && e.text === 'yala'));
  const no = runRules(mail({ direction: 'out', subject: 'hello', body: 'yala' }));
  assert.ok(!no.extractions.some(e => e.type === 'commitment_by_me'));
});

test('explicit commitment ignores quoted text', () => {
  const r = runRules(mail({ direction: 'out', subject: 'Re: x', body: 'Thanks.\n\n> I will send it tomorrow' }));
  assert.ok(!r.extractions.some(e => e.type === 'commitment_by_me'), 'commitment inside quote must not count');
  const r2 = runRules(mail({ direction: 'out', subject: 'Re: x', body: "I'll send the migration plan by Friday" }));
  assert.ok(r2.extractions.some(e => e.type === 'commitment_by_me'));
});

test('request_to_me only fires for human inbound mail', () => {
  const body = 'We need to replicate the settings in a BigQuery table.';
  assert.ok(runRules(mail({ sender: 'boss@corp.com', body })).extractions.some(e => e.type === 'request_to_me'));
  assert.ok(!runRules(mail({ sender: 'newsletters-noreply@linkedin.com', body })).extractions.some(e => e.type === 'request_to_me'));
});

test('deadline parses a due date', () => {
  const r = runRules(mail({ sender: 'jobs-noreply@linkedin.com', subject: "Your job's expiring on Nov 6: Sr Data Engineer", occurred_at: '2026-11-01T00:00:00Z' }));
  const d = r.extractions.find(e => e.type === 'deadline');
  assert.ok(d); assert.match(d.due_date, /^\d{4}-11-06$/);
});

test('rejection and application ack', () => {
  assert.ok(runRules(mail({ sender: 'hiring@x.com', body: 'we regret to inform you that we will not be moving forward with your application.' })).extractions.some(e => e.type === 'rejection'));
  assert.ok(runRules(mail({ sender: 'careers@email.careers.microsoft.com', subject: 'Thank you for your interest in Microsoft' })).extractions.some(e => e.type === 'application_ack'));
});

test('property: every extraction span points at its own text', () => {
  fc.assert(fc.property(fc.string(), fc.string(), fc.boolean(), fc.constantFrom('a@b.com', 'noreply@x.com'), (subject, body, out, sender) => {
    const rec = mail({ subject, body: body + ' I will send the report tomorrow. we need to fix the build.', direction: out ? 'out' : 'in', sender });
    const full = `${rec.subject}\n${rec.body}`;
    for (const e of runRules(rec).extractions) {
      if (e.span_start == null) continue;
      assert.ok(e.span_start >= 0 && e.span_end <= full.length && e.span_start < e.span_end);
      assert.equal(full.slice(e.span_start, e.span_end).trim(), e.text);
    }
  }), { numRuns: 300 });
});

test('property: rules never throw on arbitrary input', () => {
  fc.assert(fc.property(fc.record({ subject: fc.option(fc.string()), body: fc.option(fc.string()), sender: fc.option(fc.string()), direction: fc.constantFrom('in', 'out'), source: fc.constantFrom('gmail', 'calendar', 'drive', 'manual') }), rec => {
    runRules(rec); extractFromText(`${rec.subject || ''} ${rec.body || ''}`);
  }), { numRuns: 500 });
});

test('free-text capture extracts commitments with dates', () => {
  const ex = extractFromText('Call with the vendor went fine. I need to send the pricing deck to the client by Friday.', new Date('2026-11-04T10:00:00Z'));
  assert.equal(ex.length, 1);
  assert.match(ex[0].text, /send the pricing deck/);
  assert.equal(ex[0].due_date, '2026-11-06');
});
