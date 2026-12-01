import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { databaseConfig } from '../src/db.js';
import { openTasks, taskSettings } from '../src/tasks.js';
import { handleTelegramUpdate } from '../src/telegram-bot.js';
import { runTask } from '../src/worker.js';

const exec = promisify(execFile);

test('owner configuration supports Telegram linking and existing task IDs', () => {
  assert.equal(taskSettings({}).ownerId, 'local-owner');
  assert.equal(taskSettings({ TELEGRAM_OWNER_USER_ID: '123' }).ownerId, 'telegram:123');
  assert.equal(taskSettings({ TELEGRAM_OWNER_USER_ID: '123', TASK_OWNER_ID: 'legacy' }).ownerId, 'legacy');
  assert.throws(() => taskSettings({ TELEGRAM_OWNER_USER_ID: 'invalid' }), /TELEGRAM_OWNER_USER_ID/);
});

test('CLI and Telegram share tasks, conversation access, cancellation and replies', async (t) => {
  const database = `interfaces_${randomUUID().replaceAll('-', '')}`;
  const env = { ...process.env, POSTGRES_DB: database, TELEGRAM_OWNER_USER_ID: '123',
    TASK_OWNER_ID: '', TASK_CONVERSATION_ID: 'default' };
  const otherEnv = { ...env, TELEGRAM_OWNER_USER_ID: '456' };
  const settings = { ...taskSettings(env), botId: 11, botUsername: 'test_bot' };
  const { ownerId } = settings;
  const admin = new pg.Client(databaseConfig());
  await admin.connect();
  let created = false;
  let tasks;
  let worker;
  const run = (file, args, overrides = env) => exec(process.execPath, [file, ...args], {
    env: overrides, timeout: 10000,
  });
  const cli = async (...args) => JSON.parse((await run('src/cli.js', [...args, '--json'])).stdout);

  let messageId = 0;
  async function telegram(text, { sender = 123, type = 'private', callback, account = settings } = {}) {
    const messages = [];
    const chat = { id: sender, type };
    const from = { id: sender };
    const update = callback
      ? { callback_query: { id: String(++messageId), data: callback, from, message: { chat } } }
      : { message: { message_id: ++messageId, text, from, chat } };
    await handleTelegramUpdate(update, {
      tasks, settings: account,
      sendMessage: (_chatId, text, keyboard) => { messages.push({ text, keyboard }); },
      answerCallback: () => {}, watchTask: () => {},
    });
    return messages[0];
  }
  const taskId = ({ text }) => /^Задача ([\da-f-]+)/u.exec(text)[1];
  async function complete(id, answer) {
    const task = await worker.claim();
    assert.equal(task.id, id);
    const handler = typeof answer === 'function' ? answer : () => answer;
    const result = await runTask(worker, task, { runAgent: handler });
    assert.equal(result.status, 'succeeded', result.error_message);
    return result;
  }

  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    const oldDb = new pg.Client(databaseConfig(env));
    await oldDb.connect();
    let oldId;
    try {
      const directory = new URL('../migrations/', import.meta.url);
      const files = (await readdir(directory)).filter((name) => /^00[124]_/u.test(name)).sort();
      for (const file of files) await oldDb.query(await readFile(new URL(file, directory), 'utf8'));
      const { rows: [oldTask] } = await oldDb.query(`
        INSERT INTO tasks (owner_id, conversation_id, source, input_text)
        VALUES ('local-owner', 'default', 'cli', 'legacy') RETURNING id`);
      oldId = oldTask.id;
      const gap = { stderr: /Пропущена 003_add_task_lifecycle\.sql.*tasks_status_transition/u };
      await assert.rejects(run('src/migrate.js', []), gap);
      await assert.rejects(run('src/migrate.js', ['--baseline', '004']), gap);
      const journal = await oldDb.query('SELECT filename FROM schema_migrations');
      assert.equal(journal.rowCount, 0);

      const lifecycle = await readFile(new URL('003_add_task_lifecycle.sql', directory), 'utf8');
      const triggerStart = lifecycle.indexOf('CREATE TRIGGER');
      await oldDb.query(lifecycle.slice(0, triggerStart));
      await assert.rejects(run('src/migrate.js', []), {
        stderr: /Применена частично 003_add_task_lifecycle\.sql.*tasks_status_transition/u,
      });
      await oldDb.query(lifecycle.slice(triggerStart));
      await assert.rejects(run('src/migrate.js', []), { stderr: /например --baseline 004/u });
      await assert.rejects(run('src/migrate.js', ['--baseline', '002']), {
        stderr: /найдены объекты более поздней миграции 004_add_task_cancellation_and_recovery\.sql/u,
      });
    } finally {
      await oldDb.end();
    }
    await run('src/migrate.js', ['--baseline', '004']);
    const legacy = await run('src/cli.js', ['cancel', oldId, '--json'], { ...env, TASK_OWNER_ID: 'local-owner' });
    assert.equal(JSON.parse(legacy.stdout).reply_to_task_id, null);
    tasks = openTasks(env);
    worker = await tasks.connectWorker();

    const submission = await run('src/cli.js', ['create', 'Проверь погоду',
      '--conversation', 'weather', '--json']);
    const cliTask = JSON.parse(submission.stdout);
    const openedInTelegram = await telegram(`/task ${cliTask.id}`);
    assert.match(openedInTelegram.text, /ожидает/);
    const events = [JSON.parse(submission.stderr)];
    const logger = t.mock.method(console, 'error', (line) => events.push(JSON.parse(line)));
    try {
      const task = await worker.claim();
      assert.equal(task.id, cliTask.id);
      await runTask(worker, task, {
        async runAgent(_task, { runModel, execute }) {
          const command = await runModel(({ callId }) => {
            assert.equal(callId, events.at(-1).call_id);
            return 'Тестовая команда';
          });
          const output = await execute(command);
          assert.equal(output.exitCode, 23);
          return runModel(() => 'Первый ответ');
        },
        execute(input, { callId }) {
          assert.equal(input, 'Тестовая команда');
          assert.equal(callId, events.at(-1).call_id);
          return { status: 'exited', exitCode: 23, stderr: 'Закрытая диагностика' };
        },
      });
    } finally {
      logger.mock.restore();
    }
    assert.deepEqual(events.map(({ event, result }) => [event, result]), [
      ['message.accepted', 'pending'],
      ['model.started', undefined], ['model.finished', 'succeeded'],
      ['tool.started', undefined], ['tool.finished', 'failed'],
      ['model.started', undefined], ['model.finished', 'succeeded'],
      ['response.finished', 'succeeded'],
    ]);
    for (const event of events) {
      assert.equal(event.task_id, cliTask.id);
      assert.equal(event.conversation_id, 'weather');
      if (event.result) {
        assert.ok(Number.isFinite(event.duration_ms) && event.duration_ms >= 0);
        assert.equal(event.duration_ms, Number(event.duration_ms.toFixed(2)));
      }
    }
    const starts = [events[1], events[3], events[5]];
    assert.equal(new Set(starts.map(({ call_id }) => call_id)).size, starts.length);
    for (const [index, start] of starts.entries()) {
      assert.ok(start.call_id);
      assert.equal(start.call_id, events[2 + index * 2].call_id);
    }
    assert.equal(events[4].exit_code, 23);
    assert.ok(events.at(-1).total_duration_ms >= 0);
    assert.doesNotMatch(JSON.stringify(events), /Проверь погоду|Первый ответ|Закрытая диагностика/u);
    assert.match((await telegram(`/task ${cliTask.id}`)).text, /Первый ответ/);
    const telegramFollowup = taskId(await telegram('/new weather Проверь прогноз на выходные'));
    assert.equal((await cli('get', telegramFollowup)).conversation_id, cliTask.conversation_id);
    await complete(telegramFollowup, 'Для какого города?');
    assert.equal((await cli('get', telegramFollowup)).result_text, 'Для какого города?');
    const cliReply = await cli('create', 'Казань', '--reply-to', telegramFollowup);
    await complete(cliReply.id, async (task) => {
      assert.equal(task.reply_to_task_id, telegramFollowup);
      assert.equal(task.owner_id, ownerId);
      assert.equal(task.conversation_id, 'weather');
      assert.equal((await tasks.get(task.owner_id, task.reply_to_task_id)).result_text, 'Для какого города?');
      return `Вы указали город ${task.input_text}.`;
    });
    assert.match((await telegram(`/task ${cliReply.id}`)).text, /Вы указали город Казань/);

    const tgTask = taskId(await telegram('/new plans Проверь планы'));
    assert.equal((await cli('get', tgTask)).status, 'pending');
    await complete(tgTask, 'Планы найдены');
    assert.equal((await cli('get', tgTask)).result_text, 'Планы найдены');
    const cliFollowup = await cli('create', 'Сузь поиск', '--conversation', 'plans');
    assert.match((await telegram(`/task ${cliFollowup.id}`)).text, /Беседа: plans/);
    await complete(cliFollowup.id, 'На какой день?');
    assert.match((await telegram(`/task ${cliFollowup.id}`)).text, /На какой день\?/);
    const telegramReply = taskId(await telegram(`/reply ${cliFollowup.id} Понедельник`));
    await complete(telegramReply, (task) => {
      assert.equal(task.reply_to_task_id, cliFollowup.id);
      assert.equal(task.conversation_id, 'plans');
      return `Проверяю планы на день ${task.input_text}.`;
    });
    assert.equal((await cli('get', telegramReply)).result_text, 'Проверяю планы на день Понедельник.');

    const pending = await cli('create', 'Отменить в Telegram', '--conversation', 'plans');
    const { keyboard } = await telegram(`/task ${pending.id}`);
    const callback = keyboard.inline_keyboard[0][0].callback_data;
    assert.equal(await telegram('', { sender: 456, callback }), undefined);
    assert.equal((await cli('get', pending.id)).status, 'pending');
    assert.match((await telegram('', { callback })).text, /отменена/);
    const cancelledInQueue = await cli('get', pending.id);
    assert.equal(cancelledInQueue.status, 'cancelled');
    assert.equal(cancelledInQueue.execution_ms, null);

    const activeId = taskId(await telegram('/new plans Отменить в CLI'));
    const active = await worker.claim();
    assert.equal(active.id, activeId);
    const running = runTask(worker, active, {
      runAgent: (_task, { signal }) => delay(5000, 'unexpected result', { signal }),
    });
    assert.equal((await cli('cancel', activeId)).status, 'running');
    assert.equal((await running).status, 'cancelled');
    assert.match((await telegram(`/task ${activeId}`)).text, /отменена/);

    const failedId = taskId(await telegram('/new weather Проверка ошибки модели'));
    const failedTask = await worker.claim();
    assert.equal(failedTask.id, failedId);
    const failureEvents = [];
    const failureLogger = t.mock.method(console, 'error', (line) => failureEvents.push(JSON.parse(line)));
    try {
      await runTask(worker, failedTask, {
        runAgent: (_task, { runModel }) => runModel(async () => {
          await delay(20);
          throw new Error('Модель недоступна');
        }),
      });
    } finally {
      failureLogger.mock.restore();
    }
    const failed = await cli('get', failedId);
    assert.equal(failed.error_message, 'Модель недоступна');
    assert.ok(failed.execution_ms >= 20);
    const failedInTelegram = (await telegram(`/task ${failedId}`)).text;
    const failedInCli = (await run('src/cli.js', ['get', failedId, '--human'])).stdout;
    for (const view of [failedInTelegram, failedInCli]) {
      assert.ok(view.includes(failedId));
      assert.match(view, /Время выполнения: .+\n[\s\S]*Ошибка: Модель недоступна/u);
    }
    assert.deepEqual(failureEvents.filter(({ task_id }) => task_id === failedId)
      .map(({ event, result }) => [event, result]), [
      ['model.started', undefined], ['model.finished', 'failed'], ['response.finished', 'failed'],
    ]);
    assert.equal(failureEvents.at(-1).reason, 'agent_error');

    const controlCost = [{ currency: 'USD', amount: '0.001230' }];
    const failedCost = [{ currency: 'USD', amount: '0.000045' }];
    const zeroCost = [{ currency: 'USD', amount: '0.000000' }];
    const gatewayRows = new Map([
      [cliTask.id, controlCost], [failedId, failedCost], [telegramFollowup, zeroCost],
    ]);
    const gatewayQueries = [];
    const gateway = createServer((request, response) => {
      if (request.headers.authorization !== 'Bearer test-cost-token') {
        response.writeHead(401).end();
        return;
      }
      const taskId = new URL(request.url, 'http://localhost').searchParams.get('task_id');
      gatewayQueries.push(taskId);
      const costs = gatewayRows.get(taskId);
      if (!costs) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ task_id: taskId, costs }));
    });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    try {
      const gatewayEnv = { ...env, GATEWAY_COSTS_URL: `http://127.0.0.1:${gateway.address().port}/costs`,
        GATEWAY_COSTS_TOKEN: 'test-cost-token' };
      const report = async (args, settings = gatewayEnv) =>
        run('src/cli.js', ['costs', ...args], settings);
      const single = JSON.parse((await report([cliTask.id, '--json'])).stdout).tasks[0];
      assert.deepEqual(single.costs, controlCost);
      assert.equal(single.status, 'succeeded');
      const reportArgs = ['--conversation', 'weather'];
      const dashboard = JSON.parse((await report([...reportArgs, '--json'])).stdout);
      const failedRow = dashboard.tasks.find(({ id }) => id === failedId);
      assert.equal(failedRow.status, 'failed');
      assert.equal(failedRow.execution_ms, failed.execution_ms);
      assert.deepEqual(failedRow.costs, failedCost);
      assert.deepEqual(dashboard.tasks.find(({ id }) => id === telegramFollowup).costs, zeroCost);
      assert.equal(dashboard.tasks.find(({ id }) => id === cliReply.id).cost_status, 'missing');
      assert.ok((await report([...reportArgs, '--human'])).stdout.split('\n')
        .some((line) => line.includes(failedId) && line.includes('ошибка') && line.includes('0.000045 USD')));
      const disabled = await report([cliTask.id, '--json'], { ...gatewayEnv, GATEWAY_COSTS_URL: '' });
      assert.equal(JSON.parse(disabled.stdout).tasks[0].cost_status, 'not_configured');
      const denied = await report([cliTask.id, '--json'], { ...gatewayEnv, GATEWAY_COSTS_TOKEN: '' });
      assert.equal(JSON.parse(denied.stdout).tasks[0].cost_status, 'unavailable');
      const queryCount = gatewayQueries.length;
      await assert.rejects(report([failedId, '--json'], { ...gatewayEnv, TASK_OWNER_ID: 'other' }),
        { stderr: /Задача не найдена/u });
      assert.equal(gatewayQueries.length, queryCount);
    } finally {
      gateway.close();
      await once(gateway, 'close');
    }

    const protectedTask = taskId(await telegram('/new plans Только для владельца'));
    for (const args of [['get', protectedTask], ['cancel', protectedTask],
      ['create', 'Чужой ответ', '--reply-to', protectedTask]]) {
      await assert.rejects(run('src/cli.js', args, otherEnv), { stderr: /Задача не найдена/ });
    }
    await assert.rejects(run('src/cli.js', ['create', 'Чужая беседа', '--reply-to', tgTask,
      '--conversation', 'weather']), { stderr: /Исходная задача находится в беседе plans/ });
    const otherList = await run('src/cli.js', ['list', '--conversation', 'plans', '--json'], otherEnv);
    assert.deepEqual(JSON.parse(otherList.stdout).tasks, []);
    assert.equal(await telegram(`/task ${tgTask}`, { type: 'group' }), undefined);
    const other = { sender: 456, account: { ...settings, ...taskSettings(otherEnv) } };
    for (const command of ['/task', '/cancel', '/reply']) {
      const suffix = command === '/reply' ? ' Чужой ответ' : '';
      assert.match((await telegram(`${command} ${protectedTask}${suffix}`, other)).text, /Задача не найдена/);
    }
    assert.match((await telegram('/tasks plans', other)).text, /задач нет/);
    assert.equal((await cli('get', protectedTask)).status, 'pending');
  } finally {
    await worker?.close();
    await tasks?.close();
    try {
      if (created) await admin.query(`DROP DATABASE "${database}"`);
    } finally {
      await admin.end();
    }
  }
});
