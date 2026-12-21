-- JARVIS assistant: settings, conversations, messages, tool-call audit, notifications.
CREATE TABLE assistant_setting (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversation (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title      text NOT NULL DEFAULT 'New conversation' CHECK (length(title) <= 200),
  archived   boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_recent ON conversation (archived, updated_at DESC);

CREATE TABLE message (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user','assistant','tool')),
  content         text NOT NULL DEFAULT '',
  citations       jsonb NOT NULL DEFAULT '[]',   -- [{n, type, id, label}] records supplied to the model for this turn
  tool_calls      jsonb NOT NULL DEFAULT '[]',   -- assistant: tool calls it requested
  tool_call_id    uuid,                          -- tool: which call this result answers
  status          text NOT NULL DEFAULT 'complete' CHECK (status IN ('streaming','complete','interrupted','error')),
  model           text,
  metrics         jsonb NOT NULL DEFAULT '{}',   -- ttft_ms, duration_ms, chunks
  source          text NOT NULL DEFAULT 'text' CHECK (source IN ('text','voice')),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_conversation ON message (conversation_id, created_at);

-- Every tool request the model makes, whether executed, denied or awaiting the user.
CREATE TABLE tool_call (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid REFERENCES conversation(id) ON DELETE SET NULL,
  message_id      uuid REFERENCES message(id) ON DELETE SET NULL,
  name            text NOT NULL,
  args            jsonb NOT NULL DEFAULT '{}',
  access          text NOT NULL CHECK (access IN ('read','write','external','unknown')),
  status          text NOT NULL CHECK (status IN ('awaiting_confirmation','running','succeeded','failed','invalid','denied','rejected','timeout','expired')),
  result          jsonb,
  error           text,
  requested_by    text NOT NULL DEFAULT 'model',
  confirmed_by    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  duration_ms     int
);
CREATE INDEX tool_call_recent ON tool_call (created_at DESC);
CREATE INDEX tool_call_pending ON tool_call (status) WHERE status = 'awaiting_confirmation';

CREATE TABLE notification (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('reminder','radar','briefing','system')),
  title      text NOT NULL CHECK (length(title) <= 300),
  body       text NOT NULL DEFAULT '',
  ref        jsonb,                      -- {type, id} of a NEXUS record, if any
  dedupe_key text UNIQUE,                -- e.g. radar fingerprint, so scheduled runs don't repeat themselves
  due_at     timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_unread ON notification (due_at DESC) WHERE read_at IS NULL;
