import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { openAgentDatabase } from './agent-storage.js';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

export function createTaskCostsServer(db, token) {
  if (!token?.trim()) throw new Error('Задайте GATEWAY_COSTS_TOKEN для сервера расходов.');
  const expected = Buffer.from(`Bearer ${token}`);
  return createServer(async (request, response) => {
    function send(status, value) {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value));
    }

    try {
      const supplied = Buffer.from(request.headers.authorization ?? '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return send(401, { error: 'Требуется ключ расходов.' });
      }
      const url = new URL(request.url, 'http://localhost');
      if (request.method !== 'GET' || url.pathname !== '/costs') {
        return send(404, { error: 'Маршрут не найден.' });
      }
      const taskId = url.searchParams.get('task_id');
      if (!uuid.test(taskId ?? '')) return send(400, { error: 'Нужен task_id формата UUID.' });
      const { rows: [{ amount }] } = await db.query(
        'SELECT sum(cost_usd)::text AS amount FROM agent_model_calls WHERE task_id = $1', [taskId],
      );
      if (amount === null) return send(404, { error: 'Расходы задачи отсутствуют.' });
      send(200, { task_id: taskId, costs: [{ currency: 'USD', amount }] });
    } catch (error) {
      console.error('Ошибка чтения расходов.', error.code ?? '');
      send(503, { error: 'Расходы недоступны.' });
    }
  });
}

if (import.meta.main) {
  const db = openAgentDatabase();
  const server = createTaskCostsServer(db, process.env.GATEWAY_COSTS_TOKEN);
  server.listen(Number(process.env.GATEWAY_COSTS_PORT || 4001), process.env.GATEWAY_COSTS_BIND || '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => db.end()));
  }
}
