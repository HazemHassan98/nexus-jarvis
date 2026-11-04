# Architecture

```
Browser (vanilla JS SPA, no build)  ──HTTP/JSON──►  Express API (src/server.js)
   public/index.html, app.js, styles.css               │ zod validation · auth · error mapping
                                                       ▼
                                            Domain services (src/services.js)
                                              │ every mutation = 1 transaction + activity_event
                     ┌────────────────────────┼─────────────────────────────┐
                     ▼                        ▼                             ▼
          Rules (src/intel/rules.js)   Radar (src/intel/radar.js)   Briefing (src/intel/briefing.js)
          pure fns: record → spans     SQL rules over stored state   deterministic selection + reasons
                     │                        │                             │
                     └──────────────► PostgreSQL (db/migrations) ◄──────────┘
                                       FTS (tsvector/GIN) · pg_trgm · append-only audit trigger
          Optional: src/intel/ai.js — provider interface (none | anthropic), off by default
          Offline:  scripts/import.js · scripts/eval.js · scripts/backtest.js · scripts/migrate.js
```

## Decisions

- **Postgres from day one, plain SQL migrations.** Postgres was available locally. Full-text search, trigram similarity, CHECK constraints and triggers do work that would otherwise need a search engine and application code. `scripts/migrate.js` is about 40 lines; there's no ORM to learn and nothing hidden.
- **One data model for every module.** Command Center, Briefing, Radar and Graph are read models over the same tables. No module owns separate state.
- **Source → extraction → task is a three-step chain, and each step is a row.** `source_record` is immutable raw input. `extraction` is a rule's *proposal*, with `rule_id` and a character span. `task` is created only when you accept a proposal, and it carries `origin_source_id` plus a `derived_from` relationship. So every task can answer "where did this come from, and which rule found it?"
- **Audit log, not full event sourcing.** `activity_event` is written in the same transaction as every state change, and a trigger forbids `UPDATE` and `DELETE` on it. Current state lives in normal tables. That's enough for history and for log-derived rules (for example `REPEATED_DEFERRAL` reads due-date changes from the log) without the complexity of projections. Rebuilding state from events is not supported (see ROADMAP).
- **Recommendations are idempotent.** Their fingerprint is `rule_id:key`. Re-running the radar updates the text and evidence, keeps dismissed and accepted items as they were, wakes snoozed items when their snooze expires, and marks items `resolved` when the condition no longer holds.
- **No vector database.** Related-record discovery uses explicit edges, project membership, and full-text OR queries over the record's own words. Suggestions are labelled "possibly related, not confirmed".
- **No frontend build.** About 600 lines of vanilla JS, with event delegation and no inline handlers. The CSP allows scripts from `'self'` only. All dynamic text passes through `esc()`.
- **Security.** By default the server is localhost-only. It refuses to bind publicly without a token of at least 24 characters, and compares tokens in constant time. The cookie is HttpOnly and SameSite=Strict. Security headers are set: CSP, nosniff, frame-deny and no-referrer. Every input is validated by zod, and database errors are mapped to 4xx responses without leaking internals.

## Intelligence pipeline

1. **Import** (`importRecords`). Normalize each record → `classifySender` → run every rule → insert `source_record` and the extractions, all in a single transaction. Records are deduplicated on `(source, external_id)`.
2. **Capture / notes.** `extractFromText` finds commitments you typed yourself ("I need to…", "I will…") and dates via chrono-node.
3. **Review.** You accept a proposal (it becomes a task linked to its source) or reject it (logged for eval).
4. **Radar.** 9 SQL rules run over the current state: overdue tasks, repeated deferral, stale project, decision awaiting, application with no response, unconverted request or commitment, automation noise, meeting series without notes, and priority conflicts.
5. **Briefing.** Reruns the radar, then scores candidates with visible reasons (overdue > near-due > untracked commitment or deadline > decision review > P1 radar item). It takes the top 3 and never pads.

## JARVIS layer

The conversational assistant runs in the same Node process. It's mounted by `src/assistant/index.js`: HTTP under `/api/assistant`, `/api/voice` and `/api/notifications`, plus a WebSocket at `/ws/assistant`. It reads and writes NEXUS only through the existing services, so every change it makes passes the same validation, transactions and audit log as a change you make in the UI. Design, tool registry, provider adapters and security controls are in **JARVIS_ARCHITECTURE.md** and **JARVIS_SECURITY.md**.

Configuration is read from the environment. `src/env.js` loads `.env` at startup, and variables already set in the shell always take precedence.
