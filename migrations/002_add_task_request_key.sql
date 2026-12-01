ALTER TABLE tasks ADD COLUMN request_key text;

CREATE UNIQUE INDEX tasks_request_key_idx
    ON tasks (owner_id, source, request_key) WHERE request_key IS NOT NULL;

