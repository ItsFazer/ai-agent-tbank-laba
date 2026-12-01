import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { InputError, openTasks, taskSettings } from './tasks.js';
import { costDashboard, formatCostDashboard } from './cost-dashboard.js';
import { executionMs, followTask, formatTask, isActive, queueError, taskStatusLabel } from './task-view.js';

const usage = `npm run --silent cli -- ask ["Текст задачи"] [--conversation ID] [--reply-to UUID]
npm run --silent cli -- create "Текст задачи" [--conversation ID] [--reply-to UUID] [--json|--human]
npm run --silent cli -- get UUID [--json|--human]
npm run --silent cli -- cancel UUID [--json|--human]
npm run --silent cli -- list [--conversation ID] [--page N] [--json|--human]
npm run --silent cli -- costs [UUID | --conversation ID [--page N]] [--json|--human]`;

async function readInput(positionals) {
  if (positionals.length) return positionals.join(' ');
  if (process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const reading = new AbortController();
    prompt.on('SIGINT', () => reading.abort());
    prompt.on('close', () => reading.abort());
    try {
      return await prompt.question('Введите текст задачи: ', { signal: reading.signal });
    } catch (error) {
      if (reading.signal.aborted) throw new InputError('Ввод задачи прерван.');
      throw error;
    } finally {
      prompt.close();
    }
  }

  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function printTask(task, options) {
  console.log(formatTask(task, options));
  if (isActive(task) && !task.cancel_requested_at) {
    console.log(`Отмена: npm run --silent cli -- cancel ${task.id}`);
  }
}

async function ask(tasks, taskInput) {
  const { ownerId } = taskInput;
  const waiting = new AbortController();
  const stop = () => waiting.abort();
  process.on('SIGINT', stop);
  try {
    const task = await tasks.create(taskInput);
    printTask(task, { showInput: false });
    console.log('Нажмите Ctrl+C, чтобы запросить отмену.');
    let final;
    try {
      final = await followTask(tasks, ownerId, task, {
        signal: waiting.signal,
        onChange: (current) => console.log(formatTask(current, { showInput: false })),
      });
    } catch (error) {
      if (!waiting.signal.aborted) throw error;
      final = await tasks.requestCancel(ownerId, task.id);
      console.log(formatTask(final, { showInput: false }));
    }
    if (final.status === 'failed') process.exitCode = 1;
    else if (final.status === 'cancelled' || isActive(final)) process.exitCode = 130;
  } finally {
    process.off('SIGINT', stop);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') {
    console.log(usage);
    return;
  }

  const options = {};
  if (['ask', 'create', 'list', 'costs'].includes(command)) options.conversation = { type: 'string' };
  if (command === 'ask' || command === 'create') options['reply-to'] = { type: 'string' };
  if (command !== 'ask') {
    options.json = { type: 'boolean' };
    options.human = { type: 'boolean' };
  }
  if (command === 'list' || command === 'costs') options.page = { type: 'string' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (values.json && values.human) throw new InputError('Выберите один формат: --json или --human.');
  const { ownerId, conversationId: defaultConversation } = taskSettings();
  const conversationId = values.conversation ?? defaultConversation;
  const replyToTaskId = values['reply-to'];
  const taskInput = {
    ownerId,
    conversationId: replyToTaskId === undefined ? conversationId : values.conversation,
    source: 'cli',
    replyToTaskId,
  };
  const tasks = openTasks();

  try {
    let result;
    switch (command) {
      case 'ask':
        await ask(tasks, { ...taskInput, inputText: await readInput(positionals) });
        return;
      case 'create':
        if (!positionals.length) throw new InputError(usage);
        result = await tasks.create({
          ...taskInput, inputText: positionals.join(' '),
        });
        break;
      case 'get':
        if (positionals.length !== 1) throw new InputError(usage);
        result = await tasks.get(ownerId, positionals[0]);
        break;
      case 'cancel':
        if (positionals.length !== 1) throw new InputError(usage);
        result = await tasks.requestCancel(ownerId, positionals[0]);
        break;
      case 'list':
        if (positionals.length) throw new InputError(usage);
        result = await tasks.list(ownerId, conversationId, values.page);
        break;
      case 'costs': {
        if (positionals.length > 1 ||
            (positionals.length && (values.conversation !== undefined || values.page !== undefined))) {
          throw new InputError(usage);
        }
        const page = positionals.length
          ? { tasks: [await tasks.get(ownerId, positionals[0])] }
          : await tasks.list(ownerId, conversationId, values.page);
        result = await costDashboard(page);
        break;
      }
      default:
        throw new InputError(usage);
    }
    if (values.json || (!values.human && !process.stdout.isTTY)) {
      if (command === 'get') result.execution_ms = executionMs(result);
      console.log(JSON.stringify(result, null, 2));
    } else if (command === 'costs') {
      console.log(formatCostDashboard(result));
    } else if (command === 'list') {
      console.log(`Беседа ${conversationId} · страница ${result.page}`);
      for (const task of result.tasks) console.log(`${task.id} · ${taskStatusLabel(task)} · ${task.source}`);
      if (!result.tasks.length) console.log('На этой странице задач нет.');
      if (result.next_page) console.log(`Следующая страница: ${result.next_page}`);
    } else {
      printTask(result);
    }
  } finally {
    await tasks.close();
  }
}

try {
  await main();
} catch (error) {
  process.exitCode = 1;
  if (error.code?.startsWith('ERR_PARSE_ARGS')) {
    console.error('Проверьте параметры команды.');
    console.error(usage);
  } else {
    console.error(error instanceof InputError ? error.message : queueError);
  }
}
