// Google Calendar của tài khoản người vận hành (GOOGLE_CALENDAR_CREDS do scripts/google-login.js tạo):
// xem lịch rảnh, tạo cuộc họp kèm Google Meet và phòng họp, hủy cuộc họp do bot tạo. Gọi REST trực tiếp, không thêm thư viện.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3';
export const TZ = 'Asia/Ho_Chi_Minh';
export const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.freebusy'];
// đánh dấu cuộc họp do bot tạo, để chỉ hủy đúng những cuộc đó
export const BOT_TAG = 'etlBot';

/** "HQ-3-DELTA (20)" -> { name: 'HQ-3-DELTA', capacity: 20 } */
export function parseRoom(displayName, email) {
  const m = String(displayName || '').match(/^(.*?)\s*\((\d+)\)\s*$/);
  return { name: (m ? m[1] : String(displayName || email)).trim(), capacity: m ? Number(m[2]) : null, email };
}

/** Phòng họp đã dùng trong các cuộc họp cũ (tài nguyên được mời), phòng hay dùng xếp trước. */
export function roomsFromEvents(events) {
  const rooms = new Map();
  for (const e of events) {
    for (const a of e.attendees || []) {
      if (!a.resource || !a.email) continue;
      const r = rooms.get(a.email) || { ...parseRoom(a.displayName, a.email), uses: 0 };
      r.uses += 1;
      rooms.set(a.email, r);
    }
  }
  return [...rooms.values()].sort((a, b) => b.uses - a.uses);
}

/** BOT_ROOMS="HQ-3-ALPHA (6)=c_...@resource.calendar.google.com,..." bổ sung phòng chưa từng dùng. */
export function roomsFromEnv(raw = '') {
  return raw.split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
    const [label, email] = part.split('=').map((x) => x.trim());
    return { ...parseRoom(label, email), uses: 0 };
  }).filter((r) => r.email);
}

export function createCalendar(creds, { fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  const { client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, account } = creds;
  let token = null;
  let expires = 0;

  async function accessToken() {
    if (token && now() < expires - 60_000) return token;
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
    });
    const body = await res.json().catch(() => ({}));
    // invalid_grant: token bị thu hồi/hết hạn, phải chạy lại scripts/google-login.js
    if (!res.ok) throw new Error(`Google từ chối đăng nhập (${body.error || res.status}), cần chạy lại scripts/google-login.js`);
    token = body.access_token;
    expires = now() + (body.expires_in || 3600) * 1000;
    return token;
  }

  async function call(path, { method = 'GET', query = {}, body } = {}) {
    const url = `${API}${path}?${new URLSearchParams(query)}`;
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return {};
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Google Calendar ${res.status}: ${data.error?.message || 'lỗi không rõ'}`);
    return data;
  }

  return {
    account,

    /** Map email -> { busy: [{ start, end }] } hoặc { error } (vd lịch người ngoài công ty không xem được). */
    async freeBusy(emails, timeMin, timeMax) {
      const r = await call('/freeBusy', { method: 'POST', body: { timeMin, timeMax, timeZone: TZ, items: emails.map((id) => ({ id })) } });
      const out = new Map();
      for (const email of emails) {
        const c = r.calendars?.[email];
        out.set(email, c?.errors?.length ? { error: c.errors[0].reason } : { busy: c?.busy || [] });
      }
      return out;
    },

    async listEvents(query) {
      const items = [];
      let pageToken;
      do {
        const r = await call('/calendars/primary/events', { query: { singleEvents: 'true', maxResults: '2500', ...query, ...(pageToken ? { pageToken } : {}) } });
        items.push(...(r.items || []));
        pageToken = r.nextPageToken;
      } while (pageToken && items.length < 10_000);
      return items;
    },

    /** Tạo cuộc họp kèm Google Meet và gửi lời mời cho mọi người. */
    insert(event) {
      return call('/calendars/primary/events', { method: 'POST', query: { conferenceDataVersion: '1', sendUpdates: 'all' }, body: event });
    },

    get(eventId) {
      return call(`/calendars/primary/events/${encodeURIComponent(eventId)}`);
    },

    remove(eventId) {
      return call(`/calendars/primary/events/${encodeURIComponent(eventId)}`, { method: 'DELETE', query: { sendUpdates: 'all' } });
    },
  };
}
