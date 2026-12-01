import { setTimeout as delay } from 'node:timers/promises';
import { openTasks, taskSettings } from './tasks.js';
import { followTask, formatTask, queueError } from './task-view.js';
import { handleTelegramUpdate, sendTelegramText } from './telegram-bot.js';
import { openReminders, pollReminders } from './reminders.js';
import { openGoogleCalendar } from './google-calendar.js';

class TelegramError extends Error {
  constructor(method, code, retryAfter) {
    super(`Telegram ${method} (${code})`);
    this.method = method;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function networkErrorCode(error) {
  if (error.name === 'TimeoutError') return 'тайм-аут запроса';
  const code = error.cause?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/u.test(code) ? code : 'сбой соединения';
}

async function run() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const account = taskSettings();
  if (!token || !account.telegramOwnerId) {
    throw new Error('Заполните TELEGRAM_BOT_TOKEN и числовой TELEGRAM_OWNER_USER_ID в .env.');
  }

  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const tasks = openTasks();
  const reminders = openReminders();
  const calendar = openGoogleCalendar(process.env, { signal });
  const watches = new Map();
  let reminderPoll;

  async function api(method, params = {}, abortSignal = signal) {
    const timeout = method === 'getUpdates' ? 40_000 : 12_000;
    const timeoutSignal = AbortSignal.timeout(timeout);
    let response;
    try {
      response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        redirect: 'manual',
        signal: abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal,
      });
    } catch (error) {
      throw new TelegramError(method, networkErrorCode(error));
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      const code = error instanceof SyntaxError
        ? `HTTP ${response.status}, ответ вне формата Telegram`
        : networkErrorCode(error);
      throw new TelegramError(method, code);
    }
    if (!data?.ok) {
      const code = Number.isInteger(data?.error_code) ? data.error_code : response.status;
      throw new TelegramError(method, code, data?.parameters?.retry_after);
    }
    return data.result;
  }

  async function sendMessage(chatId, text, keyboard) {
    while (true) {
      try {
        await api('sendMessage', { chat_id: chatId, text, reply_markup: keyboard });
        return;
      } catch (error) {
        if (error.code === 429) {
          await delay((error.retryAfter ?? 2) * 1000, undefined, { signal });
        } else if ([400, 403].includes(error.code)) {
          console.error(`Не удалось отправить сообщение. ${error.message}.`);
          return;
        } else {
          throw error;
        }
      }
    }
  }

  async function answerCallback(id) {
    try {
      await api('answerCallbackQuery', { callback_query_id: id });
    } catch (error) {
      // Пока обновление ждёт обработки, Telegram может закрыть запрос кнопки.
      if (error.code !== 400) throw error;
    }
  }

  try {
    const bot = await api('getMe');
    const settings = {
      ...account,
      botId: bot.id,
      botUsername: bot.username,
    };
    function watchTask(chatId, task) {
      if (watches.has(task.id)) return;
      const watch = followTask(tasks, settings.ownerId, task, {
        signal,
        onChange: (current) => sendTelegramText(
          sendMessage, chatId, formatTask(current, { showInput: false }),
        ),
      }).catch(async (error) => {
        if (signal.aborted) return;
        const message = error instanceof TelegramError ? error.message : queueError;
        console.error(`Не удалось обновить задачу ${task.id}. ${message}`);
        try {
          await sendMessage(chatId, `Не удалось обновить статус. Проверьте задачу через /task ${task.id}`);
        } catch (sendError) {
          if (!signal.aborted) console.error(`Не удалось отправить сообщение. ${sendError.message}.`);
        }
      }).finally(() => watches.delete(task.id));
      watches.set(task.id, watch);
    }

    console.log(`Бот @${bot.username} запущен.`);
    // При остановке бота уже начатая отправка напоминания может завершиться.
    reminderPoll = pollReminders(reminders, settings, (chatId, text) =>
      api('sendMessage', { chat_id: chatId, text }, null), signal);
    let offset;
    while (!signal.aborted) {
      try {
        const updates = await api('getUpdates', {
          offset, timeout: 25, allowed_updates: ['message', 'callback_query'],
        });
        for (const update of updates) {
          if (signal.aborted) break;
          await handleTelegramUpdate(update, {
            tasks, settings, reminders, calendar, sendMessage, answerCallback, watchTask,
          });
          offset = update.update_id + 1;
        }
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof TelegramError && [400, 401, 404, 409].includes(error.code)) throw error;
        const message = error instanceof TelegramError
          ? error.message
          : queueError;
        console.error(`${message} Повторяю попытку.`);
        await delay((error.retryAfter ?? 2) * 1000, undefined, { signal });
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    stop();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await Promise.allSettled([reminderPoll, ...watches.values()]);
    await Promise.all([tasks.close(), reminders.close()]);
  }
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
