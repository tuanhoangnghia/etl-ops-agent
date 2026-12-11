import { env } from '../../config.js';
import { addDays, formatDmy } from '../../time.js';
import { fold } from '../archive.js';
import { weekday } from '../dates.js';
import { TZ, BOT_TAG } from '../calendar.js';
import { tool, day } from './common.js';

// Đặt phòng họp + Google Meet bằng lịch của người vận hành. Lời mời đi tới người thật nên luôn 2 bước:
// propose_meeting tạo bản nháp, người nhờ xác nhận ở TIN SAU thì confirm_meeting mới tạo lịch.
const DRAFT_TTL_MS = 30 * 60 * 1000;
const MAX_DAYS_AHEAD = 60;
const LUNCH = ['12:00', '13:30'];
const OFFICE = { type: 'string', description: 'Văn phòng: "HQ" (mặc định) hoặc "BR"; phòng tên dạng HQ-3-ALPHA' };

const PEOPLE = { type: 'array', items: { type: 'string' }, description: 'Người cần họp: tên như trong nhóm ("Thu Hà", "tôi") hoặc email' };
const TIME = {
  date: { type: 'string', description: 'Ngày họp, dạng YYYY-MM-DD' },
  start_time: { type: 'string', description: 'Giờ bắt đầu HH:MM (giờ Việt Nam)' },
  duration_minutes: { type: 'integer', description: 'Thời lượng (phút), mặc định 30' },
};

const draftKey = (ctx) => `${ctx.conv.key}|${ctx.speaker?.uid}`;
const hm = (iso) => iso.slice(11, 16);

/** Bản nháp đang chờ người đang nói xác nhận (đưa vào lời nhắc), hoặc null. */
export function pendingDraft(meetings, convKey, uid, now = Date.now()) {
  const d = meetings?.get(`${convKey}|${uid}`);
  return d && now - d.createdAt < DRAFT_TTL_MS ? d : null;
}

export function draftText(d) {
  const room = d.room ? `phòng ${d.room.name}${d.room.capacity ? ` (${d.room.capacity} chỗ)` : ''}` : 'không đặt phòng (chỉ họp online)';
  const skip = d.notInvited?.length ? `; không mời: ${d.notInvited.join('; ')}` : '';
  return `"${d.title}" ${hm(d.start)}–${hm(d.end)} ${formatDmy(d.date)}, ${room}, Google Meet, mời: ${d.attendees.map((a) => `${a.name} <${a.email}>`).join(', ')}${skip}`;
}

function guard(ctx) {
  if (!ctx.calendar) return { error: 'Chưa cấu hình Google Calendar cho bot (GOOGLE_CALENDAR_CREDS)' };
  const allowed = env('BOT_MEETING_UIDS', '').split(',').map((s) => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(ctx.speaker?.uid))) return { error: 'Người này chưa được phép nhờ em đặt lịch họp' };
  return null;
}

// ngày họp ở tương lai: YYYY-MM-DD dùng nguyên (normDate coi dd/mm tương lai là năm ngoái)
const meetDay = (ctx, s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? String(s) : day(ctx, s));
const vnHm = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(11, 16);
const atMs = (date, time) => Date.parse(`${date}T${String(time).padStart(5, '0')}:00+07:00`);

/** Phòng của một văn phòng (tên bắt đầu bằng "HQ-"/"BR-"), nhỏ trước, hay dùng trước. */
function officeRooms(ctx, office) {
  const all = ctx.rooms();
  const want = fold(office || env('BOT_OFFICE', 'HQ'));
  const mine = all.filter((r) => fold(r.name).startsWith(`${want}-`));
  return (mine.length ? mine : all).slice().sort((a, b) => (a.capacity ?? 99) - (b.capacity ?? 99) || (b.uses || 0) - (a.uses || 0));
}

function slot(ctx, { date, start_time: startTime, duration_minutes: minutes = 30 }) {
  const d = meetDay(ctx, date);
  if (!/^\d{1,2}:\d{2}$/.test(String(startTime || ''))) throw new Error('Giờ bắt đầu phải dạng HH:MM');
  const dur = Number(minutes) || 30;
  if (dur < 15 || dur > 480) throw new Error('Thời lượng phải từ 15 đến 480 phút');
  const startMs = Date.parse(`${d}T${String(startTime).padStart(5, '0')}:00+07:00`);
  const now = ctx.now?.() ?? Date.now();
  if (startMs < now) throw new Error('Giờ họp đã qua');
  if (startMs > now + MAX_DAYS_AHEAD * 864e5) throw new Error(`Chỉ đặt trước tối đa ${MAX_DAYS_AHEAD} ngày`);
  const iso = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 19) + '+07:00';
  return { date: d, start: iso(startMs), end: iso(startMs + dur * 60e3), minutes: dur };
}

const emailOf = (p) => p?.facts.find((f) => /e-?mail|thu dien tu/.test(fold(f.topic)))?.value;

/** Tên/email -> [{ name, email }], kèm những người chưa biết email. */
function attendeesOf(ctx, people = []) {
  const found = [];
  const missing = [];
  const ambiguous = [];
  for (const raw of people) {
    const s = String(raw || '').trim();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
      found.push({ name: s, email: s.toLowerCase() });
      continue;
    }
    const r = ctx.profiles.resolve(s, { speaker: ctx.speaker, directory: ctx.directory });
    if (r.ambiguous) ambiguous.push(`${s} (${r.ambiguous.join(' / ')})`);
    else if (r.error) missing.push(s);
    else {
      const email = emailOf(ctx.profiles.get(r.id));
      if (email) found.push({ name: r.name, email: email.toLowerCase() });
      else missing.push(r.name);
    }
  }
  const uniq = [...new Map(found.map((a) => [a.email, a])).values()];
  return { attendees: uniq, missing, ambiguous };
}

// người nhờ luôn được mời (trừ khi chính là chủ lịch, đã là người tổ chức)
function attendeesWithRequester(ctx, people) {
  const r = attendeesOf(ctx, people);
  const me = attendeesOf(ctx, ['tôi']).attendees[0];
  if (me && !r.attendees.some((a) => a.email === me.email)) r.attendees.push(me);
  return r;
}
const withoutOwner = (ctx, list) => list.filter((a) => a.email !== ctx.calendar.account?.toLowerCase());

const roomLabel = (r) => `${r.name}${r.capacity ? ` (${r.capacity})` : ''}`;

async function availability(ctx, s, attendees, office) {
  const rooms = officeRooms(ctx, office);
  const fb = await ctx.calendar.freeBusy([...rooms.map((r) => r.email), ...attendees.map((a) => a.email)], s.start, s.end);
  const state = (email) => {
    const x = fb.get(email);
    return x?.error ? 'không xem được lịch' : x?.busy.length ? 'bận' : 'rảnh';
  };
  return {
    rooms: rooms.map((r) => ({ ...r, state: state(r.email) })),
    people: attendees.map((a) => ({ ...a, state: state(a.email) })),
  };
}

export const checkMeetingSlot = tool(
  'check_meeting_slot',
  'Xem trong một khung giờ: phòng họp nào trống (kèm sức chứa) và những người cần họp có rảnh không (theo Google Calendar). Email lấy từ sổ tay về con người. Không tạo gì.',
  { ...TIME, people: PEOPLE, office: OFFICE },
  ['date', 'start_time'],
  async (ctx, args) => {
    const bad = guard(ctx);
    if (bad) return bad;
    const s = slot(ctx, args);
    const { attendees, missing, ambiguous } = attendeesOf(ctx, args.people);
    const a = await availability(ctx, s, attendees, args.office);
    return {
      when: `${hm(s.start)}–${hm(s.end)} ${formatDmy(s.date)}`,
      rooms: a.rooms.map((r) => `${roomLabel(r)}: ${r.state}`),
      people: a.people.map((p) => `${p.name}: ${p.state === 'không xem được lịch' ? 'không xem được lịch (người ngoài công ty, không có nghĩa là bận)' : p.state}`),
      missing_emails: missing.length ? missing : undefined,
      ambiguous: ambiguous.length ? ambiguous : undefined,
    };
  },
);

export const proposeMeeting = tool(
  'propose_meeting',
  'Soạn bản nháp cuộc họp (Google Meet + phòng họp) để người nhờ xác nhận; CHƯA tạo lịch, CHƯA gửi lời mời. '
    + 'Tự đặt title ngắn theo nội dung cần họp. room: tên phòng, "auto" (phòng trống nhỏ nhất đủ chỗ) hoặc "none" (chỉ họp online). '
    + 'Thiếu email của ai thì công cụ báo missing_emails: hỏi người nhờ rồi ghi bằng remember_person trước khi soạn lại.',
  {
    title: { type: 'string', description: 'Tên cuộc họp, ngắn gọn, vd "[ETL] Xử lý FIN raw_fin kẹt lúc 02:00"' },
    ...TIME,
    people: PEOPLE,
    room: { type: 'string', description: 'Tên phòng (vd HQ-3-ALPHA), "auto" hoặc "none"' },
    office: OFFICE,
    agenda: { type: 'string', description: 'Nội dung/mục tiêu cuộc họp, 1-3 câu' },
    not_invited: { type: 'array', items: { type: 'string' }, description: 'Người được nhắc trong lúc bàn nhưng không mời, kèm lý do, vd "Dũng: bận họp khách chiều mai"' },
  },
  ['title', 'date', 'start_time', 'people'],
  async (ctx, args) => {
    const bad = guard(ctx);
    if (bad) return bad;
    const s = slot(ctx, args);
    const people = [...(args.people || [])];
    const { attendees, missing, ambiguous } = attendeesWithRequester(ctx, people);
    if (missing.length || ambiguous.length) {
      return { drafted: false, missing_emails: missing.length ? missing : undefined, ambiguous: ambiguous.length ? ambiguous : undefined, note: 'Hỏi người nhờ email/người cụ thể trước khi soạn lại' };
    }
    const others = withoutOwner(ctx, attendees);
    if (!others.length) return { drafted: false, error: 'Chưa có ai để mời' };

    // xem cả lịch chủ tài khoản (người tổ chức), không chỉ người được mời
    const account = ctx.calendar.account?.toLowerCase();
    const owner = { name: attendees.find((x) => x.email === account)?.name || 'chủ lịch', email: account };
    const a = await availability(ctx, s, account ? [...others, owner] : others, args.office);
    const headcount = others.length + 1;
    const want = String(args.room || 'auto').trim();
    let room = null;
    if (fold(want) !== 'none') {
      const free = a.rooms.filter((r) => r.state === 'rảnh');
      if (fold(want) === 'auto') {
        room = free.filter((r) => !r.capacity || r.capacity >= headcount).sort((x, y) => (x.capacity ?? 99) - (y.capacity ?? 99) || y.uses - x.uses)[0];
        if (!room) return { drafted: false, error: `Không còn phòng trống đủ ${headcount} chỗ lúc ${hm(s.start)}–${hm(s.end)} ${formatDmy(s.date)}`, rooms: a.rooms.map((r) => `${roomLabel(r)}: ${r.state}`) };
      } else {
        room = a.rooms.find((r) => fold(r.name) === fold(want)) || a.rooms.find((r) => fold(r.name).includes(fold(want)));
        if (!room) return { drafted: false, error: `Không biết phòng "${want}"`, rooms: a.rooms.map(roomLabel) };
        if (room.state !== 'rảnh') return { drafted: false, error: `Phòng ${room.name} ${room.state} lúc đó`, rooms: a.rooms.map((r) => `${roomLabel(r)}: ${r.state}`) };
      }
    }
    const draft = {
      id: `etl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      requester: ctx.speaker,
      convLabel: ctx.conv.label,
      msgId: ctx.incoming?.id,
      createdAt: ctx.now?.() ?? Date.now(),
      title: String(args.title).trim().slice(0, 200),
      agenda: args.agenda ? String(args.agenda).trim().slice(0, 1000) : '',
      ...s,
      room: room && { name: room.name, capacity: room.capacity, email: room.email },
      attendees: others,
      notInvited: (args.not_invited || []).map((x) => String(x).trim()).filter(Boolean).slice(0, 20),
    };
    ctx.meetings.set(draftKey(ctx), draft);
    const busy = a.people.filter((p) => p.state === 'bận').map((p) => p.name);
    // lịch người ngoài công ty thường không xem được: KHÔNG có nghĩa là bận
    const unknown = a.people.filter((p) => p.state === 'không xem được lịch').map((p) => p.name);
    return {
      drafted: true,
      draft: draftText(draft),
      busy_per_calendar: busy.length ? busy : undefined,
      calendar_not_visible: unknown.length ? unknown : undefined,
      note: 'Gửi bản nháp này cho người nhờ và hỏi xác nhận. CHƯA tạo lịch; chỉ gọi confirm_meeting khi người nhờ đồng ý ở tin sau.',
    };
  },
);

export const confirmMeeting = tool(
  'confirm_meeting',
  'Tạo cuộc họp từ bản nháp đang chờ (Google Meet, mời phòng và mọi người, gửi email mời). CHỈ gọi khi chính người nhờ đã đồng ý bản nháp ở một tin SAU tin nhờ đặt.',
  {},
  [],
  async (ctx) => {
    const bad = guard(ctx);
    if (bad) return bad;
    const d = pendingDraft(ctx.meetings, ctx.conv.key, ctx.speaker?.uid, ctx.now?.() ?? Date.now());
    if (!d) return { created: false, error: 'Không có bản nháp nào đang chờ người này xác nhận (hoặc đã quá 30 phút); soạn lại bằng propose_meeting' };
    if (d.msgId && d.msgId === ctx.incoming?.id) return { created: false, error: 'Người nhờ chưa xác nhận: gửi bản nháp và chờ tin sau' };
    if (d.room) {
      const fb = await ctx.calendar.freeBusy([d.room.email], d.start, d.end);
      if (fb.get(d.room.email)?.busy?.length) {
        ctx.meetings.delete(draftKey(ctx));
        return { created: false, error: `Phòng ${d.room.name} vừa có người đặt mất; soạn lại với phòng khác` };
      }
    }
    const event = await ctx.calendar.insert({
      summary: d.title,
      description: `${d.agenda ? `${d.agenda}\n\n` : ''}Đặt qua Trợ lý ETL theo yêu cầu của ${d.requester?.name} (${d.convLabel}).`,
      start: { dateTime: d.start, timeZone: TZ },
      end: { dateTime: d.end, timeZone: TZ },
      ...(d.room ? { location: roomLabel(d.room) } : {}),
      attendees: [
        ...d.attendees.map((a) => ({ email: a.email, ...(a.name !== a.email ? { displayName: a.name } : {}) })),
        ...(d.room ? [{ email: d.room.email, resource: true }] : []),
      ],
      conferenceData: { createRequest: { requestId: d.id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      extendedProperties: { private: { [BOT_TAG]: String(d.requester?.uid) } },
    });
    ctx.meetings.delete(draftKey(ctx));
    // phòng tự nhận/từ chối sau vài giây: hỏi lại tối đa 3 lần
    let roomStatus = null;
    for (let i = 0; d.room && i < 3 && (!roomStatus || roomStatus === 'needsAction'); i++) {
      await (ctx.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))))(4000);
      const fresh = await ctx.calendar.get(event.id).catch(() => event);
      roomStatus = fresh.attendees?.find((x) => x.resource)?.responseStatus || 'needsAction';
    }
    return {
      created: true,
      meeting: draftText(d),
      meet_link: event.hangoutLink || event.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri,
      calendar_link: event.htmlLink,
      room_status: roomStatus && ({ accepted: 'phòng đã nhận', declined: 'PHÒNG TỪ CHỐI (trùng lịch hoặc không được phép đặt)', needsAction: 'phòng chưa phản hồi, thường tự nhận trong ít phút' }[roomStatus] || roomStatus),
    };
  },
);

export const cancelMeeting = tool(
  'cancel_meeting',
  'Hủy cuộc họp do em đặt theo yêu cầu của chính người đang nói (gửi thông báo hủy cho mọi người). Không có event_id thì liệt kê các cuộc sắp tới em đã đặt cho người này để chọn. Chỉ dùng khi được yêu cầu rõ ràng.',
  { event_id: { type: 'string', description: 'event_id lấy từ danh sách' } },
  [],
  async (ctx, { event_id: eventId }) => {
    const bad = guard(ctx);
    if (bad) return bad;
    const uid = String(ctx.speaker?.uid);
    if (!eventId) {
      const now = new Date(ctx.now?.() ?? Date.now()).toISOString();
      const events = await ctx.calendar.listEvents({ timeMin: now, orderBy: 'startTime', privateExtendedProperty: `${BOT_TAG}=${uid}`, maxResults: '20' });
      return {
        meetings: events.map((e) => ({ event_id: e.id, title: e.summary, start: e.start?.dateTime, room: e.location })),
        note: events.length === 1 ? 'Chỉ có 1 cuộc: người nhờ đã yêu cầu hủy rõ ràng thì gọi lại cancel_meeting với event_id này luôn, không hỏi lại.' : undefined,
      };
    }
    const e = await ctx.calendar.get(eventId);
    if (e.extendedProperties?.private?.[BOT_TAG] !== uid) return { cancelled: false, error: 'Chỉ hủy được cuộc họp em đặt theo yêu cầu của chính người này' };
    await ctx.calendar.remove(eventId);
    return { cancelled: true, title: e.summary, start: e.start?.dateTime };
  },
);

export const findMeetingTime = tool(
  'find_meeting_time',
  'Tìm các khung giờ mà MỌI người tham gia (lịch xem được) đều rảnh VÀ còn phòng trống đủ chỗ, trong 1 đến 7 ngày, giờ hành chính, bỏ nghỉ trưa 12:00–13:30 và cuối tuần. '
    + 'Dùng khi đã biết ai họp nhưng chưa chốt giờ, hoặc giờ đã chọn có người/phòng bận. Trả tối đa 6 lựa chọn (mỗi ngày tối đa 3), mỗi cái kèm phòng gợi ý.',
  {
    people: PEOPLE,
    start_date: { type: 'string', description: 'Từ ngày, YYYY-MM-DD' },
    end_date: { type: 'string', description: 'Đến ngày, YYYY-MM-DD (bỏ trống = chỉ start_date; tối đa 7 ngày)' },
    duration_minutes: TIME.duration_minutes,
    earliest: { type: 'string', description: 'Sớm nhất HH:MM, mặc định 08:30' },
    latest: { type: 'string', description: 'Muộn nhất (giờ kết thúc) HH:MM, mặc định 17:30' },
    office: OFFICE,
    online_only: { type: 'boolean', description: 'true = chỉ họp online, không cần phòng' },
  },
  ['people', 'start_date'],
  async (ctx, args) => {
    const bad = guard(ctx);
    if (bad) return bad;
    const { attendees, missing, ambiguous } = attendeesWithRequester(ctx, args.people);
    if (missing.length || ambiguous.length) return { missing_emails: missing.length ? missing : undefined, ambiguous: ambiguous.length ? ambiguous : undefined };
    const others = withoutOwner(ctx, attendees);
    const dur = Math.min(480, Math.max(15, Number(args.duration_minutes) || 30)) * 60e3;
    const from = meetDay(ctx, args.start_date);
    const to = args.end_date ? meetDay(ctx, args.end_date) : from;
    const dates = [];
    for (let d = from; d <= to && dates.length < 7; d = addDays(d, 1)) if (![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) dates.push(d);
    if (!dates.length) return { error: 'Khoảng ngày chỉ có cuối tuần' };

    const headcount = others.length + 1;
    const rooms = args.online_only ? [] : officeRooms(ctx, args.office).filter((r) => !r.capacity || r.capacity >= headcount);
    if (!args.online_only && !rooms.length) return { error: `Không có phòng nào đủ ${headcount} chỗ` };
    // lịch của chủ tài khoản (người tổ chức) cũng phải rảnh
    const account = ctx.calendar.account?.toLowerCase();
    const ownerName = attendees.find((a) => a.email === account)?.name || 'chủ lịch';
    const people = [...others, { name: ownerName, email: account }].filter((p) => p.email);
    const fb = await ctx.calendar.freeBusy([...rooms.map((r) => r.email), ...people.map((p) => p.email)], `${dates[0]}T00:00:00+07:00`, `${dates.at(-1)}T23:59:59+07:00`);
    const busy = (email) => (fb.get(email)?.busy || []).map((b) => [Date.parse(b.start), Date.parse(b.end)]);
    const free = (email, a, b) => busy(email).every(([x, y]) => y <= a || x >= b);
    const visible = people.filter((p) => !fb.get(p.email)?.error);
    const now = ctx.now?.() ?? Date.now();

    const options = [];
    const blocked = {};
    const block = (why) => { blocked[why] = (blocked[why] || 0) + 1; };
    for (const d of dates) {
      let perDay = 0;
      const lunch = [atMs(d, LUNCH[0]), atMs(d, LUNCH[1])];
      for (let t = atMs(d, args.earliest || '08:30'); t + dur <= atMs(d, args.latest || '17:30') && perDay < 3 && options.length < 6; t += 30 * 60e3) {
        const e = t + dur;
        if (t < now + 15 * 60e3 || (t < lunch[1] && e > lunch[0])) continue;
        const busyOne = visible.find((p) => !free(p.email, t, e));
        if (busyOne) {
          block(`${busyOne.name} bận`);
          continue;
        }
        const room = rooms.find((r) => free(r.email, t, e));
        if (!args.online_only && !room) {
          block('hết phòng trống đủ chỗ');
          continue;
        }
        options.push(`${weekday(d)} ${formatDmy(d)} ${vnHm(t)}–${vnHm(e)}${room ? ` – phòng ${roomLabel(room)}` : ' – họp online'}`);
        perDay += 1;
        t += 30 * 60e3; // các lựa chọn cách nhau ít nhất 1 tiếng cho dễ chọn
      }
    }
    const unknown = people.filter((p) => fb.get(p.email)?.error).map((p) => p.name);
    // ai bận lúc nào trong khung tìm, để giải thích đúng lý do (Gemini từng đổ cho lịch không xem được)
    const dayStart = (d) => atMs(d, args.earliest || '08:30');
    const dayEnd = (d) => atMs(d, args.latest || '17:30');
    const busyLines = [];
    for (const p of visible) {
      const parts = dates.map((d) => {
        const iv = busy(p.email).filter(([x, y]) => y > dayStart(d) && x < dayEnd(d));
        return iv.length ? `${iv.map(([x, y]) => `${vnHm(x)}–${vnHm(y)}`).join(', ')} ngày ${formatDmy(d).slice(0, 5)}` : null;
      }).filter(Boolean);
      if (parts.length) busyLines.push(`${p.name} bận: ${parts.join('; ')}`);
    }
    // người nhờ chính là chủ lịch: được xem tên các cuộc họp của mình
    const me = attendeesOf(ctx, ['tôi']).attendees[0];
    let myEvents;
    if (me?.email === account) {
      const evs = await ctx.calendar.listEvents({ timeMin: `${dates[0]}T00:00:00+07:00`, timeMax: `${dates.at(-1)}T23:59:59+07:00`, orderBy: 'startTime' }).catch(() => []);
      myEvents = evs.filter((ev) => ev.start?.dateTime && ev.transparency !== 'transparent' && ev.attendees?.find((a) => a.self)?.responseStatus !== 'declined')
        .map((ev) => `${formatDmy(ev.start.dateTime.slice(0, 10)).slice(0, 5)} ${ev.start.dateTime.slice(11, 16)}–${ev.end.dateTime.slice(11, 16)} ${ev.summary || '(không tên)'}`);
    }
    return {
      headcount,
      options: options.length ? options : undefined,
      busy: busyLines.length ? busyLines : undefined,
      requester_events: myEvents?.length ? myEvents : undefined,
      blocked_slots: options.length ? undefined : blocked,
      note: options.length ? 'Đưa các lựa chọn cho người nhờ chọn, rồi propose_meeting đúng giờ và phòng đó.' : 'Không có khung nào mọi người và phòng cùng rảnh; thử ngày khác, khung giờ khác, hoặc bớt người.',
      calendar_not_visible: unknown.length ? unknown.map((n) => `${n} (không xem được lịch, không có nghĩa là bận)`) : undefined,
    };
  },
);

const DRAFT_CLAIM_RE = /bản nháp|soạn (lại )?(nháp|cuộc họp|lịch)|xác nhận (giúp em )?nhé/iu;
const DONE_CLAIM_RE = /đã (tạo|đặt|hủy|huỷ|xóa|xoá)( xong)?( lại)? (cuộc họp|lịch|phòng)/iu;

/**
 * Câu trả lời nói "đã soạn nháp" / "đã tạo, đã hủy cuộc họp" mà công cụ chưa làm thật: Flash từng tự viết
 * bản nháp không gọi propose_meeting, rồi người dùng "chốt" thì không có gì để tạo. Trả lời nhắc Gemini, hoặc null.
 */
export function meetingReplyCheck(ctx, text) {
  if (!ctx.meetings) return null;
  const ok = (name, key) => (ctx.toolCalls || []).some((c) => c.name === name && c.result?.[key]);
  if (DRAFT_CLAIM_RE.test(text) && !pendingDraft(ctx.meetings, ctx.conv.key, ctx.speaker?.uid, ctx.now?.() ?? Date.now())) {
    return 'Chưa có bản nháp nào (propose_meeting chưa chạy thành công). Không tự viết bản nháp: gọi propose_meeting (hoặc find_meeting_time nếu chưa chốt giờ) rồi trả lời theo kết quả công cụ.';
  }
  if (DONE_CLAIM_RE.test(text) && !ok('confirm_meeting', 'created') && !ok('cancel_meeting', 'cancelled')) {
    return 'Chưa tạo hay hủy cuộc họp nào trong lượt này (confirm_meeting/cancel_meeting chưa thành công). Gọi đúng công cụ, hoặc nói thật tình trạng hiện tại.';
  }
  return null;
}
