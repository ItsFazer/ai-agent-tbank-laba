import { randomUUID } from 'node:crypto';

export function gatewayConfiguration(env = process.env) {
  return {
    baseUrl: env.LITELLM_BASE_URL || 'http://127.0.0.1:4000/v1',
    apiKey: env.LITELLM_API_KEY?.trim(),
    chatModel: env.LITELLM_CHAT_ALIAS || 'chat',
    embeddingModel: env.LITELLM_EMBEDDING_ALIAS || 'embeddings',
    embeddingVersion: env.LITELLM_EMBEDDING_VERSION || env.LITELLM_UPSTREAM_EMBEDDING_MODEL || 'openai/text-embedding-3-small',
  };
}

function costFrom(headers) {
  const value = headers.get('x-litellm-response-cost')?.trim();
  return value && value.length <= 60 && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d{1,2})?$/iu.test(value) ? value : null;
}

function tokensFrom(payload) {
  const count = payload?.usage?.total_tokens;
  return Number.isInteger(count) && count >= 0 && count <= 2_147_483_647 ? count : null;
}

export function createModelGateway({ db, config = gatewayConfiguration(), fetch: request = fetch }) {
  const root = new URL(config.baseUrl);
  if (!['http:', 'https:'].includes(root.protocol) || root.username || root.password || root.search || root.hash) {
    throw new TypeError('Некорректный адрес LLM-шлюза.');
  }
  root.pathname = root.pathname.replace(/\/?$/u, '/');

  async function send(route, model, path, body, { taskId, callId = randomUUID(), signal } = {}) {
    if (!config.apiKey) throw new Error('В .env нужен рабочий ключ LITELLM_API_KEY.');
    const deadline = AbortSignal.timeout(45_000);
    const response = await request(new URL(path, root), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
        ...(taskId && { 'x-litellm-spend-logs-metadata': JSON.stringify({ task_id: taskId, call_id: callId }) }),
      },
      body: JSON.stringify({ ...body, model }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      deadline.throwIfAborted();
      if (response.ok) throw new Error('LLM-шлюз вернул некорректный JSON.', { cause: error });
    } finally {
      if (db && taskId) {
        await db.query(`
          INSERT INTO agent_model_calls (call_id, task_id, route, model, gateway_call_id, http_status, total_tokens, cost_usd)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (call_id) DO NOTHING
        `, [callId, taskId, route, model, response.headers.get('x-litellm-call-id'),
          response.status, tokensFrom(payload), costFrom(response.headers)]);
      }
    }

    if (!response.ok) throw new Error(`LLM-шлюз отклонил запрос (HTTP ${response.status}).`);
    return payload;
  }

  return {
    embeddingVersion: config.embeddingVersion,
    async chat(body, options) {
      const result = await send('chat', config.chatModel, 'chat/completions', { ...body, stream: false }, options);
      if (!Array.isArray(result?.choices) || !result.choices[0]?.message) {
        throw new Error('LLM-шлюз вернул некорректный ответ чата.');
      }
      return result;
    },
    async embed(input, options) {
      const result = await send('embeddings', config.embeddingModel, 'embeddings', { input }, options);
      const vector = result?.data?.[0]?.embedding;
      if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) {
        throw new Error('LLM-шлюз вернул некорректный эмбеддинг.');
      }
      return vector;
    },
  };
}
