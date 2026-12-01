ALTER TABLE tasks ADD COLUMN reply_to_task_id uuid REFERENCES tasks (id);
