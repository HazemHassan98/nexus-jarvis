# JARVIS testing

**Bottom line.** Everything below ran in a Linux cloud container with no GPU, no microphone, no speakers, no Windows and no real model. It was tested against PostgreSQL 16 *and* the built-in PostgreSQL 18.4, with identical results. Section 2 lists exactly what has **not** run on real hardware. Every one of those paths has an automatic self-test on your PC, with results in JARVIS → ⚙ Settings → Status.

## 1. Automated tests (all passing, 2026-11-04)

`npm test`: **62/62**. `npm run test:e2e`: **3/3**. Both were run on PostgreSQL 16 and on the built-in PostgreSQL 18.4, and in **Cairo and Los Angeles time** (`npm run test:tz`; the browser tests emulate the same timezone). `npm test` also passes on a machine with **no database installed**: the test runner falls back to a throwaway built-in PostgreSQL. The test scripts work in cmd.exe, PowerShell and sh.

### Zero-touch startup: `test/boot.test.js`
Runs `node src/main.js` exactly as the launcher does: **no database configured, no model runtime running**.
- The built-in PostgreSQL is created on first start and migrated (001–003).
- With no runtime, the status says JARVIS is waiting. When a runtime starts **later, JARVIS connects by itself with no restart**.
- It chooses the tool-capable chat model, not the newer embedding model, and says why. It self-tests the model (native tool calls 2/2, streaming, cites records) and sends `num_ctx` on every request.
- **It never calls `/api/pull`, `/api/create` or `/api/delete`.** Nothing is downloaded, created or removed in your runtime.
- A real conversation works through the auto-configured model.
- A second launch while running just opens the running instance.
- After a restart, data is kept, the model isn't re-tested, and there's no "creating database" step.
- Model-choice rules: loaded > tool-capable > recent; embedding-only models are never chosen.

### Real-model readiness: `test/assistant.test.js` (27 tests)

| Requirement | How it was tested |
|---|---|
| Ollama / LM Studio / llama.cpp wire formats | Fake servers speaking each documented format: NDJSON `/api/chat`, SSE `/v1/chat/completions` with tool-call arguments split across chunks, `/api/show` capabilities, llama.cpp `/props` |
| **Context window** | `num_ctx` is sent and constant across turns, so Ollama doesn't reload the model. The budget is capped. Long histories are trimmed oldest-first, the rules and current question are never cut, no orphaned tool results are left. llama.cpp's loaded context is read from `/props`. Overflow errors give an actionable message. |
| **Reasoning models** | Ollama `thinking` field, OpenAI `reasoning_content`, and inline `<think>` (split across chunks, unterminated, or only a closing tag) are kept out of the answer, the stored history, the next prompt and the voice. `think` is sent only to models that report the capability; Settings → Reasoning off sends `think:false`. |
| Retrieval + citations | Answers come from retrieved records; citations resolve; "nothing found" instead of guessing |
| Tool security | Read tools run; write tools wait for **your** click; unknown, invalid and disabled tools are refused and logged; **confirmation ownership is checked before anything executes** |
| Prompt injection | A model scripted to *obey* an injected "complete every task" can only produce a pending confirmation |
| Honesty guard | Claimed actions without a tool result are flagged |
| Interrupt, offline, recovery | Partial answers are saved; the error state recovers by itself |
| WebSocket | Live state sequence; cross-origin connections refused |
| Voice plumbing | Sidecar STT/TTS contract; **Windows speech recognition**: WAV in, transcript out, non-WAV refused (415), recognizer errors explained, self-test result reported |
| HUD | Real counts; **CPU %** measured from per-core counters (works on Windows) |

### Calendar dates in your timezone: `test/dates.test.js`
The database driver used to turn due dates into "midnight local time", which serialised as the **previous day** anywhere east of UTC. In Cairo, a task due 1 Feb showed and autosaved as 31 Jan. "Today" was also the UTC day, so it was wrong for 2 to 3 hours after local midnight. The tests force Cairo and Los Angeles in child processes and check: midnight boundaries; DST; a due date surviving create → read → autosave unchanged; SQL `current_date`, the briefing date and the dashboard all agreeing on the local day. Run with the fix disabled, the test fails with `2030-01-31T22:00:00.000Z`.

### Browser (Chromium, fake microphone): `e2e/*.test.js`
- JARVIS states and streaming, a citation deep link opening NEXUS, the confirm card (nothing changes until "Allow once"), Stop, and push-to-talk. While recording, ● REC shows and the microphone is released afterwards. The browser converts the recording to **16 kHz mono 16-bit WAV**, as Windows' recognizer requires (asserted byte by byte). Sidecar voice output plays real audio; offline → error → recovery.
- The NEXUS definition-of-done flow and the daily-use UX flows still pass.

## 2. Not run on real hardware, and how each is covered on your PC

| Path | Why not here | Covered on your PC by |
|---|---|---|
| Your real model's behaviour | No access to your PC | **Automatic self-test** at first start: tool calling, streaming, grounding. See Status. |
| `Start JARVIS.cmd`, winget installs | No Windows here | Written for `cmd.exe`: ASCII only, CRLF line endings pinned by `.gitattributes`. The launcher only installs what's missing. |
| Built-in PostgreSQL on Windows | No Windows here | The same package and PostgreSQL version ran here on Linux (PG 18.4). The Windows build was inspected: it contains `postgres.exe`, `initdb.exe`, `pg_trgm` and `pgcrypto`, but **not** the MSVC runtime, so the launcher installs the VC++ runtime when it's missing. |
| Windows speech recognition (`stt.ps1`) | No Windows / PowerShell here | **Automatic loop-back self-test** at startup: a Windows voice speaks a phrase into a file, then it's recognised. Result in Status. The Node side is tested with a stand-in for PowerShell that validates the exact WAV and arguments. |
| Windows voices (`speechSynthesis`) | Headless Linux has no Windows voices | Status shows how many offline Windows voices were found |
| faster-whisper / Kokoro / Piper | Optional; need model downloads | `voice-sidecar/server.py` compiles, starts, reports health, and fails safely without engines |
| `discover.ps1` | No PowerShell here | Optional diagnostic. ASCII + BOM so Windows PowerShell 5.1 parses it correctly. |
| Starting Ollama / LM Studio for you | Neither is installed here | Uses only `ollama serve` / `lms server start`. If it can't, JARVIS waits and connects as soon as you start the app yourself (tested). |

## 3. If you want to double-check (optional)

1. Double-click `Start JARVIS.cmd`, wait for JARVIS to open, then check ⚙ Settings → **Status**. Every line should be green.
2. Ask "What should I focus on next?". The answer should cite records, and the citation chips should open them in NEXUS.
3. Ask "Add a task to …". A confirm card must appear, and nothing should change until you click **Allow once**.
4. Hold **Space**, say "What are my priorities today?", and release.
