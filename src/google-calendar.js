const tokenUrl = 'https://oauth2.googleapis.com/token';
const eventsUrl = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

export class CalendarError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function unavailable(status) {
  return new CalendarError('Google Календарь недоступен. Попробуйте позже.', status);
}

function isEvent(event) {
  return typeof event?.id === 'string' &&
    typeof (event.start?.dateTime ?? event.start?.date) === 'string' &&
    typeof (event.end?.dateTime ?? event.end?.date) === 'string' &&
    (event.summary === undefined || typeof event.summary === 'string');
}

export function openGoogleCalendar(env = process.env, { fetch: request = fetch, signal } = {}) {
  const credentials = new URLSearchParams({
    client_id: env.GOOGLE_CALENDAR_CLIENT_ID?.trim() ?? '',
    client_secret: env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() ?? '',
    refresh_token: env.GOOGLE_CALENDAR_REFRESH_TOKEN?.trim() ?? '',
    grant_type: 'refresh_token',
  });
  const configured = ['client_id', 'client_secret', 'refresh_token'].every((key) => credentials.get(key));
  let token;
  let refresh;

  async function json(url, options, { tokenRequest = false } = {}) {
    const timeout = AbortSignal.timeout(8000);
    let response;
    try {
      response = await request(url, {
        ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw unavailable();
    }
    const { status } = response;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (tokenRequest && [400, 401, 403].includes(status)) {
        throw new CalendarError('Google Календарь отклонил авторизацию. Проверьте настройки OAuth.', status);
      }
      if (status === 401 || status === 403) {
        throw new CalendarError('Google Календарь отклонил запрос. Проверьте доступ к календарю.', status);
      }
      if (status === 404 || status === 410) {
        throw new CalendarError('Событие или календарь недоступны.', status);
      }
      if (status === 400) {
        throw new CalendarError('Google Календарь отклонил данные. Проверьте время, ID события или код страницы.', status);
      }
      throw unavailable(status);
    }
    if (status === 204) return;
    try {
      return await response.json();
    } catch {
      throw unavailable(status);
    }
  }

  async function refreshToken() {
    const data = await json(tokenUrl, { method: 'POST', body: credentials }, { tokenRequest: true });
    if (typeof data?.access_token !== 'string' || !data.access_token ||
        !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw unavailable();
    return { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  }

  async function accessToken() {
    if (!configured) throw new CalendarError('Google Календарь не настроен. Заполните параметры OAuth в .env.');
    if (token && token.expiresAt - Date.now() > 30_000) return token;
    refresh ??= refreshToken().finally(() => { refresh = undefined; });
    token = await refresh;
    return token;
  }

  async function eventRequest(method, { id, parameters, body } = {}) {
    const url = new URL(id ? `${eventsUrl}/${encodeURIComponent(id)}` : eventsUrl);
    if (parameters) url.search = new URLSearchParams(parameters);
    const send = ({ value }) => json(url, {
      method,
      headers: { authorization: `Bearer ${value}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const current = await accessToken();
    try {
      return await send(current);
    } catch (error) {
      if (error.status !== 401) throw error;
      if (token === current) token = undefined;
      return send(await accessToken());
    }
  }

  return {
    async list(timeMin, pageToken) {
      const data = await eventRequest('GET', { parameters: {
        timeMin, singleEvents: 'true', orderBy: 'startTime',
        maxResults: '10', fields: 'items(id,summary,start,end),nextPageToken',
        ...(pageToken ? { pageToken } : {}),
      } });
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw unavailable();
      const { items = [], nextPageToken } = data;
      if (!Array.isArray(items) || !items.every(isEvent) ||
          (nextPageToken !== undefined && typeof nextPageToken !== 'string')) throw unavailable();
      return { items, nextPageToken };
    },
    async create(id, event) {
      let result;
      try {
        result = await eventRequest('POST', { body: { id, ...event } });
      } catch (error) {
        // Telegram может повторить команду, если бот остановился до подтверждения.
        if (error.status !== 409) throw error;
        result = await eventRequest('GET', { id });
      }
      if (!isEvent(result)) throw unavailable();
      return result;
    },
    async update(id, body) {
      const result = await eventRequest('PATCH', { id, body });
      if (!isEvent(result)) throw unavailable();
      return result;
    },
    cancel: (id) => eventRequest('DELETE', { id }),
  };
}
