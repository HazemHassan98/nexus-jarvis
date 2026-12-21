# FINDINGS — what the real data looks like

Phase 0 of the build: before writing any schema or rules, a read-only sample of the owner's real data was pulled through the Gmail, Google Calendar and Google Drive connectors on 2026-11-04 and read by hand. The raw sample and hand labels are stored **only** in `data/private/` and `eval/private/` (gitignored). This file describes patterns, not content.

## Sample

| Source | Window | Records read | Notes |
|---|---|---|---|
| Gmail, sent | 60 days | 4 threads | That's every sent thread in the window |
| Gmail, inbox (excluding promotions/social) | 60 days | 50 threads (of ~623) | First page only. 6 human threads were read in full; the rest were read by sender and subject |
| Calendar | 2026-09-05 → 2026-11-04 | 16 events | |
| Drive | recent | 20 files | One project folder (print files) and one personal finance sheet. **The finance sheet was deliberately not ingested.** |

## What we found

1. **Sent mail is almost empty: 4 messages in 60 days.** "Detect what I committed to in my sent mail" therefore has almost nothing to work on. The single real commitment was a one-word reply, "yala" (roughly "let's go" in Egyptian Arabic), sent on top of a quoted multi-paragraph task with acceptance criteria. A rule looking for "I will…" phrasing misses it completely. Rule `COMMIT_BY_ME_v1` treats *a short affirmative reply over a quoted request* as accepting that request.
2. **About 95% of the inbox is automated.** It's order and shipping notices (one shop alone sent 10 messages per order), job-alert digests, newsletters and bank notices. The first and most valuable classifier is **human vs. automated sender**, so every other rule can ignore the noise. That's `classifySender`, with 72/72 correct on the sample.
3. **The live "project" in the inbox is a job search, not a task list.** It shows up as outbound applications (cover letters), automated acknowledgements ("Thank you for applying…"), an interview on the calendar, a rejection, and one listing deadline ("expiring on Nov 6"). This gave rise to `APP_SENT`, `APP_ACK`, `INTERVIEW`, `REJECTION` and `DEADLINE`, plus the radar rule `APPLICATION_NO_RESPONSE`.
4. **Requests from other people arrive as specs, not as questions.** The one real inbound request was written as "We need to … / Acceptance Criteria …", with no "could you". That's why `REQUEST_TO_ME_v1` includes "we need to" and "acceptance criteria".
5. **There are recurring meetings with no written trace.** Two "Weekly meeting" series produced 13 occurrences in 2 months. No note, email or doc in the sample records an outcome from any of them. This gave rise to the radar rule `MEETING_SERIES_NO_NOTES`.
6. **Open service issues are written by the owner, outbound.** One example: "if you can change the status from Cancelled to Delivered". The reply that came back was a template that resolved nothing. Rule `OPEN_ISSUE_v1` looks at outbound wording such as refund, cancelled or charged twice.
7. **Dates are sparse.** The Gmail summary view did not return dates for automated mail. That excluded 48 of the 72 records from the backtest timeline.

## What this changed in the design

- Extraction proposes items; it never creates tasks on its own (`extraction.status = proposed`). With this little human signal, one false positive is a large share of the output.
- The radar includes `AUTOMATION_NOISE`, which suggests Gmail filters. It also includes `APPLICATION_NO_RESPONSE` and `MEETING_SERIES_NO_NOTES`. None of these three were in the original spec; all three come from the data.
- Every rule has a versioned ID (`*_v1`) so that eval results and user feedback can be attributed to the rule that produced them.

## Limits of this sample

- n = 72, with 1–2 examples for most actionable types. **The eval numbers are training-set numbers** (see `eval/report.md`).
- The labels were made by the builder, not the owner. The owner should confirm them before any threshold is trusted.
- Only one connected mailbox was sampled (the personal Gmail account). Work mail, chat and git history were not available in this session.
