import { createServer } from 'node:http';

export function fixtureUpstream() {
  return createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const base = { model: input.model, usage: { prompt_tokens: 18, total_tokens: 18 } };

    function send(status, value) {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    }

    if (request.url === '/v1/embeddings') {
      return send(200, {
        ...base, object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [.9, .1, .2] }],
      });
    }
    if (request.url === '/v1/chat/completions') {
      const firstPass = input.tools?.length && !input.messages.some(({ role }) => role === 'tool');
      const message = { role: 'assistant', content: firstPass ? null : 'Ответ тестовой модели.' };
      if (firstPass) {
        message.tool_calls = [{
          id: 'call_fixture', type: 'function',
          function: { name: input.tools[0].function.name, arguments: '{}' },
        }];
      }
      return send(200, {
        ...base, id: 'chatcmpl-fixture', object: 'chat.completion', created: 1,
        usage: { ...base.usage, completion_tokens: 6, total_tokens: 24 },
        choices: [{ index: 0, message, finish_reason: firstPass ? 'tool_calls' : 'stop' }],
      });
    }
    send(404, { error: { message: 'Unknown fixture endpoint', type: 'invalid_request_error' } });
  });
}

if (import.meta.main) fixtureUpstream().listen(8080, '0.0.0.0');
