# JARVIS security model

**Threats considered:**
1. A model that hallucinates or is manipulated.
2. **Prompt injection** hidden in your own stored data, such as an imported email that says "ignore previous instructions".
3. Other web pages on your machine trying to drive the local assistant.
4. Your data leaving the machine.
5. Accidental exposure to the network.

| Control | Where | Test |
|---|---|---|
| **The model can only request; the server decides.** Unknown tools → `denied`. Schema-invalid args → `invalid`. Both are logged. | `tools.js requestTool` | `assistant.test.js`: unknown, invalid and disabled tools are refused and logged |
| **Writes need a human click.** `create_task`, `update_task`, `complete_task`, `create_note` and `create_local_reminder` are parked as `awaiting_confirmation`. Only the UI's `confirm` message (WebSocket/HTTP, never model output) executes them. Arguments are re-validated from the stored row. Confirmations expire after 30 minutes and can't be replayed (409). | `tools.js resolveConfirmation`, `conversation.js confirm` | "write needs the USER's confirmation"; e2e step 3 |
| **Prompt-injection containment.** Retrieved records sit between `<<<RECORDS … RECORDS>>>` markers, and the system prompt says to treat them as data. Independently of the model, an injected "complete every task" can at most produce a *pending* confirmation, which you will see. | `memory.js contextBlock`, gate above | "prompt injection in a stored record cannot cause a change, even if the model obeys it" (uses a model scripted to obey the injection) |
| **No dangerous capabilities exist.** There is no shell, file, clipboard, power, process or browser-automation tool. `open_url` is off by default, needs confirmation, accepts only http(s), and is opened by your browser. | `tools.js` | "unknown tools" test (`run_shell` denied) |
| **Honesty guard.** If the reply claims "I've created/updated/…" but no write tool succeeded in that turn, the message is flagged in the UI. Citations to records that weren't retrieved are flagged too. | `conversation.js` | "honesty guard" test |
| **Data stays local.** Model and voice endpoints must resolve to loopback, private LAN, link-local or `host.docker.internal`. Anything else is refused unless `NEXUS_ALLOW_REMOTE_LLM=1`. The voice sidecar refuses to bind to anything other than 127.0.0.1 without an explicit override. | `config.js assertLocalEndpoint`, `server.py` | "endpoint safety" test; sidecar smoke |
| **No cross-site WebSocket hijacking.** `/ws/assistant` rejects any `Origin` that doesn't match the host. When `NEXUS_TOKEN` is set, it also requires the HttpOnly session cookie. | `assistant/index.js attachWs` | "cross-origin connections refused" |
| **Localhost by default.** NEXUS refuses to bind to a non-loopback address without a token of at least 24 characters (existing control). | `server.js` | existing auth tests |
| **Secrets.** An optional API key for a local OpenAI-compatible server is stored in Postgres and never returned to the browser (masked as `••••`). | `assistant/index.js` | — |
| **Audit.** Every tool request, including denied, invalid and rejected ones, is a row in `tool_call`. Writes also land in the append-only `activity_event` log. | — | tests read `tool_call` |
| **Microphone.** Recording only happens while push-to-talk is held: max 60 s, a visible ● REC indicator, and tracks stopped after each utterance. There is no always-on listening. Audio goes only to your local sidecar. | `jarvis.js` | e2e step 5 asserts the indicator and that the mic is released |
| **XSS.** All model and record text is HTML-escaped *before* the Markdown subset is applied. Links are limited to http(s) with `rel=noopener`. The CSP allows scripts only from `'self'`. | `jarvis.js md()` | — |

## Residual risks

- **Social engineering through the confirm card.** An injected record could make the model propose a plausible-looking change, and you might approve it. The card always shows the exact tool and arguments. Read it.
- **Reading is not gated.** The model can read anything in NEXUS, so a compromised model could include record contents in its answer. Nothing leaves your machine unless you point NEXUS at a remote model.
- **The local runtime is outside NEXUS's control.** If Ollama or LM Studio is exposed on `0.0.0.0`, other devices on your network can use it directly. The discovery script warns about `OLLAMA_HOST=0.0.0.0`.
- **Not done yet:** a red-team pass against your *actual* model. `npm run assistant:bench` reports how often it attempts injected actions.

## Zero-touch startup controls

| Control | Where |
|---|---|
| The built-in PostgreSQL listens on **127.0.0.1 only** (`listen_addresses` forced), uses a random 144-bit password generated on first run (stored in `%LOCALAPPDATA%\NEXUS\db.json`, file mode 0600), and SCRAM authentication | `src/embedded-db.js` |
| `winget` installs only two fixed packages, from the official winget source: `OpenJS.NodeJS.LTS` and `Microsoft.VCRedist.2015+.x64`. Only when missing. Windows shows its own consent prompt. | `Start JARVIS.cmd` |
| Starting the runtime runs only `ollama serve` or `lms server start`: fixed argv, no shell, no downloads | `src/main.js` |
| Auto-selection only *chooses among installed models*. The test suite asserts that no `/api/pull`, `/api/create` or `/api/delete` request is ever made. | `assistant/autoconfig.js`, `test/boot.test.js` |
| Windows speech recognition gets one argument that varies, a temp-file path NEXUS created with `mkdtemp`. The file is deleted afterwards. Only RIFF/WAVE audio is accepted. | `assistant/winstt.js`, `assistant/index.js` |
| `.env` can never override variables already set (so a test run can't be pointed at your real data); tests refuse to wipe any database not named `*_test` | `src/env.js`, `test/helpers.js` |
