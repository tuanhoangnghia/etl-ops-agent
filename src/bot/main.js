// Trợ lý ETL trên Zalo: nghe tin nhắn 24/7, trả lời khi được tag trong nhóm hoặc nhắn riêng.
// Chạy:  node src/bot/main.js   (cần PORTAL_USER, PORTAL_PASS, ZALO_CREDS, ZALO_GROUP_ID, GOOGLE_CLOUD_PROJECT)
// Bot cũng tự gửi báo cáo hằng ngày lúc REPORT_TIME (mặc định 21:00, "off" để tắt). Cloud Run Job etl-monitor
// vẫn giữ để chạy tay/--dry-run hoặc dự phòng, nhưng không đặt lịch, để tài khoản Zalo phụ chỉ dùng ở một nơi.
import path from 'node:path';
import { Zalo, ThreadType } from 'zca-js';
import { PortalClient } from '../portalClient.js';
import { loadDayWith } from '../run.js';
import { env, requireEnv } from '../config.js';
import { addDays, formatDmy } from '../time.js';
import { Archive } from './archive.js';
import { Profiles } from './profiles.js';
import { createCalendar, roomsFromEvents, roomsFromEnv } from './calendar.js';
import { pendingDraft } from './tools/meeting.js';
import { createData } from './data.js';
import { createLlm, reply, summarizeDay, extractFacts } from './agent.js';
import { prepareTurn } from './turn.js';
import { Tracer } from './trace.js';
import { createMonitor } from './monitor.js';
import { createHeartbeat } from './health.js';
import { DraftStore } from './drafts.js';
import { shouldReply, toRecord, conversationKey, stripMentions, parseBotHours, isWorkingTime, nextOpening, hhmm } from './triggers.js';
import { createSender } from './zaloSend.js';
import { createGdt } from './gdt.js';
import { readCaptcha } from './captchaOcr.js';
import { loadSecretsDir } from './secrets.js';
import { addressOf, addressOverrides } from './people.js';
import { scheduleDailyReport, parseReportTime } from './dailyReport.js';
import { renderBackfill } from '../report.js';
import { isWorkday } from '../time.js';
import { BackfillAcks } from './backfillAcks.js';
import { mentionPeople } from '../zalo.js';

loadSecretsDir(env('SECRETS_DIR'));

const RATE_PER_HOUR = 20;
const MEMBERS_REFRESH_MS = 30 * 60 * 1000;
const HEARTBEAT_MS = 60 * 1000;
const MAINTENANCE_MS = 60 * 60 * 1000;
const MONITOR_MS = 15 * 60 * 1000;
const WINDOW_MS = 48 * 3600 * 1000;
const MAX_DIGEST_MESSAGES = 1500;
// systemd không tự khởi động lại khi thoát với mã này (xem deploy/etl-bot.service)
const EXIT_ZALO_LOGIN = 3;

const log = (...args) => console.log(new Date().toISOString(), ...args);

async function main() {
  const archive = new Archive(path.resolve(env('BOT_DATA_DIR', 'data')));
  const profiles = new Profiles(archive.dir);
  const tracer = new Tracer(archive.dir);

  const client = new PortalClient();
  await client.login(requireEnv('PORTAL_USER'), requireEnv('PORTAL_PASS'));
  const data = createData({
    acks: new BackfillAcks(archive.dir),
    reportTod: parseReportTime(env('REPORT_TIME', '21:00')),
    loadDay: loadDayWith(client),
    getDetails: (kind, jobId, flowId) => (kind === 'error' ? client.getErrorDetails(jobId, flowId) : client.getWarningDetails(jobId, flowId)),
  });
  const llm = createLlm();

  // Lịch Google của người vận hành (tùy chọn): đặt phòng họp + Google Meet khi được nhờ.
  const calendar = env('GOOGLE_CALENDAR_CREDS') ? createCalendar(JSON.parse(env('GOOGLE_CALENDAR_CREDS'))) : null;
  // bản nháp cuộc họp chờ xác nhận: "<cuộc trò chuyện>|<uid>" -> nháp; lưu ra đĩa để restart không mất
  const meetings = new DraftStore(path.join(archive.dir, 'meeting-drafts.json'));
  let rooms = roomsFromEnv(env('BOT_ROOMS', ''));
  // danh sách phòng học từ các cuộc họp có phòng trong 180 ngày qua và 60 ngày tới (không cần quyền quản trị Workspace)
  async function refreshRooms() {
    if (!calendar) return;
    try {
      const timeMin = new Date(Date.now() - 180 * 864e5).toISOString();
      const timeMax = new Date(Date.now() + 60 * 864e5).toISOString();
      const learned = roomsFromEvents(await calendar.listEvents({ timeMin, timeMax }));
      rooms = [...new Map([...roomsFromEnv(env('BOT_ROOMS', '')), ...learned].map((r) => [r.email, r])).values()];
      log(`Lịch ${calendar.account || ''}: ${rooms.length} phòng họp (${rooms.map((r) => r.name).join(', ')})`);
    } catch (err) {
      log('Không đọc được Google Calendar:', err.message);
    }
  }
  await refreshRooms();
  setInterval(refreshRooms, 24 * 3600e3);

  // selfListen: nhận cả tin do chính tài khoản này gửi (vd báo cáo 21:00 của job) để ghi vào nhật ký
  const zalo = new Zalo({ selfListen: true });
  let api;
  try {
    api = await zalo.login(JSON.parse(requireEnv('ZALO_CREDS')));
  } catch (err) {
    // phiên Zalo hết hạn: thử lại liên tục chỉ làm tài khoản phụ dễ bị khóa, phải quét QR lại
    log('Đăng nhập Zalo thất bại, cần quét QR lại (node scripts/zalo-login.js) rồi cập nhật secret ZALO_CREDS:', err.message);
    process.exit(EXIT_ZALO_LOGIN);
  }
  const self = { id: String(api.getOwnId()), name: 'Trợ lý ETL' };
  try {
    self.name = (await api.fetchAccountInfo())?.profile?.displayName || self.name;
  } catch { /* giữ tên mặc định */ }
  log(`Đăng nhập Zalo: ${self.name} (${self.id})`);

  const groups = env('BOT_GROUP_IDS', requireEnv('ZALO_GROUP_ID')).split(',').map((s) => s.trim()).filter(Boolean);
  const allowedGroups = new Set(groups);
  const members = new Set();
  const names = new Map();
  const genders = new Map();
  const overrides = addressOverrides();
  const groupNames = new Map();

  // Chỉ thành viên nhóm báo cáo được hỏi bot (kể cả nhắn riêng).
  async function refreshMembers() {
    try {
      const info = await api.getGroupInfo(groups);
      const uids = new Set();
      for (const gid of groups) {
        const g = info.gridInfoMap?.[gid];
        if (!g) continue;
        groupNames.set(gid, g.name || gid);
        for (const v of g.memVerList || []) uids.add(String(v).split('_')[0]);
      }
      uids.delete(self.id);
      if (!uids.size) return; // API trục trặc: giữ danh sách cũ
      members.clear();
      for (const u of uids) members.add(u);
      const ids = [...uids];
      for (let i = 0; i < ids.length; i += 50) {
        const res = await api.getGroupMembersInfo(ids.slice(i, i + 50));
        for (const [id, p] of Object.entries(res.profiles || {})) names.set(String(id).split('_')[0], p.displayName || p.zaloName);
        // giới tính người dùng tự khai trên Zalo, để xưng hô anh/chị cho đúng
        try {
          const info = await api.getUserInfo(ids.slice(i, i + 50));
          for (const [id, p] of Object.entries(info.changed_profiles || {})) {
            if (p.gender === 0 || p.gender === 1) genders.set(String(id).split('_')[0], p.gender);
          }
        } catch (err) {
          log('Không lấy được hồ sơ Zalo (giới tính):', err.message);
        }
      }
      log(`Thành viên được hỏi bot: ${members.size}`);
      log(`Xưng hô: ${[...members].map((u) => `${names.get(u) || u} (${u}) = ${addressOf(u, { overrides, genders }).term}`).join('; ')}`);
    } catch (err) {
      log('Không lấy được danh sách thành viên nhóm:', err.message);
    }
  }
  await refreshMembers();
  setInterval(refreshMembers, MEMBERS_REFRESH_MS);

  // Nạp 50 tin gần nhất của nhóm để có mạch ngay khi khởi động (trùng thì bỏ qua).
  for (const gid of groups) {
    try {
      const res = await api.getGroupChatHistory(gid, 50);
      let added = 0;
      for (const m of res.groupMsgs || []) if (archive.append(`g_${gid}`, toRecord(m, names))) added += 1;
      log(`Nạp lịch sử nhóm ${groupNames.get(gid) || gid}: thêm ${added} tin`);
    } catch (err) {
      log(`Không nạp được lịch sử nhóm ${gid}:`, err.message);
    }
  }

  const send = createSender({ api, archive, self });
  const gdt = createGdt(); // trình duyệt chỉ mở khi có người nhờ lấy captcha

  // Giờ trực (BOT_HOURS, mặc định 08:00-18:00 giờ VN): ngoài giờ không gọi Gemini để đỡ tốn token.
  const hours = parseBotHours(env('BOT_HOURS', '08:00-18:00'));
  const onDuty = () => isWorkingTime(hours, Date.now());
  log(hours ? `Bot trực từ ${hhmm(hours.start)} đến ${hhmm(hours.end)} (giờ VN)` : 'Bot trực cả ngày');
  const offHoursNotified = new Map(); // cuộc trò chuyện -> mốc mở cửa đã báo, để mỗi đêm chỉ báo một lần

  async function digest(key, date) {
    const saved = archive.getDigest(key, date);
    if (saved) return saved.text;
    const msgs = archive.readDay(key, date).filter((m) => m.kind !== 'report').slice(-MAX_DIGEST_MESSAGES);
    if (!msgs.length) return null;
    const text = await summarizeDay({ llm, messages: msgs, dateLabel: formatDmy(date) });
    if (date < data.today()) archive.setDigest(key, date, text); // hôm nay còn đang diễn ra thì chưa chốt
    return text;
  }

  // thành viên nhóm báo cáo: uid -> tên, để sổ tay biết "Thu Hà" là ai
  const directory = () => new Map([...members].map((u) => [u, names.get(u) || u]));

  const groupLabel = (gid) => `nhóm "${groupNames.get(gid) || gid}"`;
  function conversationOf(message, rec) {
    const key = conversationKey(message);
    const threadId = String(message.threadId);
    if (message.type === ThreadType.Group) {
      return { key, threadId, type: message.type, direct: false, label: groupLabel(threadId), memoryKeys: [{ key, label: groupLabel(threadId) }] };
    }
    const label = `nhắn riêng với ${rec.name}`;
    return { key, threadId, type: message.type, direct: true, label, memoryKeys: [{ key, label }, ...groups.map((g) => ({ key: `g_${g}`, label: groupLabel(g) }))] };
  }

  const asked = new Map();
  const warnedRate = new Set();
  function allow(uid) {
    const t = Date.now();
    const list = (asked.get(uid) || []).filter((x) => t - x < 3600 * 1000);
    if (list.length >= RATE_PER_HOUR) return false;
    list.push(t);
    asked.set(uid, list);
    warnedRate.delete(uid);
    return true;
  }

  // Trả lời tuần tự trong từng cuộc trò chuyện; ghi nhật ký thì làm ngay để không lỡ mạch.
  const queues = new Map();
  function enqueue(key, job) {
    const next = (queues.get(key) || Promise.resolve()).then(job).catch((err) => log('Lỗi khi trả lời:', err));
    queues.set(key, next);
  }

  async function respond(message, conv, rec) {
    const typing = () => api.sendTypingEvent(conv.threadId, conv.type).catch(() => {});
    typing();
    const keepTyping = setInterval(typing, 8000);
    let trace = null;
    try {
      const nowMs = Date.now();
      const history = archive.recent(conv.key, nowMs - WINDOW_MS).filter((m) => m.id !== rec.id);
      const question = message.type === ThreadType.Group ? stripMentions(rec.text, message.data.mentions, self.id) : rec.text;
      const pending = pendingDraft(meetings, conv.key, rec.uid);
      const { incoming, prompt, rule, calling } = prepareTurn({
        rec, question, history, nowMs, today: data.today(), conv, archive, profiles, pending, peopleOpts: { overrides, genders },
      });
      const speaker = { uid: rec.uid, name: rec.name };
      const ctx = {
        data,
        archive,
        profiles,
        speaker,
        incoming,
        calendar,
        rooms: () => rooms,
        meetings,
        directory: directory(),
        conv,
        digest,
        sendReport: (report) => send(conv, report, { kind: 'report' }),
        notify: (text) => send(conv, text),
        gdt,
        readCaptcha: (png) => readCaptcha({ llm, png }),
        sendImage: (shot, caption) => send.image(conv, shot, caption),
      };
      log(`Trả lời ${conv.label} (${rec.name}) [${rule}]: ${incoming.text.slice(0, 120)}`);
      trace = tracer.start({ kind: 'reply', conv: conv.key, speaker: rec.uid, input: incoming.text, rule, model: llm.model });
      const text = await reply({ llm, ctx, prompt, today: data.today(), firstStep: calling, trace });
      trace.end({ reply: text });
      // trích lại tin chỉ có "@bot" thì vô nghĩa và làm rối nhóm
      const quotable = message.type === ThreadType.Group && typeof message.data.content === 'string' && !!question;
      if (text) await send(conv, text, { quote: quotable ? message.data : undefined });
    } catch (err) {
      log('Lỗi khi trả lời:', err);
      trace?.end({ outcome: 'error', error: String(err.message || err).slice(0, 300) });
      await send(conv, 'Em đang gặp lỗi khi xử lý, anh/chị thử lại sau giúp em ạ.').catch(() => {});
    } finally {
      clearInterval(keepTyping);
    }
  }

  function handle(message) {
    const verdict = shouldReply({ message, selfId: self.id, allowedGroups, members });
    if (!verdict.record) {
      if (verdict.reason === 'stranger') log(`Bỏ qua tin riêng từ người không trong nhóm: ${message.data?.uidFrom}`);
      return;
    }
    const rec = toRecord(message, names);
    const conv = conversationOf(message, rec);
    archive.append(conv.key, rec);
    if (!verdict.reply) return;
    if (!onDuty()) {
      const opening = nextOpening(hours, Date.now());
      if (offHoursNotified.get(conv.key) !== opening) {
        offHoursNotified.set(conv.key, opening);
        log(`Ngoài giờ trực, không trả lời ${conv.label} (${rec.name})`);
        send(conv, `Em chỉ trực từ ${hhmm(hours.start)} đến ${hhmm(hours.end)} ạ. Anh/chị nhắn lại em trong giờ đó giúp em nhé.`).catch(() => {});
      }
      return;
    }
    if (!allow(rec.uid)) {
      if (!warnedRate.has(rec.uid)) {
        warnedRate.add(rec.uid);
        send(conv, `Anh/chị hỏi em hơi nhiều rồi ạ (tối đa ${RATE_PER_HOUR} câu/giờ), lát nữa hỏi lại em nhé.`).catch(() => {});
      }
      return;
    }
    enqueue(conv.key, () => respond(message, conv, rec));
  }

  // Đọc lại hội thoại của một ngày (như khi ngủ) để ghi vào sổ tay những điều bền về con người mà lúc chat em bỏ sót.
  // Không đè điều đã ghi trong chính ngày đó; không ghi nội dung ra log.
  async function learn(key, date) {
    if (profiles.isConsolidated(key, date)) return;
    const msgs = archive.readDay(key, date).filter((m) => m.kind !== 'report').slice(-MAX_DIGEST_MESSAGES);
    if (msgs.some((m) => !m.self)) {
      const facts = await extractFacts({ llm, messages: msgs, dateLabel: formatDmy(date) });
      const participants = new Map(msgs.filter((m) => !m.self && m.uid).map((m) => [m.name, String(m.uid)]));
      const results = profiles.absorb(facts, {
        participants, directory: directory(), conv: key,
        dayStart: Date.parse(`${date}T00:00:00+07:00`), ts: Date.parse(`${date}T23:59:00+07:00`),
      });
      for (const r of results) log(`Sổ tay ${key} ${date}: ${r.person} – ${r.topic}: ${r.result}`);
    }
    profiles.markConsolidated(key, date);
  }

  // Hằng giờ: quên những gì quá 30 ngày, chốt nhật ký của hôm qua, ghi sổ tay từ hội thoại hôm qua.
  // Hai việc sau gọi Gemini nên chỉ làm trong giờ trực (lượt đầu sau giờ mở cửa).
  async function maintenance() {
    const yesterday = addDays(data.today(), -1);
    try {
      archive.prune();
      tracer.prune();
      if (!onDuty()) return;
      for (const key of archive.keys()) if (archive.readDay(key, yesterday).length) await digest(key, yesterday);
    } catch (err) {
      log('Lỗi bảo trì nhật ký:', err.message);
    }
    for (const key of archive.keys()) {
      try {
        await learn(key, yesterday);
      } catch (err) {
        log(`Lỗi đọc lại hội thoại ${key} ${yesterday}:`, err.message);
      }
    }
  }
  setInterval(maintenance, MAINTENANCE_MS);
  maintenance();

  // Báo cáo hằng ngày gửi từ chính bot (cùng phiên Zalo) vào nhóm báo cáo; Cloud Run Job không còn lịch tự chạy.
  const reportGroup = requireEnv('ZALO_GROUP_ID');
  const reportConv = { key: `g_${reportGroup}`, threadId: reportGroup, type: ThreadType.Group };
  scheduleDailyReport({
    dataDir: archive.dir,
    reportTime: env('REPORT_TIME', '21:00'),
    log,
    run: async (date) => {
      const { report } = await data.check(date, { useAi: true, mentionPeople: mentionPeople() });
      await send(reportConv, report, { kind: 'report' });
    },
    notifyFailure: (err) => send(reportConv, `⚠️ MONITOR ETL ${formatDmy(err.date)}: tối nay em không kiểm tra được portal (${err.message.slice(0, 150)}). Anh/chị kiểm tra tay giúp em ạ.`),
  });

  // Tin NHẮC CHẠY BÙ riêng, buổi sáng thứ Hai–thứ Sáu; không có gì để nhắc thì không gửi.
  const backfillTime = env('BACKFILL_TIME', '09:00');
  scheduleDailyReport({
    dataDir: archive.dir,
    reportTime: backfillTime,
    label: 'tin nhắc chạy bù',
    stateFile: 'backfill-reminder.json',
    skipDate: (date) => !isWorkday(date),
    log,
    run: async (date, { previousSent }) => {
      // lượt chạy bù kể từ tin nhắc trước (thứ Hai: từ sáng thứ Sáu), tối đa 7 ngày
      const prev = previousSent ? Date.parse(`${previousSent}T${backfillTime}:00+07:00`) : NaN;
      const doneSince = Math.max(Number.isFinite(prev) ? prev : Date.now() - 864e5, Date.now() - 7 * 864e5);
      const msg = renderBackfill({ date, backfill: await data.backfillCheck({ doneSince }), mentionPeople: mentionPeople() });
      if (msg) await send(reportConv, msg, { kind: 'report' });
      else log('Không có việc chạy bù để nhắc');
    },
    notifyFailure: async (err) => log(`Không gửi được tin nhắc chạy bù ${err.date}:`, err.message),
  });

  // Giám sát bot: cảnh báo chất lượng/chi phí từ trace nhắn riêng cho admin (BOT_ADMIN_UIDS), tổng kết tuần sáng thứ Hai.
  const admins = env('BOT_ADMIN_UIDS', '').split(',').map((s) => s.trim()).filter(Boolean);
  if (admins.length) {
    const notifyAdmins = async (text) => {
      for (const uid of admins) await send({ key: `u_${uid}`, threadId: uid, type: ThreadType.User }, text, { kind: 'report' }).catch((err) => log(`Không nhắn được admin ${uid}:`, err.message));
    };
    const monitor = createMonitor({ tracer, notify: notifyAdmins, stateFile: path.join(archive.dir, 'monitor-state.json'), log });
    const runMonitor = () => monitor.tick().catch((err) => log('Lỗi giám sát:', err.message));
    setInterval(runMonitor, MONITOR_MS);
    setTimeout(runMonitor, 60_000);
  }

  // Heartbeat lên Cloud Monitoring: bot chết/VM tắt/Zalo mất kết nối lâu thì Cloud Monitoring gửi email (deploy/monitoring.sh).
  let zaloConnected = false;
  const project = env('GOOGLE_CLOUD_PROJECT', '');
  if (project && env('BOT_HEARTBEAT', 'on') !== 'off') createHeartbeat({ project, state: () => ({ zaloConnected }), log }).start();

  const { listener } = api;
  let beat = null;
  const down = (code, reason) => {
    zaloConnected = false;
    clearInterval(beat);
    archive.offline();
    log(`listener ngắt kết nối (${code}) ${reason || ''}`);
  };
  listener.on('connected', () => {
    log('listener connected');
    zaloConnected = true;
    archive.online();
    clearInterval(beat);
    beat = setInterval(() => archive.heartbeat(), HEARTBEAT_MS);
  });
  listener.on('disconnected', down);
  listener.on('closed', (code, reason) => {
    down(code, reason);
    // 3000/3003: tài khoản phụ đang được mở ở nơi khác (Zalo Web) và đá phiên này ra
    const wait = code === 3000 || code === 3003 ? 5 * 60 * 1000 : 30 * 1000;
    if (wait > 30_000) log('CẢNH BÁO: phiên Zalo bị đá ra, có thể tài khoản phụ đang mở Zalo Web ở nơi khác');
    setTimeout(() => listener.start({ retryOnClose: true }), wait);
  });
  listener.on('error', (err) => log('listener lỗi:', err?.message || err));
  listener.on('message', (m) => {
    try {
      handle(m);
    } catch (err) {
      log('Lỗi xử lý tin:', err);
    }
  });
  listener.start({ retryOnClose: true });

  const stop = () => {
    log('Dừng bot');
    gdt.close();
    archive.offline();
    listener.stop();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

process.on('unhandledRejection', (err) => log('unhandledRejection:', err));
main().catch((err) => {
  log('Bot không khởi động được:', err);
  process.exit(1);
});
