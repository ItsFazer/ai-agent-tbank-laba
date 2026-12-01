ALTER TABLE tasks ADD COLUMN started_at timestamptz;

UPDATE tasks SET started_at = updated_at WHERE status = 'running';
