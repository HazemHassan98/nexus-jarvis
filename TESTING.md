# Testing

| Command | What it proves | Depends on |
|---|---|---|
| `npm test` | 13 intelligence-scenario tests (see NEXUS_INTELLIGENCE_VALIDATION.md), 9 rule unit tests (including 2 property tests with fast-check: every extraction span equals its quoted text, and rules never throw on arbitrary input), plus 8 API integration tests against real Postgres | `TEST_DATABASE_URL` (wiped) |
| `npm run test:e2e` | `ux.test.js`: daily-use flows with interaction counts, undo, autosave, validation, keyboard, mobile (UX_REVIEW.md). `dod.test.js`: Chromium drives the full definition of done through the UI: open → project → capture (`C`) → convert to task → note → link to project → decision → palette search → briefing → recommendation whose evidence opens the right task → graph → theme | Playwright + Chromium, `TEST_DATABASE_URL` |
| `npm run eval` | Precision and recall of each rule against hand labels. Exits non-zero if any rule's precision is below `EVAL_MIN_PRECISION` (0.85) | `data/private/corpus.jsonl`, `eval/private/golden.jsonl` (private, not committed) |
| `npm run backtest` | Replays the corpus day by day and records when each radar rule would first have fired | the same private corpus; uses `BACKTEST_DATABASE_URL` or nexus_test (wiped) |
| `npm run db:migrate && npm run db:rollback && npm run db:migrate` | Migrations apply and roll back cleanly | Postgres |

## Safety

Tests and the UX seed server TRUNCATE their database. `test/helpers.js` refuses to run unless the connected database name ends in `_test`. That guard was added after a test run started without `DATABASE_URL` and wiped the dev database's re-importable records (restored with `npm run import`). The e2e tests now clean up after themselves.

## Integration tests cover

- the definition-of-done flow over HTTP, including provenance (`origin_inbox_id`) and double-convert → 409
- a briefing on empty data → 422 (no fabricated briefings)
- validation (empty name, priority 9, bad date, unknown FK, bad UUID, whitespace content) → 400, with no rows written
- transaction rollback: a failed conversion leaves the inbox item `new`
- the activity log records diffs; `DELETE FROM activity_event` raises; `REPEATED_DEFERRAL` is detected from the log
- import idempotency; the extraction span equals the source text; accepting creates a linked task; accepting twice → 409
- auth: 401 without a token, 200 with a bearer token or cookie, HttpOnly cookie; the server refuses to bind `0.0.0.0` without a token
- radar feedback: dismissed items stay dismissed across runs and are never flipped to resolved

## Results at time of writing (2026-11-04)

- `npm test`: 62/62 pass (also with no database installed, and in Cairo and Los Angeles time via `npm run test:tz`). `npm run test:e2e`: 3/3 pass, also with the server and browser in Cairo time. Earlier: 51/51 + 3/3. Migrations 001–003: up → full rollback → up OK. Re-verified from a clean clone (`npm ci`, fresh databases, no private data) on 2026-11-04; `npm run eval` correctly refuses there because the labelled corpus is private.
- `npm run eval`: see `eval/report.md`. Sender classification is 72/72, and every rule type scores P = R = 1.00.
- `npm run backtest`: see `eval/backtest.md`. 6 findings over 24 dated records.

## How to read the eval honestly

- **These are training-set numbers.** The rules were written after reading these same 72 records. Most actionable types have 1–2 examples. A score of 1.00 means "the rules do what they claim on the data they came from". It does not mean they generalize.
- **The labels are the builder's, not yet confirmed by the owner.** Judgment calls include: a recruiter mailbox counted as automated; a Microsoft candidate-support ticket labelled `open_issue`; the "yala" reply labelled a commitment.
- **What would make the eval meaningful:** a hold-out set of the next 30 days of mail, labelled *before* any rules are changed, plus the per-rule dismissal rate from the Radar's own feedback table after two weeks of real use.

## Backtest: what it can and cannot say

It shows *when* each rule would have flagged something (for example, an application with no reply was flagged on day 14 after sending). It cannot say whether that item actually slipped; only the owner knows. To close the loop: for each row in `eval/backtest.md`, record `slipped: yes/no` in `eval/private/backtest_truth.jsonl` (see ROADMAP).

## Bugs the tests caught during the build

1. The free-text rule matched a bare sentence-initial "Call" ("Call with the vendor went fine") as a commitment. Bare verbs were removed.
2. The importer ran the rules *before* filling in defaults, so a record without an explicit `direction` produced no extractions. Records are now normalized before the rules run.
3. The sender rule missed `noreply-accounts@` (caught by the eval, not a unit test).
