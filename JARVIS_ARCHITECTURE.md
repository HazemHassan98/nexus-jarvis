# JARVIS architecture

JARVIS is a new layer on top of NEXUS. NEXUS stays the main application and the single source of truth. JARVIS adds a conversational interface, a model adapter and a gated tool layer. Everything runs on your machine.

```
 Browser: /jarvis.html (vanilla JS, canvas core)                     Browser: / (NEXUS app, unchanged)
   │  WebSocket /ws/assistant  (send · interrupt · confirm · live events)     ▲ citation deep links /#/?open=type:id
   │  HTTP /api/assistant/*, /api/voice/*, /api/notifications
   ▼
 NEXUS server (Node/Express, same process)
   ├─ src/assistant/conversation.js   turn loop: retrieve → stream → tool rounds (≤4) → persist; emits real states
   ├─ src/assistant/memory.js         retrieval: lexical search + intent-routed views (briefing, unresolved, decisions, due, radar)
   ├─ src/assistant/tools.js          registry: zod schemas, access levels, timeouts, audit log, confirmation gate
   ├─ src/assistant/providers.js      adapters: Ollama (native), OpenAI-compatible (LM Studio, llama.cpp, others), Mock
   ├─ src/assistant/config.js         settings in Postgres, local-endpoint guard, runtime discovery, Docker host mapping
   ├─ src/assistant/persona.js        configurable name/style + fixed operating rules
   ├─ src/assistant/index.js          routes, WebSocket (origin + token checks), HUD, notifications, scheduler, voice proxy
   └─ NEXUS services / radar / briefing (existing)  ── PostgreSQL
         │ HTTP (127.0.0.1)                              │ HTTP (127.0.0.1)
         ▼                                               ▼
 Your model runtime (Ollama / LM Studio / llama.cpp)   voice-sidecar/server.py (optional, Python)
                                                         faster-whisper STT · Kokoro (ONNX) or Piper (separate exe) TTS
```

## Key decisions

| Decision | Why |
|---|---|
| **One Node process, no new framework** | The orchestration is a bounded loop (retrieve, at most 4 tool rounds, answer). LangGraph would add a Python runtime and a framework without changing the behaviour. |
| **Two adapter families cover four runtimes** | LM Studio, llama.cpp `llama-server`, Jan, vLLM and LocalAI all speak OpenAI `/v1/chat/completions` over SSE. Ollama's native `/api/chat` (NDJSON) exposes richer metadata: `/api/show` capabilities (tool support), `/api/ps` (VRAM residency), and eval timings. |
| **Tool support is detected, not assumed** | Ollama reports `capabilities: ["tools"]`; OpenAI-compatible servers don't advertise it. "Auto" uses native tool calling, and switches to a strict text protocol (```` ```tool {json}``` ````) for models without it. `npm run assistant:bench` measures which mode works for *your* model. |
| **Retrieval before generation** | The model's context window is not memory. Each turn retrieves a small, numbered set of real records (lexical search plus intent views). The model must cite them as `[n]`, and the server checks that each `[n]` exists. Conversations are persisted in Postgres, not in the model. |
| **Server-side confirmation gate** | Write and external tools never run on the model's say-so. They're stored as `awaiting_confirmation`. Only a `confirm` message from the UI — something the model cannot produce — executes them, and the arguments are re-validated at that point. |
| **States come from real events** | The core animation is driven by server events (`processing`, `thinking`, `responding`, `executing`, `awaiting_confirmation`, `error`, `idle`) and browser audio events (`listening`, `transcribing`, `speaking`). Mic and voice amplitude come from Web Audio analysers on the actual signal. |
| **Voice in a separate local sidecar** | faster-whisper and Kokoro are Python. Keeping them in a separate 127.0.0.1 service keeps NEXUS in Node, makes voice optional, and keeps **Piper (GPL-3.0) a separate program** that is never linked. |
| **Browser TTS as the default voice** | On Windows, `speechSynthesis` uses installed SAPI/OneCore voices offline. JARVIS uses only voices with `localService: true`. Browser *speech recognition* (`webkitSpeechRecognition`) is **not** used, because Chrome sends that audio to Google. |

## Open-source evaluation

The licence and release data below came from PyPI on 2026-11-04. GitHub API access was not available in this session.

| Project | Licence | Latest release | Windows | Verdict |
|---|---|---|---|---|
| faster-whisper | MIT | 1.2.1 (2025-10-31) | Yes (CPU int8; CUDA with cuBLAS/cuDNN 12) | **Used** in the sidecar for STT |
| kokoro (PyTorch) | Apache-2.0 | 0.9.4 (2025-04) | Heavy (torch); Python <3.13 | Not used directly |
| kokoro-onnx | (check repo) | 0.6.1 (2026-08-19) | Yes, via onnxruntime CPU | **Used** for TTS: same Kokoro voices without PyTorch |
| piper-tts | **GPL-3.0-or-later** | 1.8.0 (2026-09-04) | Yes (exe) | **Optional**, as a separate executable via fixed argv and stdin only |
| openWakeWord | Apache-2.0 | 0.6.0 (**2024-02-11**) | Yes (onnx) | **Deferred**. Ships a "hey jarvis" model, but releases have stopped and it needs a continuous mic stream. |
| LangGraph | MIT | 1.2.19 | — | **Not needed**: no multi-agent graph or durable workflow is required |
| PanPenek/JarvisAi | not verified | — | — | **Not inspected**: GitHub was not reachable from this session. No code taken. |
| Home Assistant | Apache-2.0 | — | — | Out of scope until smart-home control is wanted |

## Data model (migration 003)

| Table | Holds |
|---|---|
| `assistant_setting` | Provider, model, tool mode, persona, voice and desktop flags. Edited in Settings. |
| `conversation` | Title, archived flag, created and updated timestamps |
| `message` | user/assistant/tool messages, with `citations` (the numbered records supplied that turn), `tool_calls`, `status` (streaming, complete, interrupted, error), `metrics` (ttft, duration, cited, invalid_citations, unverified_action_claim) and `source` (text or voice) |
| `tool_call` | **Every** tool request: name, args, access level, status (succeeded, failed, invalid, denied, rejected, timeout, awaiting_confirmation), result or error, who confirmed, duration |
| `notification` | Reminders and radar alerts; `dedupe_key` stops scheduled runs repeating an alert |

## Tools

| Tool | Access | Notes |
|---|---|---|
| search_knowledge, get_project, list_tasks, search_decisions, get_recommendations, get_unresolved, generate_daily_briefing, get_system_status | read | Run immediately with a 3–15 s timeout. `generate_daily_briefing` writes only a derived snapshot. |
| create_task, update_task, complete_task, create_note, create_local_reminder | **write** | Always need your click: **Allow once** |
| open_url | external | Off unless "Desktop tools" is enabled. Needs confirmation. Opened by *your browser*, never by the server. |

Deliberately absent: shell, file system, clipboard, power, process control, browser automation and `open_application`. `list_allowed_applications` and `open_application` are designed (an allowlist of executable paths in settings, plus confirmation, launched with fixed argv) but **not implemented**. See the roadmap.

## Proactive intelligence

- The Radar and Briefing are exposed as tools and are also routed into retrieval automatically: "what should I focus on" pulls in briefing priorities and P1/P2 radar items.
- `NEXUS_RADAR_EVERY_MIN=60` runs the radar on a schedule and raises **notifications** for open P1/P2 recommendations (deduplicated). This is **off by default**.
- Due reminders are pushed to open JARVIS windows every 30 s. There is no OS-level notification; that's on the roadmap.
- JARVIS never changes records on its own. Every change goes through the confirmation gate.

## Degradation

| Failure | Behaviour |
|---|---|
| Model offline or not installed | The HUD shows **OFFLINE** with the exact reason. The core turns red. Your message is saved, and the reply is a clear error, not an invented answer. The health check every 20 s recovers automatically. |
| Stream breaks mid-answer | The partial answer is saved with status `error`. Errored turns are not replayed to the model as if they were answers. |
| Interrupt | The provider stream is aborted. The partial answer is saved as `interrupted`. |
| Voice sidecar down | Push-to-talk shows the error. Text chat is unaffected. TTS falls back to silent. |
| Database down | API returns 500; the WebSocket stays up and the UI shows the error. |

## Roadmap

1. **Wake word.** Optional and off by default. The browser streams 16 kHz PCM to a sidecar `/wake` WebSocket running openWakeWord's `hey_jarvis`, while a visible "wake listening" indicator is shown. It would then hand over to the existing push-to-talk pipeline.
2. **Allowlisted applications.** A user-maintained list of executable paths, each launch confirmed, with fixed argv.
3. **Streaming TTS.** Sentence-level is implemented now; chunked audio streaming from Kokoro would lower time to first audio.
4. **Semantic retrieval.** Embeddings from the same local runtime (`/api/embed` in Ollama), stored in pgvector, used *in addition to* lexical search and evaluated with the existing intelligence tests.
5. **OS notifications** via a small tray helper.
