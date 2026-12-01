CREATE TABLE reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  telegram_user_id text NOT NULL,
  request_key text NOT NULL,
  reminder_text text NOT NULL,
  time_zone text NOT NULL,
  fires_at timestamptz NOT NULL,
  delivery_started_at timestamptz,
  sent_at timestamptz,
  failed_at timestamptz,
  CONSTRAINT reminders_request_key UNIQUE (owner_id, request_key)
);

CREATE INDEX reminders_due_idx ON reminders (owner_id, telegram_user_id, fires_at, id)
  WHERE delivery_started_at IS NULL;
