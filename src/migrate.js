import { readdir, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { databaseConfig } from './db.js';

const directory = new URL('../migrations/', import.meta.url);

const schemaObjects = new Map([
  [1, [
    'table:tasks', 'column:id', 'column:owner_id', 'column:conversation_id', 'column:source',
    'column:input_text', 'column:status', 'column:result_text', 'column:error_message',
    'column:created_at', 'column:updated_at', 'constraint:tasks_pkey',
    'constraint:tasks_source_check', 'constraint:tasks_status_check',
    'index:tasks_conversation_idx', 'index:tasks_pending_idx',
  ]],
  [2, ['column:request_key', 'unique-index:tasks_request_key_idx']],
  [3, ['function:enforce_task_status_transition', 'trigger:tasks_status_transition',
    'unique-index:tasks_running_conversation_idx']],
  [4, ['column:cancel_requested_at', 'column:worker_id']],
  [5, ['column:reply_to_task_id', 'constraint:tasks_reply_to_task_id_fkey']],
  [6, ['column:started_at']],
  [7, [
    'table:reminders', 'reminders-column:id', 'reminders-column:owner_id',
    'reminders-column:telegram_user_id', 'reminders-column:request_key',
    'reminders-column:reminder_text', 'reminders-column:time_zone', 'reminders-column:fires_at',
    'reminders-column:delivery_started_at', 'reminders-column:sent_at', 'reminders-column:failed_at',
    'constraint:reminders_pkey', 'constraint:reminders_request_key', 'index:reminders_due_idx',
  ]],
  [8, [
    'table:agent_history', 'table:agent_conversation_state',
    'table:agent_memories', 'table:agent_model_calls',
    'index:agent_history_conversation_idx', 'index:agent_memories_owner_model_idx',
    'index:agent_model_calls_task_idx',
  ]],
]);

async function listMigrations() {
  const files = await readdir(directory, { withFileTypes: true });
  const migrations = files.filter((file) => file.isFile() && file.name.endsWith('.sql'))
    .map(({ name }) => {
      const match = /^(\d+)_.+\.sql$/u.exec(name);
      if (!match) throw new Error(`В имени миграции нужен числовой префикс: ${name}`);
      return { name, version: Number(match[1]) };
    })
    .sort((first, second) => first.version - second.version);

  for (const [index, migration] of migrations.entries()) {
    if (!Number.isSafeInteger(migration.version) || migration.version === migrations[index - 1]?.version) {
      throw new Error(`Некорректный или повторяющийся номер миграции: ${migration.name}`);
    }
  }
  return migrations;
}

async function inTransaction(client, run) {
  await client.query('BEGIN');
  try {
    await run();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function inspectExistingSchema(client, migrations, baseline) {
  const { rows } = await client.query(`
    WITH task_table AS (SELECT to_regclass(format('%I.tasks', current_schema())) AS oid),
      reminder_table AS (SELECT to_regclass(format('%I.reminders', current_schema())) AS oid)
    SELECT 'table:tasks' AS object
    UNION ALL
    SELECT 'table:reminders' FROM reminder_table WHERE oid IS NOT NULL
    UNION ALL
    SELECT kind || ':' || name FROM (VALUES
      ('table', 'agent_history'), ('table', 'agent_conversation_state'),
      ('table', 'agent_memories'), ('table', 'agent_model_calls'),
      ('index', 'agent_history_conversation_idx'), ('index', 'agent_memories_owner_model_idx'),
      ('index', 'agent_model_calls_task_idx')
    ) AS storage(kind, name)
    WHERE to_regclass(format('%I.%I', current_schema(), name)) IS NOT NULL
    UNION ALL
    SELECT 'column:' || attname FROM pg_attribute, task_table
    WHERE attrelid = task_table.oid AND attnum > 0 AND NOT attisdropped
    UNION ALL
    SELECT 'reminders-column:' || attname FROM pg_attribute, reminder_table
    WHERE attrelid = reminder_table.oid AND attnum > 0 AND NOT attisdropped
    UNION ALL
    SELECT 'constraint:' || conname FROM pg_constraint, task_table, reminder_table
    WHERE conrelid IN (task_table.oid, reminder_table.oid) AND convalidated
    UNION ALL
    SELECT (CASE WHEN indisunique THEN 'unique-index:' ELSE 'index:' END) || relname
    FROM pg_index JOIN pg_class ON pg_class.oid = indexrelid, task_table, reminder_table
    WHERE indrelid IN (task_table.oid, reminder_table.oid) AND indisvalid
    UNION ALL
    SELECT 'trigger:' || tgname FROM pg_trigger, task_table
    WHERE tgrelid = task_table.oid AND NOT tgisinternal AND tgenabled IN ('O', 'A')
    UNION ALL
    SELECT 'function:enforce_task_status_transition'
    WHERE to_regprocedure(format('%I.enforce_task_status_transition()', current_schema())) IS NOT NULL
  `);
  const objects = new Set(rows.map(({ object }) => object));
  const checked = migrations.filter(({ version }) => schemaObjects.has(version)).map((migration) => {
    const expected = schemaObjects.get(migration.version);
    const missing = expected.filter((object) => !objects.has(object));
    return { ...migration, missing, found: expected.length - missing.length };
  });
  const latest = checked.findLast(({ found }) => found > 0);
  const upper = Math.max(latest?.version ?? 0, baseline ?? 0);
  const incomplete = checked.filter(({ version, missing }) => version <= upper && missing.length);
  if (incomplete.length) {
    const details = incomplete.map(({ name, version, found, missing }) => {
      let status = 'Не применена';
      if (found) status = 'Применена частично';
      else if (version < latest?.version) status = 'Пропущена';
      return `${status} ${name}. Отсутствуют объекты: ${missing.map((object) => object.split(':')[1]).join(', ')}.`;
    });
    throw new Error(`Таблица tasks уже есть, журнал миграций пуст.\n${details.join('\n')}\nВосстановите схему перед использованием --baseline.`);
  }
  if (baseline !== undefined && baseline < latest?.version) {
    throw new Error(`В схеме найдены объекты более поздней миграции ${latest.name}. Укажите фактически применённую версию в --baseline.`);
  }
  return latest?.name.match(/^\d+/u)[0];
}

async function migrate(client, migrations, baseline) {
  // Блокировка сессии действует и между транзакциями миграций.
  await client.query('SELECT pg_advisory_lock(185022, 1)');
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY,
    recorded_at timestamptz NOT NULL DEFAULT now()
  )`);
  const { rows } = await client.query('SELECT filename FROM schema_migrations');
  const applied = new Set(rows.map((row) => row.filename));

  if (applied.size === 0 || baseline !== undefined) {
    const { rows: [state] } = await client.query(
      "SELECT to_regclass(format('%I.tasks', current_schema())) IS NOT NULL AS has_tasks",
    );
    if (baseline !== undefined) {
      if (applied.size || !state.has_tasks) {
        throw new Error('--baseline используется один раз для существующей базы без записей в журнале.');
      }
      await inspectExistingSchema(client, migrations, baseline);
      const existing = migrations.filter(({ version }) => version <= baseline).map(({ name }) => name);
      await inTransaction(client, () => client.query(
        'INSERT INTO schema_migrations (filename) SELECT unnest($1::text[])',
        [existing],
      ));
      for (const name of existing) applied.add(name);
      console.log(`Отмечены ранее применённые миграции: ${existing.length}.`);
    } else if (state.has_tasks) {
      const latest = await inspectExistingSchema(client, migrations);
      const example = latest ? `, например --baseline ${latest}` : '';
      throw new Error(`Таблица tasks уже есть. Укажите последнюю применённую миграцию через --baseline${example}.`);
    }
  }

  const pending = migrations.filter(({ name }) => !applied.has(name));
  for (const { name } of pending) {
    try {
      const sql = await readFile(new URL(encodeURIComponent(name), directory), 'utf8');
      await inTransaction(client, async () => {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [name]);
      });
      console.log(`Применена ${name}`);
    } catch (error) {
      throw new Error(`${name}: ${error.message}`, { cause: error });
    }
  }
  if (!pending.length) console.log('Новых миграций нет.');
}

try {
  const { values } = parseArgs({ options: { baseline: { type: 'string' } } });
  const migrations = await listMigrations();
  const baseline = values.baseline === undefined ? undefined : Number(values.baseline);
  if (baseline !== undefined && (!/^\d+$/u.test(values.baseline) ||
      !migrations.some(({ version }) => version === baseline))) {
    throw new Error('--baseline должен быть номером существующей миграции.');
  }

  const client = new pg.Client(databaseConfig());
  try {
    await client.connect();
    await migrate(client, migrations, baseline);
  } finally {
    await client.end();
  }
} catch (error) {
  console.error(`Ошибка миграции. ${error.message}`);
  process.exitCode = 1;
}
