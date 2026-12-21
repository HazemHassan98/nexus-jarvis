# Data model

Source of truth: `db/migrations/001_init.up.sql`. All IDs are UUIDs (`gen_random_uuid()`). All timestamps are `timestamptz`.

| Table | Purpose | Key fields | Constraints / indexes |
|---|---|---|---|
| `source_record` | Immutable raw input from Gmail, Calendar, Drive or manual entry | `source`, `external_id`, `sender`, `subject`, `body`, `direction` in/out, `sender_class` human/automated, `occurred_at`, `meta` jsonb | UNIQUE(source, external_id) · GIN tsvector ('simple' config, so names and mixed language aren't stemmed) |
| `project` | A unit of intent | `name`, `description`, `status` active/paused/done/archived, `priority` 1–4, `due_date`, `last_activity_at` | case-insensitive unique name among non-archived projects · GIN tsvector |
| `inbox_item` | Quick captures | `content`, `source_record_id`, `status` new/processed/archived, `processed_at` | (status, captured_at) · GIN tsvector |
| `task` | Something to do | `title`, `status` todo/in_progress/blocked/done/dropped, `priority`, `due_date`, `project_id`, **`origin_inbox_id`, `origin_source_id`**, `completed_at` | partial index on due_date for open tasks · GIN |
| `note` | Knowledge | `title`, `body`, `kind` note/idea/solution/reference, `project_id`, `origin_inbox_id` | GIN tsvector · trigram index on title |
| `decision` | Decision journal | `title`, `context`, `options`, `outcome`, `reasoning`, `status` open/decided/revisit, `review_by`, `decided_at` | CHECK: a decided decision must have an outcome |
| `relationship` | Typed edge between any two records | `from_type/from_id`, `to_type/to_id`, `kind` relates_to/derived_from/blocks/mentions/evidence_for, `origin` manual/system/rule:<id> | UNIQUE edge · no self-edges · indexes on both ends |
| `extraction` | A rule's proposal, with evidence | exactly one of `source_record_id`/`inbox_item_id`/`note_id`; `rule_id`, `type`, `text`, `span_start/end`, `due_date`, `status` proposed/accepted/rejected, `task_id` | CHECK exactly one source · dedupe unique on (rule, source, span) |
| `recommendation` | Radar output | `rule_id`, `fingerprint`, `title`, `explanation`, `priority`, `suggested_action`, `evidence` jsonb `[{type,id,label}]`, `status` open/accepted/dismissed/snoozed/resolved, `snoozed_until`, `feedback_reason`, `last_seen_at` | UNIQUE fingerprint · CHECK evidence is a non-empty array |
| `daily_briefing` | Generated briefing snapshot | `briefing_date`, `content` jsonb, `input_counts` jsonb | (date desc, generated_at desc) |
| `activity_event` | Append-only audit log | `entity_type`, `entity_id`, `action`, `payload` (diffs, snapshots on delete), `actor` user/system/import | trigger blocks UPDATE/DELETE |

## Provenance chain

```
source_record ──(extraction: rule_id + span)──► task.origin_source_id
                                              └► relationship(task → source_record, derived_from, origin='rule:<id>')
inbox_item ──(convert)──► task|note|decision|project  + relationship(derived_from) + inbox_item.status='processed'
```

Deleting a record writes its full snapshot to `activity_event` first, so data is never silently discarded. Foreign keys to deleted parents use `ON DELETE SET NULL` (extractions cascade with their source).

## "Belongs to project"

There are two mechanisms, deliberately reconciled. `project_id` on task, note and decision is the primary membership. Linking a record to a project through `relationship` also sets `project_id` if it was empty. The related panel and the graph show both, de-duplicated.

## Later migrations

| Migration | Adds |
|---|---|
| `002_decision_extraction` | `extraction.decision_id`, so rules also analyse text written in decisions. The one-source CHECK now covers four source columns. |
| `003_assistant` | JARVIS tables: `assistant_setting`, `conversation`, `message` (with `citations`, `tool_calls`, `status`, `metrics`, `source`), `tool_call` (an audit row for **every** tool request, including denied and rejected ones), and `notification`. Details are in JARVIS_ARCHITECTURE.md → Data model. |
