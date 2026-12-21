# Radar backtest

Replayed 24 dated records from 2026-09-07 to 2026-11-04 (48 undated records excluded — Gmail summary view did not return dates).

Each row: the first simulated day a rule would have raised the finding.

| rule | first fired | finding |
|---|---|---|
| APPLICATION_NO_RESPONSE_v1 | 2026-09-21 | evidence: source_record |
| MEETING_SERIES_NO_NOTES_v1 | 2026-09-23 | evidence: source_record, source_record, source_record, source_record |
| UNCONVERTED_REQUEST_v1 | 2026-09-24 | evidence: source_record |
| APPLICATION_NO_RESPONSE_v1 | 2026-09-28 | evidence: source_record |
| UNCONVERTED_REQUEST_v1 | 2026-09-28 | evidence: source_record |
| UNCONVERTED_REQUEST_v1 | 2026-10-30 | evidence: source_record |

**Ground truth is not established by this script.** Whether each flagged item actually slipped must be confirmed by the owner; see TESTING.md.
