-- NEXUS initial schema. Postgres 14+.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Raw, immutable records imported from external sources (Gmail, Calendar, Drive, manual).
CREATE TABLE source_record (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source        text NOT NULL CHECK (source IN ('gmail','calendar','drive','manual')),
  external_id   text NOT NULL,
  sender        text,
  subject       text,
  body          text NOT NULL DEFAULT '',
  direction     text NOT NULL DEFAULT 'in' CHECK (direction IN ('in','out')),
  sender_class  text CHECK (sender_class IN ('human','automated')),
  occurred_at   timestamptz,
  meta          jsonb NOT NULL DEFAULT '{}',
  imported_at   timestamptz NOT NULL DEFAULT now(),
  tsv           tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(subject,'') || ' ' || coalesce(sender,'') || ' ' || body)) STORED,
  UNIQUE (source, external_id)
);
CREATE INDEX source_record_tsv ON source_record USING gin (tsv);
CREATE INDEX source_record_occurred ON source_record (occurred_at);

CREATE TABLE project (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description      text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done','archived')),
  priority         smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 4),
  due_date         date,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  tsv              tsvector GENERATED ALWAYS AS (to_tsvector('english', name || ' ' || description)) STORED
);
CREATE UNIQUE INDEX project_name_uniq ON project (lower(name)) WHERE status <> 'archived';
CREATE INDEX project_tsv ON project USING gin (tsv);

CREATE TABLE inbox_item (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content          text NOT NULL CHECK (length(content) BETWEEN 1 AND 20000),
  source_record_id uuid REFERENCES source_record(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'new' CHECK (status IN ('new','processed','archived')),
  captured_at      timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz,
  tsv              tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX inbox_item_status ON inbox_item (status, captured_at DESC);
CREATE INDEX inbox_item_tsv ON inbox_item USING gin (tsv);

CREATE TABLE task (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  description      text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','blocked','done','dropped')),
  priority         smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 4),
  due_date         date,
  project_id       uuid REFERENCES project(id) ON DELETE SET NULL,
  origin_inbox_id  uuid REFERENCES inbox_item(id) ON DELETE SET NULL,
  origin_source_id uuid REFERENCES source_record(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  tsv              tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || description)) STORED
);
CREATE INDEX task_open_due ON task (due_date) WHERE status NOT IN ('done','dropped');
CREATE INDEX task_project ON task (project_id);
CREATE INDEX task_tsv ON task USING gin (tsv);

CREATE TABLE note (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  body        text NOT NULL DEFAULT '',
  kind        text NOT NULL DEFAULT 'note' CHECK (kind IN ('note','idea','solution','reference')),
  project_id  uuid REFERENCES project(id) ON DELETE SET NULL,
  origin_inbox_id uuid REFERENCES inbox_item(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED
);
CREATE INDEX note_project ON note (project_id);
CREATE INDEX note_tsv ON note USING gin (tsv);
CREATE INDEX note_title_trgm ON note USING gin (title gin_trgm_ops);

CREATE TABLE decision (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  context     text NOT NULL DEFAULT '',
  options     text NOT NULL DEFAULT '',
  outcome     text NOT NULL DEFAULT '',
  reasoning   text NOT NULL DEFAULT '',
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','decided','revisit')),
  review_by   date,
  decided_at  timestamptz,
  project_id  uuid REFERENCES project(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || context || ' ' || outcome || ' ' || reasoning)) STORED,
  CHECK (status <> 'decided' OR length(outcome) > 0)
);
CREATE INDEX decision_status ON decision (status);
CREATE INDEX decision_tsv ON decision USING gin (tsv);

-- Typed edges between any two records. Graph = this table.
CREATE TABLE relationship (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_type  text NOT NULL CHECK (from_type IN ('project','task','note','decision','inbox_item','source_record')),
  from_id    uuid NOT NULL,
  to_type    text NOT NULL CHECK (to_type IN ('project','task','note','decision','inbox_item','source_record')),
  to_id      uuid NOT NULL,
  kind       text NOT NULL DEFAULT 'relates_to' CHECK (kind IN ('relates_to','derived_from','blocks','mentions','evidence_for')),
  origin     text NOT NULL DEFAULT 'manual',   -- 'manual' or 'rule:<rule_id>'
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (from_type, from_id, to_type, to_id, kind),
  CHECK (NOT (from_type = to_type AND from_id = to_id))
);
CREATE INDEX relationship_from ON relationship (from_type, from_id);
CREATE INDEX relationship_to ON relationship (to_type, to_id);

-- Rule output: a proposed structured item with exact evidence span. Never auto-promoted.
CREATE TABLE extraction (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_record_id uuid REFERENCES source_record(id) ON DELETE CASCADE,
  inbox_item_id    uuid REFERENCES inbox_item(id) ON DELETE CASCADE,
  note_id          uuid REFERENCES note(id) ON DELETE CASCADE,
  rule_id          text NOT NULL,
  type             text NOT NULL,
  text             text NOT NULL,
  span_start       int,
  span_end         int,
  due_date         date,
  meta             jsonb NOT NULL DEFAULT '{}',
  status           text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected')),
  task_id          uuid REFERENCES task(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(source_record_id, inbox_item_id, note_id) = 1)
);
CREATE UNIQUE INDEX extraction_dedupe ON extraction (rule_id, coalesce(source_record_id, inbox_item_id, note_id), coalesce(span_start, -1));
CREATE INDEX extraction_type ON extraction (type, status);

CREATE TABLE recommendation (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id          text NOT NULL,
  fingerprint      text NOT NULL UNIQUE,     -- rule_id + sorted evidence ids; stops duplicates across runs
  title            text NOT NULL,
  explanation      text NOT NULL,
  priority         smallint NOT NULL CHECK (priority BETWEEN 1 AND 4),
  suggested_action text NOT NULL,
  evidence         jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) > 0),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed','snoozed','resolved')),
  snoozed_until    date,
  feedback_reason  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recommendation_status ON recommendation (status, priority);

CREATE TABLE daily_briefing (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  briefing_date date NOT NULL,
  generated_at  timestamptz NOT NULL DEFAULT now(),
  content       jsonb NOT NULL,
  input_counts  jsonb NOT NULL
);
CREATE INDEX daily_briefing_date ON daily_briefing (briefing_date DESC, generated_at DESC);

-- Append-only audit log, written in the same transaction as every state change.
CREATE TABLE activity_event (
  id           bigserial PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  entity_type  text NOT NULL,
  entity_id    uuid,
  action       text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}',
  actor        text NOT NULL DEFAULT 'user'
);
CREATE INDEX activity_event_entity ON activity_event (entity_type, entity_id, occurred_at);
CREATE INDEX activity_event_time ON activity_event (occurred_at DESC);
CREATE FUNCTION activity_event_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'activity_event is append-only'; END $$;
CREATE TRIGGER activity_event_no_update BEFORE UPDATE OR DELETE ON activity_event
  FOR EACH ROW EXECUTE FUNCTION activity_event_immutable();
