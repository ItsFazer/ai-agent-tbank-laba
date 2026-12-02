import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const timeout = 15_000;

export function configuredMcpServers(env = process.env) {
  const sources = JSON.parse(env.MCP_SERVERS_JSON || '{}');
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) {
    throw new TypeError('MCP_SERVERS_JSON должен содержать объект серверов.');
  }
  if (!env.GITHUB_MCP_TOKEN?.trim()) return sources;

  return {
    ...sources,
    github: {
      url: 'https://api.githubcopilot.com/mcp/',
      tokenEnv: 'GITHUB_MCP_TOKEN',
      headers: { 'X-MCP-Readonly': 'true', 'X-MCP-Toolsets': 'repos,issues,pull_requests' },
    },
  };
}

function transportFor(config, env) {
  if (config.command) {
    const forwarded = {};
    for (const name of config.env ?? []) {
      if (env[name] !== undefined) forwarded[name] = env[name];
    }
    return new StdioClientTransport({
      command: config.command, args: config.args ?? [], env: forwarded, stderr: 'ignore',
    });
  }

  const url = new URL(config.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Некорректный URL MCP.');
  }
  const headers = new Headers(config.headers);
  if (config.tokenEnv) {
    const token = env[config.tokenEnv]?.trim();
    if (!token) throw new Error('В окружении отсутствует токен MCP.');
    headers.set('authorization', `Bearer ${token}`);
  }
  return new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: 'error' } });
}

async function listTools(client, signal) {
  const tools = [];
  const cursors = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { timeout, signal });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new Error('Некорректная пагинация MCP.');
    cursors.add(cursor);
  } while (cursor);
  return tools;
}

export async function connectMcpTools(configurations, { signal, env = process.env } = {}) {
  const active = [];
  const errors = [];
  const names = new Set();
  const tools = [];
  try {
    for (const [server, config] of Object.entries(configurations)) {
      signal?.throwIfAborted();
      const client = new Client({ name: 'burmalda', version: '1.0.0' });
      try {
        if (!/^[a-zA-Z0-9_-]+$/u.test(server)) throw new Error('Некорректное имя сервера.');
        await client.connect(transportFor(config, env), { timeout, signal });
        const catalog = await listTools(client, signal);
        const entries = catalog.map(({ name, description, inputSchema, outputSchema }) => ({
          name: `${server}_${name}`.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 64),
          description: description ?? `Инструмент ${name} сервера ${server}.`,
          inputSchema,
          outputSchema,
          async run(args, context = {}) {
            try {
              const result = await client.callTool({ name, arguments: args }, undefined, {
                timeout, signal: context.signal ?? signal,
              });
              if (result.isError) {
                return {
                  ok: false, error: {
                    code: 'mcp_tool_error', message: `Сервер ${server} сообщил об ошибке инструмента ${name}.`,
                    details: result.content,
                  },
                };
              }
              return { ok: true, result: { content: result.content, structuredContent: result.structuredContent } };
            } catch (error) {
              (context.signal ?? signal)?.throwIfAborted();
              return { ok: false, error: { code: 'mcp_unavailable', message: `Вызов инструмента ${server}/${name} не удался.` } };
            }
          },
        }));

        const localNames = new Set(entries.map(({ name }) => name));
        if (localNames.size !== entries.length || [...localNames].some((name) => names.has(name))) {
          throw new Error('Конфликт имён инструментов MCP.');
        }
        active.push(client);
        tools.push(...entries);
        for (const name of localNames) names.add(name);
      } catch {
        await client.close().catch(() => {});
        signal?.throwIfAborted();
        errors.push({ server, code: 'mcp_connect_error', message: `Не удалось подключиться к MCP-серверу ${server}.` });
      }
    }
  } catch (error) {
    await Promise.allSettled(active.map((client) => client.close()));
    throw error;
  }

  return { tools, errors, close: () => Promise.allSettled(active.map((client) => client.close())) };
}
