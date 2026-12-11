// Hỏi thử trợ lý ETL ngay trên máy, KHÔNG gửi Zalo: dùng dữ liệu portal đã cache ở .cache/ và Gemini thật.
// Dùng:  node scripts/bot-ask.js [--now=2026-10-31T10:00] [--data=.bot-test] [--seed=seed.json] "câu 1" "câu 2" ...
//   Mỗi câu là một tin của người hỏi (--as) tag bot trong nhóm thử; các câu nối tiếp nhau nên hỏi tiếp được.
//   --seed: JSON [{ "date": "2026-10-27", "time": "09:00", "name": "An", "text": "..." }] nạp sẵn vào nhật ký.
//   --as=uid:Tên: người hỏi (mặc định quang:Quang), để thử sổ tay về con người với nhiều người.
//   --learn=YYYY-MM-DD: đọc lại hội thoại ngày đó vào sổ tay (như bot làm mỗi đêm) trước khi hỏi.
//   --calendar=real: đặt lịch thật bằng GOOGLE_CALENDAR_CREDS; mặc định dùng lịch giả (4 phòng HQ-3, HQ-3-ALPHA bận),
//     chỉ in ra lịch định tạo, KHÔNG gửi lời mời cho ai.
//   Cache thiếu ngày nào thì cần PORTAL_USER/PORTAL_PASS để tải.
import fs from 'node:fs';
import path from 'node:path';
import { PortalClient } from '../src/portalClient.js';
import { loadDayWith } from '../src/run.js';
import { requireEnv } from '../src/config.js';
import { Archive } from '../src/bot/archive.js';
import { Profiles } from '../src/bot/profiles.js';
import { createCalendar } from '../src/bot/calendar.js';
import { pendingDraft } from '../src/bot/tools/meeting.js';
import { createData } from '../src/bot/data.js';
import { BackfillAcks } from '../src/bot/backfillAcks.js';
import { createLlm, reply, summarizeDay, extractFacts } from '../src/bot/agent.js';
import { prepareTurn } from '../src/bot/turn.js';
import { Tracer } from '../src/bot/trace.js';
import { formatDmy } from '../src/time.js';
import { addressOverrides } from '../src/bot/people.js';

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const questions = args.filter((a) => !a.startsWith('--'));
let nowMs = opt('now') ? Date.parse(`${opt('now')}:00+07:00`) : Date.now();
const now = () => nowMs;

const CACHE = path.resolve('.cache');
let client;
async function portal() {
  if (!client) {
    client = new PortalClient();
    await client.login(requireEnv('PORTAL_USER'), requireEnv('PORTAL_PASS'));
  }
  return client;
}
async function cached(file, load) {
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = await load();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
  return data;
}
const data = createData({
  loadDay: (d) => cached(path.join(CACHE, 'flows', `${d}.json`), async () => loadDayWith(await portal())(d)),
  getDetails: (kind, j, f) => cached(path.join(CACHE, 'details', `${kind}-${j}-${f}.json`), async () => {
    const c = await portal();
    return kind === 'error' ? c.getErrorDetails(j, f) : c.getWarningDetails(j, f);
  }),
  now,
  acks: new BackfillAcks(path.resolve(opt('data') || '.bot-test'), { now }),
});

const archive = new Archive(path.resolve(opt('data') || '.bot-test'), { now });
const profiles = new Profiles(archive.dir, { now });
const tracer = new Tracer(archive.dir, { now: () => Date.now() });
const key = 'g_test';
const conv = { key, direct: false, label: 'nhóm "Nhóm thử"', memoryKeys: [{ key, label: 'nhóm "Nhóm thử"' }] };
const [askUid, askName] = (opt('as') || 'quang:Quang').split(':');

const FAKE_ROOMS = [['HQ-3-ALPHA', 6, 'c_room1alpha'], ['HQ-3-BETA', 7, 'c_room2beta'], ['HQ-3-GAMMA', 10, 'c_room3gamma'], ['HQ-3-DELTA', 20, 'c_room4delta']]
  .map(([name, capacity, id], i) => ({ name, capacity, email: `${id}@resource.calendar.google.com`, uses: 4 - i }));
const fakeCalendar = {
  account: 'owner@example.com',
  async freeBusy(emails, a, b) {
    // HQ-3-ALPHA luôn bận; lịch @partner.com/@gmail.com không xem được; chủ lịch bận chiều 02/11
    const owner = [{ start: '2026-11-02T14:00:00+07:00', end: '2026-11-02T17:00:00+07:00' }].filter((x) => x.start < b && x.end > a);
    return new Map(emails.map((e) => [e, e.startsWith('c_room1') ? { busy: [{ start: a, end: b }] } : /@(partner|gmail)\.com$/.test(e) ? { error: 'notFound' } : { busy: e === 'owner@example.com' ? owner : [] }]));
  },
  async insert(ev) {
    console.log(`   📅 [LỊCH GIẢ] sẽ tạo: ${JSON.stringify({ summary: ev.summary, start: ev.start.dateTime, end: ev.end.dateTime, location: ev.location, attendees: ev.attendees.map((x) => x.email) })}`);
    return { id: 'fake1', htmlLink: 'https://calendar.google.com/fake', hangoutLink: 'https://meet.google.com/abc-defg-hij', attendees: ev.attendees };
  },
  async get(id) { return { id, attendees: [{ resource: true, responseStatus: 'accepted' }] }; },
  async listEvents() {
    return [{ summary: 'Weekly project sync', start: { dateTime: '2026-11-02T14:00:00+07:00' }, end: { dateTime: '2026-11-02T15:30:00+07:00' } },
      { summary: 'Customer demo preparation', start: { dateTime: '2026-11-02T15:30:00+07:00' }, end: { dateTime: '2026-11-02T17:00:00+07:00' } }];
  },
  async remove() { return {}; },
};
const calendar = opt('calendar') === 'real' ? createCalendar(JSON.parse(requireEnv('GOOGLE_CALENDAR_CREDS'))) : fakeCalendar;
const meetings = new Map();
// coi như bot đã có mặt suốt 30 ngày qua, trừ khi seed nói khác
if (!archive.presence().length) archive.savePresence([{ from: nowMs - 30 * 864e5, to: nowMs }]);

const vnMs = (date, time) => Date.parse(`${date}T${time}:00+07:00`);
if (opt('seed')) {
  const seed = JSON.parse(fs.readFileSync(opt('seed'), 'utf8'));
  // { messages: [...], presence: [["2026-10-25T00:00", "2026-10-31T00:00"], ...] } hoặc chỉ mảng messages
  for (const [i, m] of (seed.messages || seed).entries()) {
    archive.append(key, { id: `seed-${i}`, ts: vnMs(m.date, m.time), uid: m.name, name: m.name, text: m.text, self: m.self, kind: m.kind });
  }
  if (seed.presence) archive.savePresence(seed.presence.map(([a, b]) => ({ from: Date.parse(`${a}:00+07:00`), to: Date.parse(`${b}:00+07:00`) })));
}

// "[trích 24/10 15:00 An: nội dung] câu hỏi" = trả lời (trích) một tin cũ
const QUOTE_RE = /^\[trích (\d\d)\/(\d\d) (\d\d:\d\d) ([^:]+): (.+?)\] (.+)$/s;
function incomingOf(q) {
  const rec = { id: `q-${nowMs}`, ts: nowMs, uid: askUid, name: askName, text: q };
  const m = q.match(QUOTE_RE);
  if (!m) return rec;
  const year = data.today().slice(0, 4);
  return { ...rec, text: m[6], quote: { uid: m[4], name: m[4], text: m[5], ts: vnMs(`${year}-${m[2]}-${m[1]}`, m[3]) } };
}

const llm = createLlm();
const digest = async (k, date) => {
  const saved = archive.getDigest(k, date);
  if (saved) return saved.text;
  const msgs = archive.readDay(k, date).filter((m) => m.kind !== 'report');
  if (!msgs.length) return null;
  const text = await summarizeDay({ llm, messages: msgs, dateLabel: formatDmy(date) });
  if (date < data.today()) archive.setDigest(k, date, text);
  return text;
};
const say = (text, kind) => {
  console.log(`\n🤖 ${kind === 'report' ? '[BÁO CÁO]\n' : ''}${text}`);
  archive.append(key, { id: `bot-${nowMs}-${Math.random()}`, ts: nowMs, uid: 'bot', name: 'Trợ lý ETL', self: true, kind, text });
};

if (opt('learn')) {
  const date = opt('learn');
  const msgs = archive.readDay(key, date).filter((m) => m.kind !== 'report');
  const facts = await extractFacts({ llm, messages: msgs, dateLabel: formatDmy(date) });
  const participants = new Map(msgs.filter((m) => !m.self && m.uid).map((m) => [m.name, String(m.uid)]));
  const results = profiles.absorb(facts, { participants, conv: key, dayStart: Date.parse(`${date}T00:00:00+07:00`), ts: Date.parse(`${date}T23:59:00+07:00`) });
  console.log(`
📒 Đọc lại ${formatDmy(date)}:`);
  for (const r of results) console.log(`   ${r.person} – ${r.topic}: ${r.value} (kể: ${r.told_by}${r.private ? ', riêng' : ''}) → ${r.result}`);
}

for (const q of questions) {
  const rec = incomingOf(q);
  archive.append(key, rec);
  console.log(`\n════════ ${askName}: ${q}`);
  const history = archive.recent(key, nowMs - 48 * 3600e3).filter((m) => m.id !== rec.id);
  const pending = pendingDraft(meetings, key, rec.uid, nowMs);
  // như bot thật: tin vừa gõ ngay trước (seed) là ngữ cảnh gần nhất
  const { incoming, prompt, rule, calling } = prepareTurn({
    rec, history, nowMs, today: data.today(), conv, archive, profiles, pending, peopleOpts: { overrides: addressOverrides() },
  });
  const ctx = {
    data, archive, conv, digest, profiles,
    incoming, calendar, meetings, now, sleep: async () => {},
    rooms: () => FAKE_ROOMS,
    speaker: { uid: rec.uid, name: rec.name },
    // người trong nhật ký thử coi như thành viên nhóm (seed dùng tên làm uid)
    directory: new Map(archive.days(key).flatMap((d) => archive.readDay(key, d)).filter((m) => !m.self && m.uid).map((m) => [String(m.uid), m.name])),
    sendReport: async (r) => say(r.text, 'report'),
    notify: async (t) => say(t),
  };
  const trace = tracer.start({ kind: 'reply', conv: key, speaker: rec.uid, input: incoming.text, rule, model: llm.model });
  const text = await reply({ llm, ctx, prompt, today: data.today(), firstStep: calling, trace });
  const t = trace.end({ reply: text });
  if (text) say(text);
  else console.log('\n🤖 (im lặng)');
  console.log(`   (${(t.ms / 1000).toFixed(1)}s · luật ${rule} · ${t.steps} lần gọi model · ${t.tokens.total || 0} token · công cụ: ${t.tools.map((x) => x.name).join(', ') || 'không'} · ${t.outcome})`);
  nowMs += 60_000;
}
