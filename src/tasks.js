import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { databaseConfig } from './db.js';
import { elapsedMs, responseEvent, taskEvent } from './task-events.js';

export const pageSize = 10;

const taskColumns = `id, conversation_id, source, input_text, status,
    result_text, error_message, created_at, started_at, updated_at, cancel_requested_at, reply_to_task_id`;

export class InputError extends Error {}

export function taskSettings(env = process.env) {
  const telegramOwnerId = env.TELEGRAM_OWNER_USER_ID || undefined;
  if (telegramOwnerId && !/^[1-9]\d*$/u.test(telegramOwnerId)) {
    throw new InputError('Укажите числовой TELEGRAM_OWNER_USER_ID в .env.');
  }
  return {
    ownerId: env.TASK_OWNER_ID || (telegramOwnerId ? `telegram:${telegramOwnerId}` : 'local-owner'),
    conversationId: env.TASK_CONVERSATION_ID || 'default',
    telegramOwnerId,
  };
}

function checkConversationId(id) {
  if (!id || id.length > 128 || /[\s\0]/u.test(id)) {
    throw new InputError('Укажите ID беседы без пробелов, до 128 символов.');
  }
}

function checkTaskId(id) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id ?? '')) {
    throw new InputError('Укажите UUID задачи.');
  }
}

async function claimTask(client, workerId) {
  try {
    const { rows } = await client.query(
      `UPDATE tasks
       SET status = 'running', worker_id = $1, started_at = clock_timestamp()
       WHERE id = (
         SELECT candidate.id
         FROM tasks AS candidate
         WHERE candidate.status = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM tasks AS other
             WHERE other.owner_id = candidate.owner_id
               AND other.conversation_id = candidate.conversation_id
               AND (other.status = 'running' OR (
                 other.status = 'pending'
                 AND (other.created_at, other.id) < (candidate.created_at, candidate.id)
               ))
           )
         ORDER BY candidate.created_at, candidate.id
         LIMIT 1
         FOR UPDATE OF candidate SKIP LOCKED
       )
       RETURNING owner_id, ${taskColumns}`,
      [workerId],
    );
    return rows[0] ?? null;
  } catch (error) {
    // Другой воркер мог захватить задачу из той же беседы.
    if (error.code === '23505' && error.constraint === 'tasks_running_conversation_idx') {
      return null;
    }
    throw error;
  }
}

export function openTasks(env = process.env) {
  const config = databaseConfig(env);
  const pool = new pg.Pool(config);
  pool.on('error', (error) => {
    console.error('Потеряно соединение с PostgreSQL.', error.code ?? '');
  });

  async function get(ownerId, id) {
    checkTaskId(id);
    const { rows } = await pool.query(
      `SELECT ${taskColumns} FROM tasks WHERE owner_id = $1 AND id = $2`,
      [ownerId, id],
    );
    if (!rows.length) throw new InputError('Задача не найдена.');
    return rows[0];
  }

  return {
    async create({ ownerId, conversationId, source, inputText, requestKey = null, replyToTaskId }) {
      const started = performance.now();
      const text = inputText.trim();
      if (!text) throw new InputError('Введите текст задачи.');
      if (text.includes('\0')) throw new InputError('Текст задачи содержит недопустимый символ.');

      if (replyToTaskId !== undefined) {
        const parent = await get(ownerId, replyToTaskId);
        if (conversationId !== undefined && conversationId !== parent.conversation_id) {
          throw new InputError(`Исходная задача находится в беседе ${parent.conversation_id}.`);
        }
        conversationId = parent.conversation_id;
      }
      checkConversationId(conversationId);

      const { rows } = await pool.query(
        `INSERT INTO tasks (owner_id, conversation_id, source, input_text, request_key, reply_to_task_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (owner_id, source, request_key) WHERE request_key IS NOT NULL
         DO NOTHING
         RETURNING ${taskColumns}`,
        [ownerId, conversationId, source, text, requestKey, replyToTaskId ?? null],
      );
      if (rows.length) {
        const [task] = rows;
        taskEvent(task, 'message.accepted', {
          source: task.source,
          duration_ms: elapsedMs(started),
          result: task.status,
        });
        return task;
      }

      const existing = await pool.query(
        `SELECT ${taskColumns} FROM tasks
         WHERE owner_id = $1 AND source = $2 AND request_key = $3`,
        [ownerId, source, requestKey],
      );
      return existing.rows[0];
    },

    async connectWorker() {
      const workerId = randomUUID();
      const client = new pg.Client(config);
      const lifetime = new AbortController();
      client.on('error', (error) => lifetime.abort(error));
      try {
        await client.connect();
        await client.query(
          'SELECT pg_advisory_lock(hashtextextended($1, 0))',
          [workerId],
        );
      } catch (error) {
        await client.end();
        throw error;
      }

      return {
        signal: lifetime.signal,
        claim: () => claimTask(client, workerId),

        async recoverInterrupted() {
          const started = performance.now();
          const { rows, rowCount } = await client.query(
            `UPDATE tasks
             SET status = 'failed', worker_id = NULL, result_text = NULL, error_message = $2
             WHERE status = 'running' AND worker_id IS DISTINCT FROM $1::uuid
               AND (worker_id IS NULL OR pg_try_advisory_xact_lock(hashtextextended(worker_id::text, 0)))
             RETURNING id, conversation_id, status, created_at, updated_at`,
            [workerId, 'Работа воркера прервана. Внешние действия могли выполниться.'],
          );
          for (const task of rows) responseEvent(task, started, 'worker_interrupted');
          return rowCount;
        },

        async isCancellationRequested(id) {
          const { rows } = await client.query(
            `SELECT cancel_requested_at IS NOT NULL AS requested FROM tasks
             WHERE id = $1 AND status = 'running' AND worker_id = $2`,
            [id, workerId],
          );
          return rows[0]?.requested === true;
        },

        async finish(id, { status, resultText = null, errorMessage = null }) {
          const { rows } = await client.query(
            `UPDATE tasks
             SET status = CASE WHEN cancel_requested_at IS NULL THEN $3 ELSE 'cancelled' END,
                 result_text = CASE WHEN cancel_requested_at IS NULL THEN $4 END,
                 error_message = CASE WHEN cancel_requested_at IS NULL THEN $5 END,
                 worker_id = NULL
             WHERE id = $1 AND status = 'running' AND worker_id = $2
             RETURNING ${taskColumns}`,
            [id, workerId, status, resultText, errorMessage],
          );
          return rows[0] ?? null;
        },

        close: () => client.end(),
      };
    },

    async requestCancel(ownerId, id) {
      const started = performance.now();
      checkTaskId(id);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: [task] } = await client.query(
          `SELECT ${taskColumns} FROM tasks WHERE owner_id = $1 AND id = $2 FOR UPDATE`,
          [ownerId, id],
        );
        if (!task) throw new InputError('Задача не найдена.');

        let result = task;
        if (task.status === 'pending' || (task.status === 'running' && !task.cancel_requested_at)) {
          const assignments = task.status === 'pending' ? "status = 'cancelled', " : '';
          const { rows } = await client.query(
            `UPDATE tasks SET ${assignments}cancel_requested_at = clock_timestamp()
             WHERE id = $1 RETURNING ${taskColumns}`,
            [id],
          );
          result = rows[0];
        }
        await client.query('COMMIT');
        if (task.status === 'pending') responseEvent(result, started);
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    get,

    async list(ownerId, conversationId, page = 1) {
      checkConversationId(conversationId);
      const pageNumber = Number(page);
      const offset = (pageNumber - 1) * pageSize;
      if (!/^[1-9]\d*$/u.test(String(page)) || !Number.isSafeInteger(offset)) {
        throw new InputError('Укажите целый номер страницы от 1.');
      }
      const { rows } = await pool.query(
        `SELECT id, conversation_id, source, status, created_at, started_at, updated_at, cancel_requested_at
         FROM tasks
         WHERE owner_id = $1 AND conversation_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT $3 OFFSET $4`,
        [ownerId, conversationId, pageSize + 1, offset],
      );
      return {
        tasks: rows.slice(0, pageSize),
        page: pageNumber,
        next_page: rows.length > pageSize ? pageNumber + 1 : null,
      };
    },

    close: () => pool.end(),
  };
}
