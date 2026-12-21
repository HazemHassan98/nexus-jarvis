# NEXUS: intelligence engine validation

**Date:** 2026-11-04 · **Suite:** `test/intelligence.test.js` (13 tests) · **Fixture:** `test/fixtures/scenario.js` · **Transcript of actual outputs:** `eval/intelligence-transcript.md` (`npm run validate:intel`)

## Method

- **Load path.** The scenario is loaded through the public HTTP API, the same path a user takes. Nothing is inserted into the database directly.
- **Test data.** It's the MarkeTrax project from the brief: 5 notes, 1 status note ("additional information"), 4 decisions and 4 tasks. No priorities or due dates were invented; tasks keep the default P3 with no date. Three of the decisions are recorded as `decided`, with the statement as the outcome. The fourth ("Matching logic has not yet been implemented") is a statement of fact, not a choice, so it's recorded as an `open` decision with no outcome.
- **Decoys.** A second project ("Website redesign") contains a decision with the same word ("Use **matching** button styles") and a note with the same marker ("Color matching … is **not yet implemented**"). A keyword-only engine would confuse them with MarkeTrax.
- **Real noise.** When the owner's private corpus is present, its 72 real records (mail and calendar) are imported underneath the scenario.
- **Where expectations live.** Expected answers exist only in the test file. One test greps the engine source and fails if it mentions *marketrax, crawl, property, properties, matched-entity, price history* or *reconciliation*.
- **Order of work.** The tests were written first and run red against the engine, then the engine was fixed, then they ran green.
- **Ablation.** The suite was re-run with the new rule disabled (`NEXUS_DISABLE_RULES=UNRESOLVED_TOPIC_v1`) to check that the tests depend on the engine.
- **Cleanup.** The scratch database is truncated after the run, and the suite asserts zero rows remain. The real dev database was counted before and after: 0/0/0/0/72 (projects/notes/decisions/tasks/sources) both times. It was never touched.

## Results

| # | Scenario | Before (red run) | After | How it's checked (from actual engine output) |
|---|---|---|---|---|
| S1 | Retrieve decisions about "property matching" | ✗ | ✓ | `GET /search?types=decision`: the 2 matching decisions rank 1–2 (score 0.338), the decoy ranks 3 (0.180), and "Retain price history" isn't returned. Query took 8 ms. |
| S2 | Decided architecture vs. unfinished implementation | ✗ | ✓ | "Maintain a separate matched-entity layer" is cited with role `decided_constraint`; "Design a matching mechanism" is the only `open_work`; the 3 decided decisions are not in `/unresolved`. |
| S3 | Identify unresolved work | ✗ | ✓ | All 4 open tasks, plus the 2 unresolved statements, each quoted by exact character span (`record_text.slice(span) === text`). The decoy is excluded when scoped to the project. |
| S4 | Multiple notes connected to one project | ✗ | ✓ | `/related/project` lists all 6 notes. A note written *without* a project but naming "MarkeTrax" gets the project as its first suggestion. |
| S5 | Detect "matching not implemented" | ✗ | ✓ | `UNRESOLVED_v1` flags 2 records, both with topic `match`. |
| S6 | Useful daily briefing | ✗ | ✓ | "Design a matching mechanism" is in the top 3, with the reason *"would resolve something your records call unresolved (2 records …)"*. No signal-free task outranks it; the briefing has an Unresolved section; decided decisions are not shown as pending. |
| S7 | Logical next action | ✗ | ✓ | *"Start 'Design a matching mechanism', designing within 'Maintain a separate matched-entity layer'…"*. Ablation: when the task is dropped, the action becomes *"create a task"*. |
| S8 | Evidence for every recommendation | ✓ | ✓ | Every evidence reference resolves to a stored record (HTTP 200). |
| S9 | No invented facts | ✓ | ✓ | Every “quoted” string in an explanation or action appears verbatim in the cited evidence; no overdue, deadline, stale or conflict findings for undated, fresh data; the engine never changed a user's priority or due date. |
| S10 | Source records vs. interpretations | ✗ | ✓ | Recommendations, briefing priorities and unresolved findings carry `provenance: {kind: "interpretation", generator: "rule", rule_id}`; evidence items carry `kind: "record"`; search returns only records, labelled with `origin: user/imported`. |
| M1 | Same reasoning on a different domain | ✗ | ✓ | "Reconciliation logic remains unresolved" plus the task "Build the reconciliation job" in a "Ledger" project produce the same kind of recommendation. |
| M2 | Editing the statement clears the finding | ✗ | ✓ | Editing the record re-runs extraction, and the recommendation's evidence follows the edit. |
| — | Engine has no scenario strings | ✓ | ✓ | Source grep |

**Red run: 3/13 passed. Final: 13/13.** Full suite: 30/30 unit and integration tests, plus 1/1 browser end-to-end test.
**Ablation** (`UNRESOLVED_TOPIC_v1` off): S2, S6, S7, M1 and M2 fail, so those tests depend on the engine rather than on fixtures.

## Defects found and fixed

| Defect | Effect | Fix |
|---|---|---|
| **Search was strict AND** (`websearch_to_tsquery`) | "property matching" returned 0 decisions, because no decision contains both words | OR retrieval, a +0.5 bonus for matching all words, and a project-context boost (+0.3 × the share of query words present in the record's project). Type filter `?types=`. Results carry `origin`. |
| **No detection of "not done" statements** | The engine couldn't see "has not yet been implemented" or "still unresolved" | New rule `UNRESOLVED_v1` (sentence-level markers, exact spans). New `GET /api/unresolved`. Topic words are stemmed lexemes minus status words. |
| **Decisions were never analysed** | Text written in decisions produced no extractions | Migration `002`: `extraction.decision_id`. Notes and decisions are both analysed. |
| **Edits did not re-run extraction** | Editing a note left stale proposals | On update, *proposed* extractions are replaced; accepted and rejected ones are kept as history. |
| **Stale next actions on re-run** (existed since the MVP) | Radar upserts refreshed the title and evidence but kept the old `suggested_action` and priority. After a task was dropped, it still said "Start <dropped task>". | The upsert now refreshes `suggested_action` and `priority`, and bumps `updated_at` on change. |
| **Briefing could not surface undated work** | A project with no due dates produced an empty priority list | Tasks that resolve an unresolved topic become candidates (score 45, below dated commitments) with a stated reason. |
| **"Related" missed an explicitly named project** | A note naming "MarkeTrax" didn't suggest the project | An exact project-name mention is now the first suggestion (`reason: mentions project name`). |
| **No provenance labels** | Interpretations and records looked alike in the API | `provenance` on every interpretation, `kind: record` on evidence, `origin` on search results. The UI shows the rule id. |

New operational switch: `NEXUS_DISABLE_RULES=RULE_A,RULE_B` turns off noisy radar rules without a code change.

## Test defect found (not an engine defect)

M2 originally edited only the decision's *context* to say "implemented". The title still said "has not yet been implemented", so the engine correctly kept flagging it. The test now asserts that behaviour, then changes the title too.

## Known limitations (not fixed, deliberately)

1. **Topic linking is lexical.** In the decoy project, "Color matching for the brand palette…" is linked to the decided "Use matching button styles across pages" through the single shared stem `match` (see the transcript). The true MarkeTrax link ("matching" → "matched-entity layer") rests on the same single stem, so requiring two shared words would break the real case. Fixing this properly needs semantic similarity (ROADMAP: AI provider, scored on the same tests) or explicit user links. The explanation always names the shared words, so you can see when a link is weak.
2. **Marker coverage is English and phrase-based.** "We still haven't figured out X" or Arabic phrasing is not detected. Recall on free-form text has not been measured; there is no labelled set for notes yet.
3. **The context boost is coarse.** It rewards records whose *project* covers the query, which can favour a large project over a precise record in a small one.
4. **"Decision" vs "fact".** The engine doesn't tell a choice apart from a status statement recorded as a decision. That's left to the user (decided needs an outcome; open does not).

## Reproduce

```bash
npm test                         # includes the 13 intelligence tests
npm run validate:intel           # regenerates eval/intelligence-transcript.md from live engine output
NEXUS_DISABLE_RULES=UNRESOLVED_TOPIC_v1 DATABASE_URL=postgres://nexus:nexus@localhost:5432/nexus_test node --test test/intelligence.test.js   # ablation
```
