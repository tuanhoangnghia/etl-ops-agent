// Giám sát chất lượng và chi phí của chính bot, dựa trên trace (src/bot/trace.js).
// Mỗi lần kiểm tra (tick): xét các luật dưới đây; luật mới vượt ngưỡng thì nhắn riêng cho admin, luật đang báo
// mà hết vượt thì nhắn "đã ổn lại". Cùng một luật không nhắc lại quá 1 lần / REMIND_MS. Sáng thứ Hai gửi tổng kết tuần.
// Việc "bot còn sống không" KHÔNG làm ở đây (bot chết thì không tự báo được): xem src/bot/health.js + deploy/monitoring.sh.
import fs from 'node:fs';
import { summarize, formatSummary } from './trace.js';
import { vnDateString } from '../time.js';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const REMIND_MS = 6 * HOUR;
const WEEKLY = { weekday: 1, minute: 8 * 60 + 30 }; // thứ Hai 08:30 giờ VN

const turnsIn = (records, now, ms) => records.filter((r) => r.kind === 'reply' && r.ts >= now - ms);
const pct = (x) => `${Math.round(x * 100)}%`;

/**
 * Luật cảnh báo. check(records, now) trả về chuỗi mô tả khi vượt ngưỡng, hoặc null.
 * Ngưỡng có số lượt tối thiểu để vài câu hỏi lẻ tẻ không gây báo động giả.
 */
export const RULES = [
  {
    key: 'llm_errors',
    title: 'Gemini lỗi nhiều',
    check(records, now) {
      const t = turnsIn(records, now, HOUR);
      const bad = t.filter((r) => r.llm.some((x) => x.error) || r.outcome === 'error').length;
      return t.length >= 3 && bad / t.length >= 0.2 ? `${bad}/${t.length} lượt trong 1 giờ qua gặp lỗi khi gọi Gemini (${pct(bad / t.length)})` : null;
    },
  },
  {
    key: 'latency',
    title: 'Trả lời chậm',
    check(records, now) {
      const t = turnsIn(records, now, HOUR);
      const s = summarize(t);
      return t.length >= 5 && s.latency_ms.p95 > 30_000 ? `p95 độ trễ 1 giờ qua là ${(s.latency_ms.p95 / 1000).toFixed(0)}s (${t.length} lượt)` : null;
    },
  },
  {
    key: 'bad_outcomes',
    title: 'Nhiều câu trả lời hỏng',
    check(records, now) {
      const t = turnsIn(records, now, DAY);
      const bad = t.filter((r) => ['fallback', 'max_steps', 'error'].includes(r.outcome)).length;
      return t.length >= 10 && bad / t.length >= 0.1 ? `${bad}/${t.length} lượt trong 24 giờ qua kết thúc bằng fallback/hết số bước/lỗi (${pct(bad / t.length)})` : null;
    },
  },
  {
    key: 'tokens',
    title: 'Token tăng vọt',
    check(records, now) {
      const sum = (xs) => xs.reduce((n, r) => n + (r.tokens?.total || 0), 0);
      const last = sum(turnsIn(records, now, DAY));
      const before = records.filter((r) => r.kind === 'reply' && r.ts < now - DAY && r.ts >= now - 8 * DAY);
      const avg = sum(before) / 7;
      // chưa có đủ lịch sử để so (bot mới chạy) thì không coi là tăng vọt
      return before.length >= 10 && last > Math.max(2 * avg, 500_000) ? `24 giờ qua dùng ${last} token, gấp ${(last / avg).toFixed(1)} lần trung bình 7 ngày trước (${Math.round(avg)}/ngày)` : null;
    },
  },
];

/** Luật đang vượt ngưỡng: [{ key, title, detail }]. */
export function evaluate(records, now, rules = RULES) {
  return rules.flatMap((r) => {
    const detail = r.check(records, now);
    return detail ? [{ key: r.key, title: r.title, detail }] : [];
  });
}

function vnClock(now) {
  const d = new Date(now + 7 * HOUR);
  return { date: vnDateString(new Date(now)), weekday: d.getUTCDay(), minute: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

/**
 * tracer: Tracer; notify(text): nhắn admin; stateFile: nơi nhớ luật nào đang báo (để không báo trùng sau khi restart).
 * Trả về { tick } để gọi định kỳ.
 */
export function createMonitor({ tracer, notify, stateFile, now = () => Date.now(), rules = RULES, log = console.log }) {
  let state = { active: {}, weekly: null };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
  } catch { /* chưa có */ }
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));

  async function tick() {
    const t = now();
    const records = tracer.read(9);
    const firing = evaluate(records, t, rules);
    const keys = new Set(firing.map((f) => f.key));
    for (const f of firing) {
      const a = state.active[f.key];
      if (a && t - a.notifiedAt < REMIND_MS) continue;
      await notify(`⚠️ TRỢ LÝ ETL – ${f.title.toUpperCase()}\n${f.detail}.${a ? `\n(Vẫn còn từ ${new Date(a.since + 7 * HOUR).toISOString().slice(11, 16)} ${vnDateString(new Date(a.since)).slice(5).split('-').reverse().join('/')})` : ''}\nXem: node scripts/trace-stats.js --days=1 trên VM.`);
      state.active[f.key] = { since: a?.since ?? t, notifiedAt: t };
      log(`Monitor: cảnh báo ${f.key}: ${f.detail}`);
    }
    for (const key of Object.keys(state.active)) {
      if (keys.has(key)) continue;
      const title = rules.find((r) => r.key === key)?.title || key;
      await notify(`✅ TRỢ LÝ ETL – ĐÃ ỔN LẠI: ${title}.`);
      delete state.active[key];
      log(`Monitor: hết cảnh báo ${key}`);
    }
    const c = vnClock(t);
    if (c.weekday === WEEKLY.weekday && c.minute >= WEEKLY.minute && state.weekly !== c.date) {
      const week = records.filter((r) => r.ts >= t - 7 * DAY);
      await notify(formatSummary(summarize(week), '📊 TRỢ LÝ ETL – TỔNG KẾT 7 NGÀY'));
      state.weekly = c.date;
    }
    save();
    return firing;
  }

  return { tick, state: () => state };
}
