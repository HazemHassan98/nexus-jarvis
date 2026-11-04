// Stand-in for `powershell.exe -File scripts/windows/stt.ps1` in tests (the real script needs Windows).
// Validates what the real recognizer would receive (a 16 kHz mono PCM WAV) and answers in the same JSON shape.
const fs = require('fs');
const args = process.argv.slice(2);
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
if (!args.includes('-NoProfile') || !args.includes('-File') || !/stt\.ps1$/.test(args[args.indexOf('-File') + 1] || '')) { out({ error: `unexpected argv: ${args.join(' ')}` }); process.exit(0); }
if (args.includes('-SelfTest')) { out({ text: 'what are my priorities today', confidence: 0.91, culture: 'en-US', engine: 'windows-sapi', expected: 'what are my priorities today', ok: true }); process.exit(0); }
const wav = args[args.indexOf('-Wav') + 1];
const b = fs.readFileSync(wav);
const fmt = { riff: b.toString('ascii', 0, 4), wave: b.toString('ascii', 8, 12), pcm: b.readUInt16LE(20), channels: b.readUInt16LE(22), rate: b.readUInt32LE(24), bits: b.readUInt16LE(34) };
if (process.env.FAKE_WINSTT_MODE === 'error') { out({ error: 'No Windows speech recognizer is installed.' }); process.exit(0); }
if (fmt.riff !== 'RIFF' || fmt.wave !== 'WAVE' || fmt.pcm !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16) { out({ error: `bad audio format ${JSON.stringify(fmt)}` }); process.exit(0); }
fs.writeFileSync(process.env.FAKE_WINSTT_LOG || '/dev/null', JSON.stringify({ bytes: b.length, ...fmt }));
out({ text: 'What are my priorities today', confidence: 0.88, culture: 'en-US', engine: 'windows-sapi' });
