# UX review: daily usability

**Method.** The real app was driven in Chromium against a seeded scratch database: the MarkeTrax validation scenario, plus 72 real imported records (labels redacted). Measurement uses `scripts/ux/audit.js`, which runs axe-core WCAG 2 A/AA on 12 views in both themes, clicks every non-destructive button on every view, measures search latency, and checks mobile overflow and tap targets. The improvements are locked in by `e2e/ux.test.js`, which performs each job below with the interaction count stated.

## Measured before → after

| Metric | Before | After |
|---|---|---|
| axe WCAG A/AA violations (nodes, 24 view×theme runs) | **541** (539 contrast, 2 unfocusable scroll regions) | **0** |
| Views with tap targets < 32 px on a phone (of 12) | 10 | 3 (see outstanding issues) |
| Mobile views with horizontal overflow | 0 | 0 |
| Page errors / API 5xx during the button crawl | 0 / 0 | 0 / 0 |
| Buttons with no visible effect | 2 | 1 (the already-selected tab) |
| Search latency, p50 / p95 (24 queries, 72+ records) | 8 / 11 ms | 6 / 9 ms |

## Interactions per core job

| Job | Before | After |
|---|---|---|
| Capture a thought | `C`, type, click Save (3) | `C`, type, `Enter` (3); on phones, one tap on the floating ＋ button |
| Create a task with project, priority and due date | Capture → Inbox → Convert → pick project → date → priority → Save (8+) | `C` + `task: Send spec by Friday @marketrax !1` + `Enter` (3). The date is parsed from "by Friday" and the toast says so. |
| Complete a task | 1 click, **no undo** | 1 click or `X` on the keyboard-selected row, **with Undo** |
| Change a priority | Open → change → Save (3) | Open → change (2), autosaved |
| Rename a record | Open → edit field → Save | Open → edit the title in place → saves on blur |
| Dismiss a recommendation | Dismiss → browser `prompt()` → OK (3, modal) | Dismiss → one reason chip (2, inline), with Undo |
| Act on a recommendation | Read it → find the task → open it (3+) | **Open task** or **Create task** button on the card (1) |
| Find decisions only | Search → scan mixed results | Search → **Decisions** chip |

## What changed

1. **Dashboard hierarchy.** Order now follows urgency: Priorities and Radar first, then a merged **Due** card (overdue + upcoming), Open decisions, Projects and Inbox. Weekly progress moved to one footer line. Empty cards collapse to a single instructive line instead of a tall empty box. The priorities card has an in-place refresh (↻) and warns when the briefing is from an earlier day.
2. **Quick capture.** `Enter` saves (`⇧Enter` for a new line); `⌘Enter` saves as a task. Optional syntax: `task:` / `note:` / `decision:` / `project:`, `@Project`, `!1`–`!4`, and dates in plain words. A live preview line shows where the item will land. Empty input gives feedback instead of silently doing nothing. A capture that only goes to the Inbox offers Undo. *"Idea:" is deliberately not a command:* the first version made it one, and the DoD e2e test caught that a natural "Idea: …" then skipped the Inbox.
3. **Tasks.** One-click completion with Undo. Only one Undo toast is shown at a time; stacked toasts were ambiguous, which the e2e test caught. Keyboard: `J`/`K` move, `Enter`/`O` open, `X` completes.
4. **Record drawer.** The title is edited in place (it was shown twice). Selects and dates save on change, text fields save on blur, and a "✓ Synced" state is shown. Server validation errors appear on the field itself rather than as a toast. The drawer closes when you navigate to another view, so there's no stale context.
5. **Forms.** Submit buttons are locked while saving, so a double click no longer creates duplicate records (tested). A decided decision makes Outcome a required field in the form before any request is sent.
6. **Notes and retrieval.** Search has type chips (Tasks, Notes, Decisions, Projects, Inbox, Mail & calendar), uses the new ranked retrieval, and re-runs when submitted unchanged.
7. **Briefing.** New "Unresolved — your records say these are not done" section. Items already shown as priorities are no longer repeated under commitments and recommendations. Each priority shows the rule that produced it.
8. **Recommendations.** Evidence links show their role (*states it / open work / decided*). Every card is labelled **◇ interpretation · RULE_ID**. There's a primary action button; dismiss reasons are inline chips; Undo is available.
9. **Context graph.** Project focus selector. When there are more than 24 nodes, non-project labels appear on hover or when a neighbour is selected, which removes the overlapping-label clutter. Nodes have tooltips, and the SVG has an accessible label.
10. **Mobile.** Floating capture button; 36–44 px touch targets for buttons, rows, chips and checkboxes (the checkbox hit area is enlarged with a pseudo-element); 16 px inputs (prevents iOS zoom); full-width drawer; list titles wrap to two lines instead of truncating to "Haz…"; rule labels hidden on phones.
11. **Contrast.** Muted text, accent buttons and status colours were re-tuned to meet AA in both themes. Scrollable tables are keyboard-focusable.

## Outstanding issues

- **Activity log on phones.** The table's entity links are text-sized (114 flagged). Padding helps, but a card layout would be better on mobile.
- **Task checkbox.** The visible circle is 22 px; the tap area is 40 px via a pseudo-element, but the audit measures the visible box (5 flags on Tasks).
- **Graph.** No label collision avoidance and no layout persistence. It's usable to about 200 nodes.
- **Destructive actions.** Deleting a record uses a native `confirm()` and has no Undo. The server keeps a snapshot in the audit log, but there's no UI to restore it.
- **Capture `@Project` matching.** It matches by name prefix with spaces removed, so two projects with the same prefix pick the first. There's no autocomplete yet.
- **Screen readers.** Only automated (axe) checks were run. No VoiceOver/NVDA pass has been done, and toasts use `role=status`/`alert` without focus management for Undo.
- **Shortcut discoverability.** `J`/`K`/`X` only appear in the `?` help dialog.
