import pg from 'pg';
import { databaseConfig } from './db.js';

const roles = new Set(['system', 'developer', 'user', 'assistant', 'tool']);

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\u0000')) {
    throw new TypeError(`Непустое текстовое поле: ${label}.`);
  }
  return value;
}

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Ожидается объект: ${label}.`);
  }
  return value;
}

function integer(value, label, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label}: целое число от 1 до ${max}.`);
  }
  return value;
}

function timestamp(value) {
  const date = value instanceof Date ? value : new Date(requiredText(value, 'дата'));
  if (!Number.isFinite(date.getTime())) throw new TypeError('Некорректная дата.');
  return date;
}

function unitVector(vector) {
  if (!Array.isArray(vector) || vector.length > 8192 || !vector.every(Number.isFinite)) {
    throw new TypeError('Ожидается числовой эмбеддинг длиной до 8192.');
  }
  const norm = Math.hypot(...vector);
  if (!norm || !Number.isFinite(norm)) throw new TypeError('Некорректная норма эмбеддинга.');
  return vector.map((value) => value / norm);
}

export function openAgentDatabase(env = process.env) {
  const pool = new pg.Pool(databaseConfig(env));
  pool.on('error', (error) => console.error('Ошибка соединения хранилища агента.', error.code ?? ''));
  return pool;
}

export function createHistory(db, { owner_id, conversation_id, id: taskId = null }) {
  const scope = [requiredText(owner_id, 'owner_id'), requiredText(conversation_id, 'conversation_id')];

  return {
    async append(messages) {
      if (!Array.isArray(messages)) throw new TypeError('История принимает массив записей.');
      if (!messages.length) return;
      const batch = messages.map(({ message, key }) => {
        if (!roles.has(object(message, 'message').role)) throw new TypeError('Некорректная роль сообщения.');
        if (key !== undefined) {
          requiredText(key, 'key');
          if (taskId === null) throw new TypeError('Для ключа повтора нужен ID задачи.');
        }
        return { message, entry_key: key ?? null };
      });
      await db.query(`
        INSERT INTO agent_history (owner_id, conversation_id, task_id, entry_key, message)
        SELECT $1, $2, $3, item->>'entry_key', item->'message'
        FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY AS entries(item, ordinality)
        ORDER BY ordinality
        ON CONFLICT (owner_id, conversation_id, task_id, entry_key) DO NOTHING
      `, [...scope, taskId, JSON.stringify(batch)]);
    },

    async load({ limit = 100, beforeId = null } = {}) {
      const { rows } = await db.query(`
        SELECT * FROM (
          SELECT id, task_id, message, created_at
          FROM agent_history
          WHERE owner_id = $1 AND conversation_id = $2 AND ($4::bigint IS NULL OR id < $4)
          ORDER BY id DESC LIMIT $3
        ) AS latest ORDER BY id
      `, [...scope, integer(limit, 'limit', 500), beforeId]);
      return rows;
    },

    async loadState() {
      const { rows } = await db.query(
        'SELECT state FROM agent_conversation_state WHERE owner_id = $1 AND conversation_id = $2', scope,
      );
      return rows[0]?.state ?? null;
    },

    async saveState(state) {
      await db.query(`
        INSERT INTO agent_conversation_state (owner_id, conversation_id, state)
        VALUES ($1, $2, $3)
        ON CONFLICT (owner_id, conversation_id)
        DO UPDATE SET state = excluded.state, updated_at = now()
      `, [...scope, JSON.stringify(object(state, 'state'))]);
    },
  };
}

export function createMemories(db, { ownerId, embed, embeddingVersion }) {
  requiredText(ownerId, 'ownerId');
  requiredText(embeddingVersion, 'embeddingVersion');

  return {
    async put({ key, text, source, sourceAt = new Date(), expiresAt = null }) {
      requiredText(key, 'key');
      requiredText(text, 'text');
      requiredText(source, 'source');
      const date = timestamp(sourceAt);
      const expires = expiresAt === null ? null : timestamp(expiresAt);
      if (expires && expires <= date) throw new RangeError('Дата истечения должна быть позже даты источника.');
      const vector = unitVector(await embed(text));
      const { rows } = await db.query(`
        INSERT INTO agent_memories (owner_id, memory_key, text, source, source_at, expires_at, embedding, embedding_version)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (owner_id, memory_key) DO UPDATE SET
          text = excluded.text, source = excluded.source, source_at = excluded.source_at,
          expires_at = excluded.expires_at, embedding = excluded.embedding,
          embedding_version = excluded.embedding_version, updated_at = now()
        WHERE excluded.source_at >= agent_memories.source_at
        RETURNING memory_key AS key, text, source, source_at, expires_at
      `, [ownerId, key, text, source, date, expires, vector, embeddingVersion]);
      return rows[0] ?? null;
    },

    async remove(key) {
      const result = await db.query(
        'DELETE FROM agent_memories WHERE owner_id = $1 AND memory_key = $2',
        [ownerId, requiredText(key, 'key')],
      );
      return result.rowCount === 1;
    },

    async search(query, { limit = 3, minScore = 0.65 } = {}) {
      requiredText(query, 'query');
      integer(limit, 'limit', 20);
      if (!Number.isFinite(minScore) || minScore < -1 || minScore > 1) {
        throw new RangeError('minScore должен быть между -1 и 1.');
      }
      const { rows } = await db.query(`
        SELECT memory_key AS key, text, source, source_at, expires_at, embedding
        FROM agent_memories
        WHERE owner_id = $1 AND embedding_version = $2 AND (expires_at IS NULL OR expires_at > now())
        ORDER BY source_at DESC, memory_key
      `, [ownerId, embeddingVersion]);
      if (!rows.length) return [];

      const vector = unitVector(await embed(query));
      return rows.filter(({ embedding }) => embedding.length === vector.length)
        .map(({ embedding, ...memory }) => {
          const similarity = embedding.reduce((sum, value, index) => sum + value * vector[index], 0);
          return { ...memory, score: Math.max(-1, Math.min(1, similarity)) };
        })
        .filter(({ score }) => score >= minScore)
        .sort((left, right) => right.score - left.score)
        .slice(0, limit);
    },
  };
}
