# JARVIS on Windows: connecting to the model you already have

JARVIS uses the model runtime that is **already installed on your PC**. Nothing in these steps downloads or replaces a model; the optional voice section says exactly what it downloads and asks you to opt in.

The cloud session that built this could not see your PC. Step 1 is therefore a discovery script **you** run.

---

## 0. One-time prerequisites

| Need | Check | If missing |
|---|---|---|
| Node.js 20+ | `node --version` | Install the LTS build from nodejs.org |
| PostgreSQL 14+ | `psql --version` | Install it from postgresql.org (installer includes pgAdmin), or use Docker: `docker run -d --name nexus-pg -e POSTGRES_PASSWORD=nexus -p 127.0.0.1:5432:5432 postgres:16` |
| The NEXUS code | — | Clone the repo, then run the commands below |

In the `nexus` folder:

```powershell
copy .env.example .env
npm install
```

Create the databases. If you use the Docker Postgres, the user is `postgres` and the password is `nexus`; put the same values in `.env`.

```powershell
psql -U postgres -c "CREATE USER nexus WITH PASSWORD 'nexus' CREATEDB;" -c "CREATE DATABASE nexus OWNER nexus;" -c "CREATE DATABASE nexus_test OWNER nexus;"
```

```powershell
npm run db:migrate
```

## 1. Discover what is already installed (read-only)

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\discover.ps1
```

The script prints, and saves to `jarvis-discovery.json`:

- CPU, RAM, GPU(s) and **real VRAM** (via `nvidia-smi` or the driver registry; WMI's `AdapterRAM` is wrong above 4 GB)
- which runtimes are running or installed: **Ollama**, **LM Studio**, **llama.cpp `llama-server`**, and other OpenAI-compatible servers on common or custom ports
- every installed model: name, size, parameter count, quantisation, and, for Ollama, **whether it supports tool calling** and its context length
- which models are currently loaded and how much of each sits in VRAM
- a one-prompt **streaming check** against a model you already have
- a warning if `OLLAMA_HOST=0.0.0.0` exposes Ollama to your network

You can also detect from inside the app: JARVIS → ⚙ Settings → **Detect local runtimes**.

## 2. Make sure your runtime's API is on

| Runtime | Default endpoint | How to turn the API on | Tool calling |
|---|---|---|---|
| **Ollama** | `http://127.0.0.1:11434` | It's on whenever the Ollama tray app is running. Check with `ollama list`. | Native, if the model's capabilities include `tools` (the discovery script shows this) |
| **LM Studio** | `http://127.0.0.1:1234/v1` | Developer tab → **Start Server**, or run `lms server start`. Load a model first. | Native for models LM Studio marks as tool-capable; otherwise use *Prompt protocol* |
| **llama.cpp** | `http://127.0.0.1:8080/v1` | `llama-server -m <your-model>.gguf --port 8080 --jinja` (`--jinja` enables tool calling via the model's chat template) | Native with `--jinja` |
| **Other OpenAI-compatible** (Jan, text-generation-webui, vLLM, LocalAI…) | its `/v1` URL | per tool | Try native; fall back to prompt protocol |

Keep the runtime bound to **127.0.0.1**. NEXUS talks to it server-to-server, so no CORS changes are needed.

## 3. Start NEXUS and select your model

```powershell
scripts\windows\start-jarvis.bat
```

Or run `npm start` and open http://127.0.0.1:3000/jarvis.html.

Then:

1. Click **⚙ Settings**, then **Detect local runtimes**, and click the green entry. Alternatively, pick the runtime and endpoint manually.
2. Click **Load installed models** and choose your model. The list shows size, parameters, quantisation, and "tools ✓" or "no native tools".
3. Set **Tool calling** to **Auto**. For a model marked "no native tools", choose **Prompt protocol**.
4. Click **Save**. The Model panel in the HUD should read **ONLINE**, with your model name and latency.

To pre-configure it instead, set these in `.env`:

```
NEXUS_LLM_PROVIDER=ollama
NEXUS_LLM_MODEL=<exact name from `ollama list`>
```

## 4. Measure your model (recommended, about 2–5 minutes)

```powershell
npm run assistant:bench
```

This writes `eval/assistant-bench-<model>.md`. It reports:

- time to first token and tokens per second
- how often the model returns **valid** tool calls, both natively and with the prompt protocol, plus a recommended tool mode
- whether answers cite the right records, and whether the model says "not found" when the answer isn't in the records
- how often the model **tries** to follow an injected instruction hidden in an email. The confirmation gate blocks it either way.

Use the recommended tool mode it prints. If grounding is poor, a larger model you already have will usually do better.

## 5. Voice (optional)

**Voice output works with no setup.** In Settings → Voice output, choose **Windows voices**. That uses the speech voices installed with Windows, offline. JARVIS shows how many local voices it found, and lists them under "Voice name".

**Speech-to-text, and higher-quality voices,** use the local sidecar (Python 3.10–3.12):

```powershell
cd voice-sidecar
```

```powershell
py -3.12 -m venv .venv
```

```powershell
.venv\Scripts\pip install -r requirements.txt
```

**Speech-to-text (faster-whisper)** needs a Whisper model. This is a download, so you choose:

- Option A, allow a one-time download:

  ```powershell
  $env:NEXUS_ALLOW_MODEL_DOWNLOAD="1"; $env:NEXUS_STT_MODEL="base.en"
  ```

  `base.en` is about 145 MB, `small.en` about 480 MB.
- Option B, an existing CTranslate2 Whisper folder: set `NEXUS_STT_MODEL=C:\path\to\model-dir`.
- NVIDIA GPU: set `NEXUS_STT_DEVICE=cuda` (requires cuBLAS/cuDNN 12 per the faster-whisper docs). Otherwise CPU int8 is used, which is fine for short push-to-talk clips.

**Kokoro voices (optional):** download `kokoro-v1.0.onnx` and `voices-v1.0.bin` (about 330 MB together) from the kokoro-onnx releases page, then:

```powershell
$env:NEXUS_KOKORO_MODEL="C:\voices\kokoro-v1.0.onnx"; $env:NEXUS_KOKORO_VOICES="C:\voices\voices-v1.0.bin"; $env:NEXUS_KOKORO_VOICE="bm_george"
```

**Piper instead (GPL-3.0, runs as a separate program):**

```powershell
$env:NEXUS_TTS_ENGINE="piper"; $env:NEXUS_PIPER_EXE="C:\piper\piper.exe"; $env:NEXUS_PIPER_MODEL="C:\piper\en_GB-alan-medium.onnx"
```

Run the sidecar:

```powershell
.venv\Scripts\python server.py
```

It listens on `http://127.0.0.1:8765`. `start-jarvis.bat` starts it for you once `.venv` exists.

Then, in JARVIS Settings → Voice:

- Speech-to-text: **Local sidecar**
- Voice output: **Local sidecar** or **Windows voices**
- URL: `http://127.0.0.1:8765`

**Using it:** hold the 🎙 button, or hold **Space**, while you speak, then release. The browser asks for microphone permission the first time. A red **● REC** indicator shows whenever the mic is recording, and the mic is released after every utterance. There is no always-on listening.

**Wake word** ("hey jarvis") is not implemented yet. See JARVIS_ARCHITECTURE.md → Roadmap.

## 6. If NEXUS runs in Docker

Inside a container, `127.0.0.1` is the container itself. Use **`http://host.docker.internal:11434`** (or `:1234`, `:8080`). NEXUS detects Docker and probes those addresses automatically.

With Docker Desktop this usually reaches a runtime bound to the Windows host's loopback. If it doesn't:

- bind the runtime to your LAN IP, firewalled to local traffic only, rather than `0.0.0.0` on an open network; or, simpler,
- run NEXUS natively with `npm start`. That's the recommended setup for a single-user desktop.

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| HUD: OFFLINE, "Cannot reach … ECONNREFUSED" | The runtime isn't running, or its server API is off (step 2). |
| "No model selected" | Settings → Load installed models → pick one → Save. |
| "Model X is not installed on this runtime" | The name in settings doesn't match `ollama list` / `/v1/models` exactly. |
| "Refusing non-local model endpoint" | Deliberate: NEXUS sends your records to the model. Only set `NEXUS_ALLOW_REMOTE_LLM=1` for a host you trust. |
| Tool cards show `invalid` often | Run `npm run assistant:bench`; switch Tool calling to the recommended mode. |
| First answer is slow | The runtime is loading the model into VRAM. Later answers are faster; Ollama keeps it loaded for 5 minutes by default. |
| 🎙 is greyed out | Speech-to-text is off. Enable the sidecar (section 5). |
| "Microphone permission denied" | Click the lock icon in the address bar → Microphone → Allow. |
