import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHistory, createMemories, openAgentDatabase } from '../src/agent-storage.js';
import { gatewayCosts } from '../src/gateway-costs.js';
import { connectMcpTools } from '../src/mcp-tools.js';
import { calendarTool, createParticipant2 } from '../src/participant-2.js';
import { normalizeMarketplaceOffers } from '../src/marketplace-offers.js';
import { createTaskCostsServer } from '../src/task-costs-server.js';

async function localServer(server, t) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('persists scoped history, state and searchable memories across DB connections', async (t) => {
  const task = { id: randomUUID(), owner_id: randomUUID(), conversation_id: 'demo' };
  const makeOptions = (ownerId = task.owner_id) => ({
    ownerId,
    embeddingVersion: 'fixture-v1',
    embed: async (text) => {
      if (/кошк/u.test(text)) return [0, 0, 1];
      if (/XLSX/u.test(text)) return [.9, .1, 0];
      return [1, 0, 0];
    },
  });
  let db = openAgentDatabase();
  t.after(async () => {
    await db.query('DELETE FROM agent_memories WHERE owner_id IN ($1, $2)', [task.owner_id, task.id]);
    await db.query('DELETE FROM agent_conversation_state WHERE owner_id = $1', [task.owner_id]);
    await db.query('DELETE FROM agent_history WHERE owner_id = $1', [task.owner_id]);
    await db.end();
  });
  const history = createHistory(db, task);
  const records = [
    { key: 'input', message: { role: 'user', content: 'Формат проекта?' } },
    { key: 'call', message: { role: 'assistant', tool_calls: [{ id: 'test-call' }] } },
    { key: 'output', message: { role: 'tool', tool_call_id: 'test-call', content: 'CSV' } },
  ];
  await history.append(records);
  await history.append(records);
  await history.saveState({ summary: 'Вопрос о формате.' });
  const memories = createMemories(db, makeOptions());
  const source = 'сообщение пользователя';
  await memories.put({ key: 'format', text: 'Предпочитаю CSV', source, sourceAt: '2025-01-01T10:00:00Z' });
  assert.equal((await memories.search('В каком формате выгружать?'))[0].text, 'Предпочитаю CSV');
  await memories.put({ key: 'format', text: 'Теперь XLSX', source, sourceAt: '2025-01-02T10:00:00Z' });
  assert.equal(await memories.put({ key: 'format', text: 'Устаревший CSV', source, sourceAt: '2025-01-01T10:00:00Z' }), null);
  await memories.put({ key: 'expired', text: 'Старая акция', source,
    sourceAt: '2020-01-01T00:00:00Z', expiresAt: '2020-01-02T00:00:00Z' });
  await createMemories(db, makeOptions(task.id)).put({ key: 'other', text: 'Своё предпочтение', source });

  await db.end();
  db = openAgentDatabase();
  const after = createHistory(db, task);
  assert.deepEqual((await after.load()).map(({ message }) => message), records.map(({ message }) => message));
  const tail = await after.load({ limit: 1 });
  assert.equal(tail[0].message.role, 'tool');
  assert.equal((await after.load({ beforeId: tail[0].id })).length, 2);
  assert.deepEqual(await after.loadState(), { summary: 'Вопрос о формате.' });
  assert.deepEqual(await createHistory(db, { ...task, conversation_id: 'new' }).load(), []);
  assert.deepEqual(await createHistory(db, { ...task, owner_id: task.id }).load(), []);
  const recalled = createMemories(db, makeOptions());
  const matches = await recalled.search('В каком формате выгружать?');
  assert.deepEqual(matches.map(({ text }) => text), ['Теперь XLSX']);
  assert.ok(matches[0].score >= .9);
  assert.deepEqual(await recalled.search('Как зовут кошку?'), []);
  assert.equal(await recalled.remove('format'), true);
  assert.equal(await recalled.remove('format'), false);
  assert.deepEqual(await recalled.search('Какой формат?'), []);
});

test('passes native calls and embeddings through the model client and reports task costs to the CLI', async (t) => {
  const db = openAgentDatabase();
  const task = { id: randomUUID(), owner_id: randomUUID(), conversation_id: 'gateway-test' };
  t.after(async () => {
    await db.query('DELETE FROM agent_model_calls WHERE task_id = $1', [task.id]);
    await db.end();
  });

  const calls = [];
  const participant = createParticipant2({
    db,
    env: { LITELLM_BASE_URL: 'http://example.test/v1', LITELLM_API_KEY: 'test-key' },
    async fetch(url, request) {
      assert.equal(request.headers.authorization, 'Bearer test-key');
      assert.equal(JSON.parse(request.headers['x-litellm-spend-logs-metadata']).task_id, task.id);
      const body = JSON.parse(request.body);
      calls.push({ path: url.pathname, body });
      return Response.json(url.pathname.endsWith('/embeddings')
        ? { data: [{ embedding: [1, 2, 3] }], usage: { total_tokens: 3 } }
        : { choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'tool-1' }] } }], usage: { total_tokens: 11 } },
      { headers: { 'x-litellm-response-cost': '2.5e-5', 'x-litellm-call-id': 'gateway-id' } });
    },
  });
  let traces = 0;
  const scoped = await participant.forTask(task, {
    runModel: (invoke) => { traces++; return invoke({ callId: randomUUID() }); },
  });
  t.after(() => scoped.close());
  assert.equal((await scoped.chat({ messages: [], tools: [{ type: 'function' }] })).choices[0].message.tool_calls[0].id, 'tool-1');
  assert.deepEqual(await scoped.embed('документ'), [1, 2, 3]);
  assert.equal(traces, 2);
  assert.deepEqual(calls.map(({ path, body }) => [path, body.model]),
    [['/v1/chat/completions', 'chat'], ['/v1/embeddings', 'embeddings']]);
  assert.deepEqual(calls[0].body.tools, [{ type: 'function' }]);

  const address = await localServer(createTaskCostsServer(db, 'fixture-cost-key'), t);
  const lookup = gatewayCosts({ GATEWAY_COSTS_URL: `${address}/costs`, GATEWAY_COSTS_TOKEN: 'fixture-cost-key' });
  assert.deepEqual(await lookup(task.id), { cost_status: 'reported', costs: [{ currency: 'USD', amount: '0.000050' }] });
  assert.deepEqual(await lookup(randomUUID()), { cost_status: 'missing' });
  assert.equal((await fetch(`${address}/costs?task_id=${task.id}`)).status, 401);
  const { rows } = await db.query('SELECT total_tokens FROM agent_model_calls WHERE task_id = $1 ORDER BY route', [task.id]);
  assert.deepEqual(rows.map(({ total_tokens }) => total_tokens), [11, 3]);
});

test('discovers and invokes paginated MCP tools and reports an unreachable server', async (t) => {
  const provider = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const inputSchema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  provider.setRequestHandler(ListToolsRequestSchema, async ({ params }) => params?.cursor
    ? { tools: [{ name: 'fail', inputSchema }] }
    : { tools: [{ name: 'echo', description: 'Echo a string', inputSchema }], nextCursor: 'second' });
  provider.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
    isError: params.name === 'fail', content: [{ type: 'text', text: params.arguments.text }],
  }));
  await provider.connect(transport);
  t.after(() => provider.close());
  const address = await localServer(createServer((request, response) => {
    if (request.url === '/mcp') return transport.handleRequest(request, response);
    response.writeHead(404).end();
  }), t);
  const mcp = await connectMcpTools({ fixture: { url: `${address}/mcp` }, missing: { url: `${address}/unavailable` } });
  t.after(() => mcp.close());
  assert.deepEqual(mcp.tools.map(({ name }) => name), ['fixture_echo', 'fixture_fail']);
  assert.deepEqual(mcp.tools[0].inputSchema, inputSchema);
  assert.deepEqual((await mcp.tools[0].run({ text: 'проверка' })).result.content, [{ type: 'text', text: 'проверка' }]);
  assert.equal((await mcp.tools[1].run({ text: 'ошибка' })).error.code, 'mcp_tool_error');
  assert.equal(mcp.errors[0]?.server, 'missing');
});

test('normalizes and filters offers without merging distinct sources', () => {
  const raw = { source: ' Shop ', title: 'USB   кабель ', price: 99, currency: 'rub',
    url: 'https://example.test/a?utm_source=x&utm_medium=y' };
  const result = normalizeMarketplaceOffers([
    raw, { ...raw, source: 'shop', price: 101, url: 'https://example.test/a' },
    { ...raw, source: 'Другой магазин' }, { ...raw, available: false },
    { ...raw, price: 999 }, { ...raw, currency: 'USD' }, { ...raw, source: 12 },
  ], { currency: 'RUB', maxPrice: 200 });
  assert.deepEqual(result.map(({ source, title, currency, url }) => [source, title, currency, url]), [
    ['Shop', 'USB кабель', 'RUB', 'https://example.test/a'],
    ['Другой магазин', 'USB кабель', 'RUB', 'https://example.test/a'],
  ]);
});

test('publishes the existing Google Calendar read operation as an agent tool', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: new URL(url), options });
    if (new URL(url).hostname === 'oauth2.googleapis.com') {
      return Response.json({ access_token: 'fixture-calendar', expires_in: 3600 });
    }
    return Response.json({
      items: [{ id: 'my-event', summary: 'Встреча', start: { date: '2030-01-03' }, end: { date: '2030-01-04' } }],
    });
  });
  const calendar = calendarTool({
    GOOGLE_CALENDAR_CLIENT_ID: 'fixture-id',
    GOOGLE_CALENDAR_CLIENT_SECRET: 'fixture-secret',
    GOOGLE_CALENDAR_REFRESH_TOKEN: 'fixture-refresh',
  });

  const value = await calendar.run({ pageToken: 'next-page' });
  assert.equal(value.ok, true);
  assert.equal(value.result.items[0].summary, 'Встреча');
  assert.equal(calls[1].options.method, 'GET');
  assert.equal(calls[1].url.searchParams.get('pageToken'), 'next-page');
  assert.equal(calls[1].url.searchParams.get('orderBy'), 'startTime');
  assert.ok(calls[1].url.searchParams.has('timeMin'));
});
