import { createHistory, createMemories } from './agent-storage.js';
import { createModelGateway, gatewayConfiguration } from './model-gateway.js';
import { configuredMcpServers, connectMcpTools } from './mcp-tools.js';
import { openGoogleCalendar } from './google-calendar.js';

const string = { type: 'string' };
const path = { type: 'string', minLength: 1 };

function tool(name, description, properties, required, handler) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    async run(args, { signal } = {}) {
      try {
        signal?.throwIfAborted();
        const result = await handler(args, signal);
        return { ok: true, result };
      } catch (error) {
        signal?.throwIfAborted();
        return { ok: false, error: { code: 'tool_error', message: error.message } };
      }
    },
  };
}

export function workspaceTools(files) {
  return [
    tool('file_read', 'Прочитать текстовый файл UTF-8 по относительному пути в /workspace.',
      { path }, ['path'], async ({ path }) => ({ path, text: await files.readText(path) })),
    tool('file_write', 'Создать текстовый файл UTF-8 или заменить его содержимое в /workspace.',
      { path, text: string }, ['path', 'text'], async ({ path, text }) => {
        await files.writeText(path, text);
        return { path };
      }),
    tool('directory_list', 'Показать содержимое каталога в /workspace. По умолчанию корень.',
      { path }, [], ({ path }) => files.list(path)),
    tool('directory_tree', 'Показать дерево каталога в /workspace. По умолчанию корень и глубина 3.',
      { path, depth: { type: 'integer', minimum: 1, maximum: 5 } }, [],
      ({ path, depth }) => files.tree(path, depth)),
  ];
}

export function calendarTool(env, defaultSignal) {
  return tool('calendar_list_upcoming', 'Показать ближайшие события основного календаря Google.',
    { pageToken: string }, [], ({ pageToken }, signal) =>
      openGoogleCalendar(env, { signal: signal ?? defaultSignal }).list(new Date().toISOString(), pageToken));
}

export function createParticipant2({ db, env = process.env, fetch }) {
  const gateway = createModelGateway({ db, config: gatewayConfiguration(env), fetch });

  return {
    async forTask(task, { signal, runModel = (invoke) => invoke({ signal }), files } = {}) {
      const mcp = await connectMcpTools(configuredMcpServers(env), { signal, env });
      const chat = (body) => runModel((call) => gateway.chat(body, { ...call, taskId: task.id }));
      const embed = (text) => runModel((call) => gateway.embed(text, { ...call, taskId: task.id }));
      return {
        chat,
        embed,
        history: createHistory(db, task),
        memories: createMemories(db, { ownerId: task.owner_id, embed, embeddingVersion: gateway.embeddingVersion }),
        tools: [
          ...(files ? workspaceTools(files) : []),
          ...(env.GOOGLE_CALENDAR_REFRESH_TOKEN ? [calendarTool(env, signal)] : []),
          ...mcp.tools,
        ],
        toolErrors: mcp.errors,
        close: mcp.close,
      };
    },
  };
}
