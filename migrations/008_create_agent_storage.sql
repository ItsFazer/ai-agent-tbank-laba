CREATE TABLE agent_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id text NOT NULL,
    conversation_id text NOT NULL,
    task_id uuid,
    entry_key text,
    message jsonb NOT NULL CHECK (jsonb_typeof(message) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, conversation_id, task_id, entry_key)
);
CREATE INDEX agent_history_conversation_idx ON agent_history (owner_id, conversation_id, id DESC);

CREATE TABLE agent_conversation_state (
    owner_id text NOT NULL,
    conversation_id text NOT NULL,
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, conversation_id)
);

CREATE TABLE agent_memories (
    owner_id text NOT NULL,
    memory_key text NOT NULL,
    text text NOT NULL,
    source text NOT NULL,
    source_at timestamptz NOT NULL,
    expires_at timestamptz CHECK (expires_at IS NULL OR expires_at > source_at),
    embedding double precision[] NOT NULL CHECK (cardinality(embedding) > 0),
    embedding_version text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, memory_key)
);
CREATE INDEX agent_memories_owner_model_idx ON agent_memories (owner_id, embedding_version);

CREATE TABLE agent_model_calls (
    call_id uuid PRIMARY KEY,
    task_id uuid NOT NULL,
    route text NOT NULL CHECK (route IN ('chat', 'embeddings')),
    model text NOT NULL,
    gateway_call_id text,
    http_status integer NOT NULL,
    total_tokens integer CHECK (total_tokens >= 0),
    cost_usd numeric CHECK (cost_usd >= 0),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_model_calls_task_idx ON agent_model_calls (task_id);
