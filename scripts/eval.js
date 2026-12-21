// Scores rules against eval/private/golden.jsonl (hand labels). Writes eval/report.md (aggregate only, no message content).
// Fails (exit 1) if commitment-like precision < EVAL_MIN_PRECISION (default 0.85) on types with >=1 prediction.
const fs = require('fs'), path = require('path');
const { runRules } = require('../src/intel/rules');
const root = path.join(__dirname, '..');
const corpusP = process.env.CORPUS || path.join(root, 'data/private/corpus.jsonl');
const goldP = process.env.GOLDEN || path.join(root, 'eval/private/golden.jsonl');
if (!fs.existsSync(corpusP) || !fs.existsSync(goldP)) { console.error('No private corpus/golden set found. See TESTING.md.'); process.exit(2); }
const rd = p => fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const corpus = rd(corpusP), gold = new Map(rd(goldP).map(g => [g.id, g]));
const types = ['request_to_me','commitment_by_me','application_sent','application_ack','rejection','interview','meeting','deadline','open_issue'];
const stat = Object.fromEntries(types.map(t => [t, { tp: 0, fp: 0, fn: 0, fps: [], fns: [] }]));
let clsOk = 0, clsN = 0; const clsErr = [];
for (const rec of corpus) {
  const g = gold.get(rec.id); if (!g) continue;
  const { sender_class, extractions } = runRules(rec);
  clsN++; if (sender_class === g.sender_class) clsOk++; else clsErr.push(`${rec.id} gold=${g.sender_class} got=${sender_class}`);
  const predicted = new Set(extractions.map(e => e.type));
  for (const t of types) {
    const p = predicted.has(t), a = g.type === t;
    if (p && a) stat[t].tp++; else if (p) { stat[t].fp++; stat[t].fps.push(rec.id); } else if (a) { stat[t].fn++; stat[t].fns.push(rec.id); }
  }
}
const f = x => (x === null ? '—' : x.toFixed(2));
let md = `# Extraction eval\n\nCorpus: ${corpus.length} records (${new Date().toISOString().slice(0,10)}). Labels: hand-labeled by the builder, **not yet confirmed by the owner**.\n\n` +
  `> Caveat: rules were written after reading this same sample, so these are *training-set* numbers. They show the rules do what they claim on the data they came from; they do not show generalization. Hold-out set: see ROADMAP.\n\n` +
  `Sender classification (human vs automated): ${clsOk}/${clsN} = ${f(clsOk/clsN)}\n\n| type | support | TP | FP | FN | precision | recall |\n|---|---|---|---|---|---|---|\n`;
let fail = false;
for (const t of types) {
  const s = stat[t], P = s.tp + s.fp ? s.tp / (s.tp + s.fp) : null, R = s.tp + s.fn ? s.tp / (s.tp + s.fn) : null;
  md += `| ${t} | ${s.tp + s.fn} | ${s.tp} | ${s.fp} | ${s.fn} | ${f(P)} | ${f(R)} |\n`;
  const min = Number(process.env.EVAL_MIN_PRECISION || 0.85);
  if (P !== null && P < min) fail = true;
}
md += `\nErrors (record ids only):\n\n` + types.flatMap(t => [...stat[t].fps.map(i => `- FP ${t}: ${i}`), ...stat[t].fns.map(i => `- FN ${t}: ${i}`)]).concat(clsErr.map(e => `- sender_class: ${e}`)).join('\n') + '\n';
fs.writeFileSync(path.join(root, 'eval/report.md'), md);
console.log(md);
if (fail) { console.error('FAIL: a rule is below the precision threshold'); process.exit(1); }
