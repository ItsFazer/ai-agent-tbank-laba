import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGoogleCalendar } from '../src/google-calendar.js';
import { handleTelegramUpdate } from '../src/telegram-bot.js';

test('Telegram owner lists, creates, edits and cancels Google Calendar events', async () => {
  const settings = { ownerId: 'owner', telegramOwnerId: '123', botId: 11, botUsername: 'test_bot' };
  const credentials = {
    GOOGLE_CALENDAR_CLIENT_ID: 'test-client', GOOGLE_CALENDAR_CLIENT_SECRET: 'test-secret',
    GOOGLE_CALENDAR_REFRESH_TOKEN: 'test-refresh-token',
  };
  const events = new Map();
  let unavailable = false;
  let invalidAccessToken = false;
  let tokenRequests = 0;
  let calendarRequests = 0;
  let firstPageTime;
  const request = async (target, { method, headers, body }) => {
    const url = new URL(target);
    if (url.hostname === 'oauth2.googleapis.com') {
      assert.equal(url.pathname, '/token');
      assert.equal(method, 'POST');
      assert.equal(body.get('client_id'), 'test-client');
      assert.equal(body.get('client_secret'), 'test-secret');
      assert.equal(body.get('refresh_token'), 'test-refresh-token');
      assert.equal(body.get('grant_type'), 'refresh_token');
      return Response.json({ access_token: `test-access-${++tokenRequests}`, expires_in: 3600 });
    }
    ++calendarRequests;
    assert.equal(url.hostname, 'www.googleapis.com');
    assert.equal(headers.authorization, `Bearer test-access-${tokenRequests}`);
    const route = /^\/calendar\/v3\/calendars\/primary\/events(?:\/([\w-]+))?$/u.exec(url.pathname);
    assert.ok(route);
    if (unavailable) return Response.json({ error: 'test-private-upstream-detail' }, { status: 503 });
    if (invalidAccessToken) {
      invalidAccessToken = false;
      return Response.json({ error: 'invalid access token' }, { status: 401 });
    }
    const id = route[1];
    if (method === 'GET' && !id) {
      assert.equal(url.searchParams.get('singleEvents'), 'true');
      assert.equal(url.searchParams.get('orderBy'), 'startTime');
      const timeMin = url.searchParams.get('timeMin');
      assert.ok(Number.isFinite(Date.parse(timeMin)));
      if (url.searchParams.has('pageToken')) {
        assert.equal(url.searchParams.get('pageToken'), 'page-two');
        assert.equal(timeMin, firstPageTime);
        return Response.json({});
      }
      firstPageTime = timeMin;
      return Response.json({ items: [...events.values()], ...(events.size ? { nextPageToken: 'page-two' } : {}) });
    }
    if (method === 'POST' && !id) {
      const event = JSON.parse(body);
      assert.match(event.id, /^[0-9a-v]{64}$/u);
      assert.equal(event.start.dateTime, '2099-12-01T14:00:00+03:00');
      assert.equal(event.end.dateTime, '2099-12-01T15:00:00+03:00');
      if (events.has(event.id)) return Response.json({}, { status: 409 });
      events.set(event.id, event);
      return Response.json(event);
    }
    if (!events.has(id)) return Response.json({}, { status: 404 });
    if (method === 'GET') return Response.json(events.get(id));
    if (method === 'PATCH') {
      const patch = JSON.parse(body);
      assert.equal(patch.start.dateTime, '2099-12-01T16:00:00+03:00');
      const event = { ...events.get(id), ...patch };
      events.set(id, event);
      return Response.json(event);
    }
    assert.equal(method, 'DELETE');
    events.delete(id);
    return new Response(null, { status: 204 });
  };

  const calendar = openGoogleCalendar(credentials, { fetch: request });
  let messageId = 0;
  async function telegram(text, { sender = 123, type = 'private', id = ++messageId, client = calendar } = {}) {
    const replies = [];
    const message = { message_id: id, text, from: { id: sender }, chat: { type, id: sender } };
    await handleTelegramUpdate({ message }, {
      settings, calendar: client, sendMessage: (_chatId, reply) => replies.push(reply),
    });
    return replies.join('\n');
  }

  const create = '/event_new 2099-12-01T14:00+03:00 2099-12-01T15:00+03:00 Тестовое событие';
  assert.equal(await telegram(create, { sender: 456 }), '');
  assert.equal(await telegram('/calendar', { type: 'group' }), '');
  assert.match(await telegram('/event_new 2099-02-30T14:00Z 2099-03-01T15:00Z Тест'), /Укажите дату/u);
  assert.match(await telegram('/event_new 2099-12-01T14:00Z 2099-12-01T15:00+03:00 Тест'), /позже начала/u);
  assert.equal(calendarRequests, 0);
  const created = await telegram(create, { id: 100 });
  const id = /ID ([\da-f]+)/u.exec(created)[1];
  assert.match(created, /Событие создано/u);
  assert.equal(await telegram(create, { id: 100 }), created);
  assert.equal(events.size, 1);
  const firstPage = await telegram('/calendar');
  assert.match(firstPage, /Тестовое событие/u);
  assert.match(firstPage, new RegExp(id, 'u'));
  assert.match(await telegram(firstPage.split('\n').at(-1)), /событий нет/u);

  invalidAccessToken = true;
  assert.match(await telegram(`/event_edit ${id} 2099-12-01T16:00+03:00 2099-12-01T17:00+03:00 Перенесено`),
    /Событие изменено/u);
  assert.match(await telegram('/calendar'), /Перенесено/u);
  assert.equal(tokenRequests, 2);
  assert.match(await telegram(`/event_cancel ${id}`), /отменено/u);
  assert.match(await telegram('/calendar'), /событий нет/u);
  assert.match(await telegram(`/event_cancel ${id}`), /Событие или календарь недоступны/u);

  unavailable = true;
  assert.equal(await telegram('/calendar'), 'Google Календарь недоступен. Попробуйте позже.');
  const broken = openGoogleCalendar(credentials, { fetch: async () => { throw new TypeError('network'); } });
  assert.match(await telegram('/calendar', { client: broken }), /Google Календарь недоступен/u);
  const unconfigured = openGoogleCalendar({}, { fetch: request });
  assert.match(await telegram('/calendar', { client: unconfigured }), /Google Календарь не настроен/u);
});
