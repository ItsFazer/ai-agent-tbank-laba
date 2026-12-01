import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { databaseConfig } from './db.js';
import { InputError } from './tasks.js';

const reminderColumns = 'id, reminder_text, time_zone, fires_at';

export function parseReminder(argument) {
  const match = /^(\d{4}-\d{2}-\d{2})\s+([01]\d|2[0-3]):([0-5]\d)\s+(\S+)\s+([\s\S]+)$/u.exec(argument);
  if (!match) throw new InputError('Используйте /remind ГГГГ-ММ-ДД ЧЧ:ММ Europe/Moscow текст.');
  const [, date, hour, minute, timeZone, reminderText] = match;
  if (timeZone !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/u.test(timeZone)) {
    throw new InputError('Укажите часовой пояс IANA, например Europe/Moscow или UTC.');
  }
  try {
    new Intl.DateTimeFormat('ru', { timeZone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new InputError('Укажите часовой пояс IANA, например Europe/Moscow или UTC.');
  }
  if (reminderText.includes('\0') || Array.from(reminderText).length > 2000) {
    throw new InputError('Введите текст напоминания до 2000 символов без нулевых символов.');
  }
  return { localTime: `${date} ${hour}:${minute}`, timeZone, reminderText };
}

export function openReminders(env = process.env) {
  const pool = new pg.Pool(databaseConfig(env));
  pool.on('error', (error) => {
    console.error('Потеряно соединение с PostgreSQL.', error.code ?? '');
  });

  return {
    async create({ ownerId, telegramOwnerId, requestKey, localTime, timeZone, reminderText }) {
      let rows;
      try {
        ({ rows } = await pool.query(`
          WITH schedule AS (
            SELECT $5::timestamp AS local_time, $5::timestamp AT TIME ZONE $6 AS fires_at
          )
          INSERT INTO reminders (owner_id, telegram_user_id, request_key, reminder_text, time_zone, fires_at)
          SELECT $1, $2, $3, $4, $6, fires_at FROM schedule
          WHERE fires_at > clock_timestamp() AND fires_at AT TIME ZONE $6 = local_time
          ON CONFLICT ON CONSTRAINT reminders_request_key DO NOTHING
          RETURNING ${reminderColumns}`,
        [ownerId, telegramOwnerId, requestKey, reminderText, localTime, timeZone]));
      } catch (error) {
        if (['22007', '22008'].includes(error.code)) throw new InputError('Укажите корректную дату.');
        if (error.code === '22023') throw new InputError('Этот часовой пояс недоступен в PostgreSQL.');
        throw error;
      }
      if (rows.length) return rows[0];

      const existing = await pool.query(`SELECT ${reminderColumns} FROM reminders
        WHERE owner_id = $1 AND telegram_user_id = $2 AND request_key = $3`,
      [ownerId, telegramOwnerId, requestKey]);
      if (existing.rows.length) return existing.rows[0];
      throw new InputError('Укажите будущее время, которое существует в выбранном часовом поясе.');
    },

    async claimDue({ ownerId, telegramOwnerId }) {
      const { rows } = await pool.query(`
        UPDATE reminders SET delivery_started_at = clock_timestamp()
        WHERE id = (
          SELECT id FROM reminders
          WHERE owner_id = $1 AND telegram_user_id = $2
            AND delivery_started_at IS NULL AND fires_at <= statement_timestamp()
          ORDER BY fires_at, id
          LIMIT 1 FOR UPDATE SKIP LOCKED
        ) AND delivery_started_at IS NULL
        RETURNING id, telegram_user_id, reminder_text`, [ownerId, telegramOwnerId]);
      return rows[0];
    },

    async finish(id, sent) {
      await pool.query(`UPDATE reminders SET
        sent_at = CASE WHEN $2::boolean THEN clock_timestamp() END,
        failed_at = CASE WHEN NOT $2::boolean THEN clock_timestamp() END
        WHERE id = $1`, [id, sent]);
    },

    close: () => pool.end(),
  };
}

export async function deliverDueReminder(reminders, account, sendMessage) {
  const reminder = await reminders.claimDue(account);
  if (!reminder) return false;

  let sent = false;
  try {
    await sendMessage(reminder.telegram_user_id, `Напоминание\n${reminder.reminder_text}`);
    sent = true;
  } catch (error) {
    console.error(`Не удалось доставить напоминание ${reminder.id}.`, error.code ?? '');
  }
  await reminders.finish(reminder.id, sent);
  return true;
}

export async function pollReminders(reminders, account, sendMessage, signal) {
  while (!signal.aborted) {
    try {
      if (await deliverDueReminder(reminders, account, sendMessage)) continue;
    } catch (error) {
      console.error('Ошибка обработки напоминаний PostgreSQL.', error.code ?? '');
    }
    try {
      await delay(1000, undefined, { signal });
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  }
}
