# JARVIS on Windows

**Normal setup: double-click `Start JARVIS.cmd`.** `START_HERE.md` lists what it does automatically and the one-time prompts Windows may show. Everything below is for checking, tuning, or doing it by hand.

---

## How JARVIS finds and uses your model

On every start, `src/main.js` does the following:

1. Checks whether a runtime answers on its usual port: **Ollama** `127.0.0.1:11434`, **LM Studio** `:1234`, **llama.cpp** `:8080`.
2. If none answers, starts one that is installed: `ollama serve`, or `lms server start`. It never downloads or installs a runtime or a model.
3. Once the server is up, discovers the installed models and **chooses one**. The order of preference is:
   - a model already loaded in memory
   - one that supports tool calling (Ollama reports this per model)
   - the most recently installed

   Embedding-only models are never chosen. The reason is shown in Settings → Status.
4. **Self-tests** the model with two tool-calling questions (native first, then the text protocol if needed), a streaming check, and a grounding question. It saves the tool mode that works. This takes 10 s to 3 min, depending on model size and whether the model was already loaded.
5. If no runtime is running at all, JARVIS keeps checking every minute. **Start Ollama or LM Studio whenever you like and JARVIS connects by itself.**

To change model, open ⚙ Settings → Load installed models → pick one → Save. The new model is self-tested automatically.

### Context window (handled automatically)

JARVIS sends about 3,000 tokens of instructions, tool definitions and your records on every turn, plus the conversation.

- **Ollama:** JARVIS sets `num_ctx` explicitly on every request, to your model's maximum capped at 8,192 tokens. Without this, Ollama's small default window silently drops the start of the prompt. The value stays the same between requests, so Ollama doesn't reload the model.
- **LM Studio / llama.cpp:** the window is fixed when the model is loaded. JARVIS reads it where the server reports it (llama.cpp `/props`, LM Studio `/api/v0`). Otherwise it assumes 4,096 tokens.
- **Long conversations:** older exchanges are left out first; the rules and your records are never cut. If a server still reports overflow, the error says what to change. For more room, load the model with a larger context (LM Studio: model settings → Context Length) and enter that number in Settings → Context window.

### Reasoning models (Qwen3, DeepSeek-R1, gpt-oss…)

Their "thinking" is never shown, stored or spoken. While it happens, the core shows **THINKING · Reasoning… N characters**. To get faster replies, turn Settings → Reasoning off.

## Voice

| | Default (no install) | Best quality (optional) |
|---|---|---|
| Speech-to-text | **Windows speech recognition**, offline. Its accuracy is basic, best with clear English. | **faster-whisper** sidecar |
| Voice output | **Windows voices**, offline. Only voices marked local are used. | **Kokoro** or **Piper** sidecar |

On Windows, JARVIS runs a **voice self-test** at startup: it speaks a phrase with a Windows voice into a file, then recognises it. The result is in Settings → Status. If it says *no recognizer installed*, add a speech language in Windows Settings → Time & language → Speech, or set up the sidecar.

### Optional: the high-quality voice sidecar

You need Python 3.10–3.12. This is a one-time setup, and these are the only steps in this guide that download a model, which is why they're opt-in. In the `nexus\voice-sidecar` folder:

```powershell
py -3.12 -m venv .venv
```

```powershell
.venv\Scripts\pip install -r requirements.txt
```

```powershell
$env:NEXUS_ALLOW_MODEL_DOWNLOAD="1"; .venv\Scripts\python server.py
```

The last command downloads the `base.en` Whisper model (~145 MB) once.

Once `.venv` exists, `Start JARVIS.cmd` starts the sidecar automatically and JARVIS switches to it. For Kokoro voices, set `NEXUS_KOKORO_MODEL` and `NEXUS_KOKORO_VOICES` to the downloaded `kokoro-v1.0.onnx` and `voices-v1.0.bin` files. For Piper (GPL-3.0, run as a separate program), set `NEXUS_TTS_ENGINE=piper`, `NEXUS_PIPER_EXE` and `NEXUS_PIPER_MODEL`. NVIDIA GPU: `NEXUS_STT_DEVICE=cuda`.

**Wake word** ("hey jarvis") is not implemented yet. Push-to-talk is the only voice input. See JARVIS_ARCHITECTURE.md → Roadmap.

## Checking your machine (optional, read-only)

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\discover.ps1
```

This lists runtimes, installed models (with tool support), what is loaded in VRAM, GPU/VRAM, CPU and RAM, and runs one streaming check. It writes `jarvis-discovery.json`.

For a longer measurement than the startup self-test, run:

```powershell
npm run assistant:bench
```

## Using your own PostgreSQL instead of the built-in one

Set `DATABASE_URL` in `.env` (copy `.env.example`). NEXUS then uses that server and the built-in one never starts. Migrations still run automatically.

## If NEXUS runs in Docker

Inside a container, `127.0.0.1` is the container. NEXUS detects Docker and probes `host.docker.internal` instead. If your runtime only listens on the Windows host's loopback and that isn't reachable, the simplest fix is to run NEXUS natively with `Start JARVIS.cmd`.

## Troubleshooting

| Symptom | What to do |
|---|---|
| Status: "No local model runtime is answering yet" | Start Ollama or LM Studio. JARVIS connects within a minute, with no restart. |
| Status: model ✗ "not installed on this runtime" | The model was removed. Settings → **Pick my model automatically**. |
| Self-test: "did not answer within 3 minutes" | The model is probably too large for this PC's RAM/VRAM. Pick a smaller installed model in Settings. |
| Self-test: tool calling "off" | The model can't call tools reliably. JARVIS still answers from your records, but can't propose changes. A model with tool support (shown as "tools ✓" in the model list) fixes this. |
| Answer flagged "context window was full" | Load the model with a larger context and enter it in Settings → Context window. |
| "NEXUS could not start: Cannot connect to the database" with `DATABASE_URL` set | Fix the URL, or remove it to use the built-in database. |
| "could not create listen socket" / built-in database on a blocked port | Fixed: NEXUS now uses ports below Windows' reserved range (15432 first) and tries the next one if a port is refused. To force one, set `NEXUS_DB_PORTS=15500` in `.env`. |
| Built-in database won't start | Install the Microsoft Visual C++ Redistributable (x64) — the launcher normally does this — then start again. Data is in `%LOCALAPPDATA%\NEXUS\pgdata`. |
| 🎙 shows "Windows ✗" | Settings → Status shows the voice self-test error. Add a Windows speech language, or set up the sidecar. |
| "Microphone permission denied" | Click the lock icon in the address bar → Microphone → Allow. |
| Port 3000 already in use | Set `PORT=3001` in `.env`. |
