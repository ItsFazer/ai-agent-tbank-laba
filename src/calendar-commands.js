import { createHash } from 'node:crypto';
import { InputError } from './tasks.js';

const eventId = /^[\w-]+$/u;

function eventTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  if (match) {
    const [, date, hour, minute, second = '00', offset] = match;
    const day = new Date(`${date}T00:00:00Z`);
    if (Number.isFinite(day.getTime()) && day.toISOString().startsWith(date) && !date.startsWith('0000-')) {
      return `${date}T${hour}:${minute}:${second}${offset}`;
    }
  }
  throw new InputError('Укажите дату и время со смещением UTC, например 2026-12-01T14:00+03:00.');
}

function eventPayload(argument, command) {
  const match = /^(\S+)\s+(\S+)\s+([\s\S]+)$/u.exec(argument);
  if (!match) throw new InputError(`Используйте /${command} НАЧАЛО КОНЕЦ название.`);
  const [, start, end, summary] = match;
  const startsAt = eventTime(start);
  const endsAt = eventTime(end);
  if (Date.parse(endsAt) <= Date.parse(startsAt)) throw new InputError('Конец события должен быть позже начала.');
  if (summary.includes('\0') || Array.from(summary).length > 200) {
    throw new InputError('Введите название события до 200 символов без нулевых символов.');
  }
  return { summary, start: { dateTime: startsAt }, end: { dateTime: endsAt } };
}

function eventLine(event) {
  const title = (event.summary || 'Без названия').replace(/\s+/gu, ' ').slice(0, 200);
  const start = event.start?.dateTime ?? event.start?.date;
  const end = event.end?.dateTime ?? event.end?.date;
  const time = event.start?.date ? `${start} — ${end} (дата окончания не включена)` : `${start} — ${end}`;
  return `${title}\n${time}\nID ${event.id}`;
}

export async function showCalendar(calendar, argument) {
  const cursor = /^(\d{1,13})~(\S+)$/u.exec(argument);
  if (argument && !cursor) throw new InputError('Используйте /calendar [код_страницы].');
  const since = cursor ? Number(cursor[1]) : Date.now();
  const result = await calendar.list(new Date(since).toISOString(), cursor?.[2]);
  const lines = result.items.map(eventLine);
  if (!lines.length) lines.push('На этой странице событий нет.');
  if (result.nextPageToken) lines.push(`Следующая страница\n/calendar ${since}~${result.nextPageToken}`);
  return ['Google Календарь', ...lines].join('\n\n');
}

export async function createCalendarEvent(calendar, argument, requestKey) {
  const event = eventPayload(argument, 'event_new');
  // Все символы hex входят в алфавит base32hex, который требует Google Calendar.
  const id = createHash('sha256').update(requestKey).digest('hex');
  const result = await calendar.create(id, event);
  return `Событие создано.\n${eventLine(result)}`;
}

export async function updateCalendarEvent(calendar, argument) {
  const match = /^(\S+)\s+([\s\S]+)$/u.exec(argument);
  if (!match || !eventId.test(match[1])) {
    throw new InputError('Используйте /event_edit ID НАЧАЛО КОНЕЦ название.');
  }
  const result = await calendar.update(match[1], eventPayload(match[2], 'event_edit ID'));
  return `Событие изменено.\n${eventLine(result)}`;
}

export async function cancelCalendarEvent(calendar, id) {
  if (!eventId.test(id)) throw new InputError('Используйте /event_cancel ID.');
  await calendar.cancel(id);
  return `Событие ${id} отменено.`;
}
