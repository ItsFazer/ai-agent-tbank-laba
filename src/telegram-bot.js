import { InputError } from './tasks.js';
import { formatTask, isActive, queueError, taskStatusLabel } from './task-view.js';
import { parseReminder } from './reminders.js';
import { CalendarError } from './google-calendar.js';
import { cancelCalendarEvent, createCalendarEvent, showCalendar, updateCalendarEvent } from './calendar-commands.js';

const help = `Отправьте текст, чтобы создать задачу в беседе по умолчанию.
/new ID_беседы текст — создать задачу в указанной беседе
/reply UUID текст — ответить на уточнение по задаче
/task UUID — посмотреть задачу и её результат
/cancel UUID — отменить задачу
/tasks [ID_беседы] [страница] — список задач беседы
/remind ГГГГ-ММ-ДД ЧЧ:ММ Europe/Moscow текст — создать напоминание
/calendar [код_страницы] — ближайшие события Google Календаря
/event_new НАЧАЛО КОНЕЦ название — создать событие
/event_edit ID НАЧАЛО КОНЕЦ название — изменить событие
/event_cancel ID — отменить событие
Пример времени для события: 2026-12-01T14:00+03:00`;

async function replyToMessage(message, { tasks, settings, reminders, calendar }) {
  const text = message.text.trim();
  const command = text.match(/^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/u);
  if (!command && text.startsWith('/')) return help;
  if (command?.[2] && command[2].toLowerCase() !== settings.botUsername.toLowerCase()) {
    return;
  }
  const argument = command?.[3] ?? '';
  const { ownerId, conversationId } = settings;
  const requestKey = `${settings.botId}:${message.chat.id}:${message.message_id}`;
  const create = ({ conversationId, inputText, replyToTaskId }) => tasks.create({
    ownerId,
    conversationId,
    source: 'telegram',
    inputText,
    replyToTaskId,
    requestKey,
  });

  switch (command?.[1]?.toLowerCase()) {
    case undefined:
      return create({ conversationId, inputText: text });
    case 'new': {
      const taskInput = argument.match(/^(\S+)\s+([\s\S]+)$/u);
      if (!taskInput) throw new InputError('Используйте /new ID_беседы текст.');
      return create({ conversationId: taskInput[1], inputText: taskInput[2] });
    }
    case 'reply': {
      const taskInput = argument.match(/^(\S+)\s+([\s\S]+)$/u);
      if (!taskInput) throw new InputError('Используйте /reply UUID текст.');
      return create({ replyToTaskId: taskInput[1], inputText: taskInput[2] });
    }
    case 'task':
      return tasks.get(ownerId, argument);
    case 'cancel':
      return tasks.requestCancel(ownerId, argument);
    case 'calendar':
      return showCalendar(calendar, argument);
    case 'event_new':
      return createCalendarEvent(calendar, argument, requestKey);
    case 'event_edit':
      return updateCalendarEvent(calendar, argument);
    case 'event_cancel':
      return cancelCalendarEvent(calendar, argument);
    case 'remind': {
      const schedule = parseReminder(argument);
      const reminder = await reminders.create({
        ...schedule, ownerId, telegramOwnerId: settings.telegramOwnerId, requestKey,
      });
      return `Напоминание ${reminder.id} создано.\n` +
        `${schedule.localTime} (${reminder.time_zone}) · ${reminder.fires_at.toISOString()}`;
    }
    case 'tasks': {
      const [id = conversationId, page, ...extra] = argument.split(/\s+/u).filter(Boolean);
      if (extra.length) throw new InputError('Используйте /tasks [ID_беседы] [страница].');
      const result = await tasks.list(ownerId, id, page);
      const lines = result.tasks.map(
        (task) => `${task.id} · ${taskStatusLabel(task)} · ${task.source}`,
      );
      if (!lines.length) lines.push('На этой странице задач нет.');
      if (result.next_page) lines.push(`Следующая страница: /tasks ${id} ${result.next_page}`);
      return [`Беседа ${id} · страница ${result.page}`, ...lines].join('\n');
    }
    default:
      return help;
  }
}

export async function sendTelegramText(sendMessage, chatId, text, keyboard) {
  const characters = Array.from(text);
  for (let i = 0; i < characters.length; i += 2000) {
    await sendMessage(chatId, characters.slice(i, i + 2000).join(''), i === 0 ? keyboard : undefined);
  }
}

export async function handleTelegramUpdate(
  update, { tasks, settings, reminders, calendar, sendMessage, answerCallback, watchTask },
) {
  const callback = update.callback_query;
  const message = callback ? callback.message : update.message;
  const sender = callback ? callback.from : message?.from;
  if (message?.chat?.type !== 'private' || String(sender?.id) !== settings.telegramOwnerId) return;

  if (callback) {
    await answerCallback(callback.id);
    if (!callback.data?.startsWith('cancel:')) return;
  } else if (typeof message.text !== 'string') {
    return;
  }

  let reply;
  try {
    reply = callback
      ? await tasks.requestCancel(settings.ownerId, callback.data.slice('cancel:'.length))
      : await replyToMessage(message, { tasks, settings, reminders, calendar });
  } catch (error) {
    if (error instanceof InputError || error instanceof CalendarError) {
      reply = error.message;
    } else {
      console.error(queueError, error.code ?? '');
      reply = queueError;
    }
  }
  if (!reply) return;

  const chatId = message.chat.id;
  if (typeof reply === 'string') {
    await sendTelegramText(sendMessage, chatId, reply);
    return;
  }

  const keyboard = isActive(reply) && !reply.cancel_requested_at
    ? { inline_keyboard: [[{ text: 'Отменить задачу', callback_data: `cancel:${reply.id}` }]] }
    : undefined;
  await sendTelegramText(sendMessage, chatId, formatTask(reply), keyboard);
  if (isActive(reply)) watchTask(chatId, reply);
}
