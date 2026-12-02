import { openAgentDatabase } from './agent-storage.js';
import { createModelGateway } from './model-gateway.js';
import { traceCall } from './task-events.js';
import { openTasks, taskSettings } from './tasks.js';

const taskId = process.argv[2];
if (!taskId) throw new Error('Передайте UUID задачи, созданной через cli create.');

const db = openAgentDatabase();
const tasks = openTasks();
const signal = AbortSignal.timeout(90_000);
const gateway = createModelGateway({ db });
const name = 'demo_check';
const tools = [{
  type: 'function',
  function: {
    name,
    description: 'Возвращает контрольную строку для проверки связи с инструментом.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
}];

try {
  const task = await tasks.get(taskSettings().ownerId, taskId);
  const modelCall = (invoke) => traceCall(task, 'model', signal, (call) => invoke({ ...call, taskId: task.id }));
  const messages = [{ role: 'user', content: 'Вызови demo_check и сообщи его результат.' }];
  const first = await modelCall((options) => gateway.chat({
    messages, tools, tool_choice: { type: 'function', function: { name } },
  }, options));
  const assistant = first.choices[0].message;
  const toolCall = assistant.tool_calls?.[0];
  if (assistant.tool_calls?.length !== 1 || toolCall?.function?.name !== name || !toolCall.id) {
    throw new Error('Модель не вернула ожидаемый нативный вызов demo_check.');
  }
  console.log(`Модель запросила инструмент: ${name}`);

  const result = await traceCall(task, 'tool', signal, () => 'Связь с инструментом работает.');
  const completed = await modelCall((options) => gateway.chat({
    messages: [
      ...messages,
      { role: 'assistant', content: assistant.content ?? null, tool_calls: assistant.tool_calls },
      { role: 'tool', tool_call_id: toolCall.id, content: result },
    ],
  }, options));
  if (!completed.choices[0].message.content) throw new Error('Отсутствует финальный текст модели.');
  console.log(`Ответ после инструмента: ${completed.choices[0].message.content}`);
  const embedding = await modelCall((options) => gateway.embed('Проверочный эмбеддинг', options));
  console.log(`Эмбеддинг: ${embedding.length} чисел`);
} finally {
  await Promise.all([db.end(), tasks.close()]);
}
