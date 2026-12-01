import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { databaseConfig } from '../src/db.js';
import { deliverDueReminder, openReminders, pollReminders } from '../src/reminders.js';
import { handleTelegramUpdate } from '../src/telegram-bot.js';

const exec = promisify(execFile);

async function fakeTelegramTransport() {
  const { setTimeout } = await import('node:timers/promises');
  let announced = false;
  process.on('message', (message) => {
    if (message === 'stop') {
      process.emit('SIGTERM');
      process.disconnect();
    }
  });
  globalThis.fetch = async (url, { body, signal }) => {
    const method = new URL(url).pathname.split('/').at(-1);
    let result;
    switch (method) {
      case 'getMe':
        result = { id: 11, username: 'test_bot' };
        break;
      case 'getUpdates':
        if (!announced) process.send({ ready: true });
        announced = true;
        await setTimeout(1000, undefined, { signal });
        result = [];
        break;
      case 'sendMessage':
        process.send({ sent: JSON.parse(body) });
        result = { message_id: 1 };
        break;
      default:
        throw new Error(`Unexpected Telegram method ${method}`);
    }
    return Response.json({ ok: true, result });
  };
}

async function startBot(t, env) {
  const preload = `data:text/javascript,${encodeURIComponent(`await (${fakeTelegramTransport})();`)}`;
  const child = fork('src/telegram.js', {
    env, execArgv: ['--import', preload], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exit = once(child, 'exit');
  let stderr = '';
  const deliveries = [];
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.on('message', ({ sent }) => { if (sent) deliveries.push(sent); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  });
  const timeout = AbortSignal.timeout(5000);
  assert.deepEqual(await Promise.race([
    once(child, 'message', { signal: timeout }).then(([message]) => message),
    exit.then(() => { throw new Error(`Bot exited during startup. ${stderr}`); }),
  ]), { ready: true });
  return {
    deliveries,
    async stop() {
      child.send('stop');
      assert.deepEqual(await exit, [0, null], stderr);
    },
  };
}

test('Telegram schedules in the owner’s time zone and delivers a due reminder once', async (t) => {
  const database = `reminders_${randomUUID().replaceAll('-', '')}`;
  const env = { ...process.env, POSTGRES_DB: database };
  const admin = new pg.Client(databaseConfig());
  const db = new pg.Client(databaseConfig(env));
  const reminders = openReminders(env);
  const concurrentReminders = openReminders(env);
  let created = false;
  await admin.connect();
  t.after(async () => {
    try {
      await Promise.all([db.end(), reminders.close(), concurrentReminders.close()]);
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  await exec(process.execPath, ['src/migrate.js'], { env, timeout: 10_000 });
  await db.connect();

  const settings = { ownerId: 'owner', telegramOwnerId: '123', botId: 11, botUsername: 'test_bot' };
  async function telegram(text, { sender = 123, type = 'private', messageId = 1 } = {}) {
    const replies = [];
    const message = { message_id: messageId, text, from: { id: sender }, chat: { type, id: sender } };
    await handleTelegramUpdate({ message }, {
      settings, reminders, sendMessage: (_chatId, reply) => replies.push(reply),
    });
    return replies;
  }

  const command = '/remind 2099-07-12 09:30 Asia/Yekaterinburg Оплатить интернет';
  assert.deepEqual(await telegram(command, { sender: 456 }), []);
  assert.deepEqual(await telegram(command, { type: 'group' }), []);
  assert.equal((await db.query('SELECT id FROM reminders')).rowCount, 0);
  assert.match((await telegram('/remind 2099-07-12 09:30 Invalid/Zone Тест'))[0], /часовой пояс IANA/u);
  assert.match((await telegram('/remind 2099-02-30 09:30 UTC Тест'))[0], /корректную дату/u);
  assert.match((await telegram('/remind 2000-01-01 09:30 UTC Тест'))[0], /будущее время/u);
  assert.match((await telegram('/remind 2099-03-29 02:30 Europe/Berlin Тест'))[0], /существует/u);

  const [[confirmation], duplicate] = await Promise.all([telegram(command), telegram(command)]);
  assert.match(confirmation, /2099-07-12 09:30 \(Asia\/Yekaterinburg\) · 2099-07-12T04:30:00\.000Z/u);
  assert.deepEqual(duplicate, [confirmation]);
  const { rows: [saved], rowCount } = await db.query('SELECT * FROM reminders');
  assert.equal(rowCount, 1);
  assert.match(confirmation, new RegExp(saved.id, 'u'));
  assert.equal(saved.owner_id, settings.ownerId);
  assert.equal(saved.telegram_user_id, settings.telegramOwnerId);
  assert.equal(saved.fires_at.toISOString(), '2099-07-12T04:30:00.000Z');

  const sent = [];
  const controller = new AbortController();
  const send = (...message) => {
    sent.push(message);
    controller.abort();
  };
  assert.equal(await deliverDueReminder(reminders, settings, send), false);
  await db.query('UPDATE reminders SET fires_at = clock_timestamp() WHERE id = $1', [saved.id]);
  assert.equal(await deliverDueReminder(reminders, { ...settings, telegramOwnerId: '456' }, send), false);
  assert.equal(await deliverDueReminder(reminders, { ...settings, ownerId: 'other' }, send), false);

  await Promise.all([
    pollReminders(reminders, settings, send, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])),
    deliverDueReminder(concurrentReminders, settings, send),
  ]);
  assert.equal(await deliverDueReminder(reminders, settings, send), false);
  assert.match((await telegram(command))[0], new RegExp(saved.id, 'u'));
  assert.deepEqual(sent, [['123', 'Напоминание\nОплатить интернет']]);
  const { rows: [finished], rowCount: remaining } = await db.query('SELECT * FROM reminders');
  assert.equal(remaining, 1);
  assert.ok(finished.sent_at >= finished.delivery_started_at);
  assert.ok(finished.sent_at instanceof Date);
  assert.equal(finished.failed_at, null);

  await t.test('the restarted bot delivers a missed reminder once and preserves future schedules',
    { timeout: 15_000 }, async (restart) => {
      const botEnv = { ...env, TASK_OWNER_ID: settings.ownerId, TELEGRAM_OWNER_USER_ID: settings.telegramOwnerId,
        TELEGRAM_BOT_TOKEN: 'test-token' };
      const { rows: [interrupted] } = await db.query(`INSERT INTO reminders
        (owner_id, telegram_user_id, request_key, reminder_text, time_zone, fires_at, delivery_started_at)
        VALUES ($1, $2, 'interrupted-delivery', 'Прерванная отправка', 'UTC',
          statement_timestamp() - interval '1 minute', statement_timestamp() - interval '30 seconds')
        RETURNING id, delivery_started_at`, [settings.ownerId, settings.telegramOwnerId]);
      const firstBot = await startBot(restart, botEnv);
      const { rows: [{ now }] } = await db.query('SELECT clock_timestamp() AS now');
      const schedule = (requestKey, offset, reminderText) => reminders.create({
        ...settings, requestKey, reminderText, timeZone: 'UTC',
        localTime: new Date(now.getTime() + offset).toISOString().slice(0, -1).replace('T', ' '),
      });
      const missed = await schedule('missed-after-stop', 3500, 'Пропущено во время остановки');
      const future = await schedule('future-after-stop', 3_600_000, 'Будущее напоминание');
      await firstBot.stop();
      assert.deepEqual(firstBot.deliveries, []);

      await db.query(`SELECT pg_sleep(GREATEST(EXTRACT(EPOCH FROM ($1::timestamptz - clock_timestamp())), 0))`,
        [missed.fires_at]);
      const state = async (id) => (await db.query('SELECT * FROM reminders WHERE id = $1', [id])).rows[0];
      const beforeRestart = await state(missed.id);
      assert.deepEqual(beforeRestart.fires_at, missed.fires_at);
      assert.equal(beforeRestart.delivery_started_at, null);

      const secondBot = await startBot(restart, botEnv);
      const deadline = AbortSignal.timeout(5000);
      while (!(await state(missed.id)).sent_at) await delay(30, undefined, { signal: deadline });
      await delay(1100, undefined, { signal: deadline });
      await secondBot.stop();
      assert.deepEqual(secondBot.deliveries, [{ chat_id: '123', text: 'Напоминание\nПропущено во время остановки' }]);
      const delivered = await state(missed.id);
      assert.deepEqual(delivered.fires_at, missed.fires_at);
      assert.ok(delivered.sent_at >= missed.fires_at);
      const pending = await state(future.id);
      assert.deepEqual(pending.fires_at, future.fires_at);
      assert.equal(pending.delivery_started_at, null);
      const uncertain = await state(interrupted.id);
      assert.deepEqual(uncertain.delivery_started_at, interrupted.delivery_started_at);
      assert.equal(uncertain.sent_at, null);
      assert.equal(uncertain.failed_at, null);
    });
});
