# NEXUS

NEXUS is a personal intelligence operating system. It is built around one loop: **capture → extract → commit → surface → close**. Everything you capture, plus whatever you import from your mail and calendar, becomes searchable, linkable records. Deterministic rules then propose tasks, each tied to the exact words they came from. The Opportunity Radar and the Daily Briefing only report what those stored records support, and every claim links back to its evidence.

All features work without AI credentials. An optional AI provider can be plugged in behind the same interface as the rules, and it gets scored by the same eval harness (`src/intel/ai.js`).

## JARVIS mode

`/jarvis.html` is a voice-enabled assistant that uses **the local model already on your PC** (Ollama, LM Studio, llama.cpp or any OpenAI-compatible server) and treats NEXUS as its memory:

- answers cite your records
- changes need your click
- push-to-talk voice through a local sidecar

Start with **START_HERE.md** (one double-click). Details: JARVIS_SETUP_WINDOWS.md, JARVIS_ARCHITECTURE.md, JARVIS_SECURITY.md, JARVIS_TESTING.md.

## Run it

**Windows:** double-click **`Start JARVIS.cmd`**. See `START_HERE.md`. It installs what's missing, starts a built-in database, connects to the model runtime you already have, self-tests it, and opens JARVIS.

**Any OS:** `npm install`, then `npm start`. You need Node 20.12+. No PostgreSQL install is needed: a built-in one is used unless `DATABASE_URL` is set.

```bash
npm install
```

```bash
npm start            # http://127.0.0.1:3000  (JARVIS at /jarvis.html)
```

Bring in your own data (optional). Export records to JSONL, one per line: `{id:"gmail:<msgid>", source:"gmail|calendar|drive|manual", sender, subject, body, date, direction:"in|out", meta:{to:[...]}}`. Then run:

```bash
npm run import -- path/to/corpus.jsonl   # idempotent; runs rules + radar
```

**Security.** By default the server binds only to `127.0.0.1` with no authentication. If you set `HOST` to anything else, the server **refuses to start** unless `NEXUS_TOKEN` (at least 24 characters) is set. With a token set, every `/api` call requires it, either as a bearer header or via the HttpOnly cookie that the sign-in screen sets. For HTTPS deployments, set `COOKIE_SECURE=1`.

## Use it

| Shortcut | Action |
|---|---|
| `C` | Quick capture: `Enter` saves, `⌘Enter` saves as a task. Syntax: `task:`/`note:`/`decision:`/`project:`, `@Project`, `!1`–`!4`, "by Friday" |
| `J` / `K`, `Enter`, `X` | Move through lists, open, complete the selected task |
| `⌘K` / `/` | Command palette and global search |
| `G` then `H I T P N D B R G` | Go to Home / Inbox / Tasks / Projects / Notes / Decisions / Briefing / Radar / Graph |
| `N` | New item on the current page |
| `⇧T` | Toggle theme |
| `Esc` | Close the panel or dialog |

- **Command Center:** today's priorities, overdue tasks, upcoming deadlines, open decisions, active projects, recent captures, recommendations, and weekly progress.
- **Inbox:** captured items, which you can convert to a task, note, decision or project; the source link is preserved. The **Rule proposals** tab lists rule-detected items to accept or reject.
- **Knowledge:** notes, ideas, solutions and references. Search uses Postgres full-text with a trigram fallback. Each record has a "related" panel showing explicit links plus *suggested* word-overlap matches, labelled as unconfirmed.
- **Decisions:** context, options, outcome and reasoning, plus a review date. A decision can't be marked decided without an outcome.
- **Radar:** each recommendation shows the rule that produced it, an explanation, evidence links, a next action and a status. You can mark it Useful, Snooze or Dismiss (with a reason). Feedback is tallied per rule.
- **Briefing:** three suggested priorities, each with a stated reason, plus commitments, overdue items, deadlines, decisions and recommendations. If no data exists it refuses to generate, and it never pads the list to three.
- **Context Graph:** projects, tasks, notes, ideas and decisions, with links and project membership as edges. Click a node to inspect it.
- **Activity log:** an append-only audit trail of every change. It's enforced by a database trigger.

## Measuring it

```bash
npm test             # unit, property, API, assistant, startup and date tests — nothing to install (uses a throwaway built-in PostgreSQL if none is configured)
npm run test:tz      # the same suite in Cairo and Los Angeles time (date bugs are invisible in UTC)
npm run test:e2e     # Chromium: the 10-step definition of done + daily-use UX flows
npm run validate:intel  # intelligence scenario → eval/intelligence-transcript.md
npm run eval         # rule precision/recall vs. hand labels → eval/report.md
npm run backtest     # replay the corpus day by day → eval/backtest.md
```

See `TESTING.md` for details and for what these numbers do and do not show.

## Docs

`FINDINGS.md` (what the real data looks like) · `NEXUS_INTELLIGENCE_VALIDATION.md` · `UX_REVIEW.md` · `ARCHITECTURE.md` · `DATA_MODEL.md` · `TESTING.md` · `ROADMAP.md`
