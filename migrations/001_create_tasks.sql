CREATE TABLE tasks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id text NOT NULL,
    conversation_id text NOT NULL,
    source text NOT NULL,
    input_text text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    result_text text,
    error_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT tasks_source_check CHECK (source IN ('telegram', 'cli')),
    CONSTRAINT tasks_status_check CHECK (
        status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
    )
);

CREATE INDEX tasks_conversation_idx
    ON tasks (owner_id, conversation_id, created_at, id);

CREATE INDEX tasks_pending_idx
    ON tasks (created_at, id) WHERE status = 'pending';

