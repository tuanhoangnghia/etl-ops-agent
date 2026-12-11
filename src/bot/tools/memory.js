import { vnStamp, weekday } from '../dates.js';
import { tool, P, day, days, page } from './common.js';

// Trong nhóm chỉ lục nhật ký của chính nhóm đó; khi nhắn riêng thì lục được cả cuộc riêng và nhóm báo cáo
// (không bao giờ đưa tin nhắn riêng của người khác ra).
const scopes = (ctx) => ctx.conv.memoryKeys;

export const recallDay = tool(
  'recall_day',
  'Nhớ lại một ngày cũ trong nhật ký hội thoại (lưu 30 ngày): tóm tắt công việc đã bàn hôm đó, báo cáo em đã gửi, ai tham gia, và em có mặt (đang kết nối) bao lâu hôm đó. Dùng để lục ngược từng ngày khi người hỏi nhắc tới chuyện cũ không rõ.',
  { date: P.date() },
  ['date'],
  async (ctx, { date }) => {
    const d = day(ctx, date);
    if (ctx.archive.isForgotten(d)) return { date: d, forgotten: true, note: 'Quá 30 ngày, nhật ký đã bị xóa.' };
    const threads = [];
    for (const { key, label } of scopes(ctx)) {
      const msgs = ctx.archive.readDay(key, d);
      const chats = msgs.filter((m) => m.kind !== 'report');
      const reports = msgs.filter((m) => m.kind === 'report').map((m) => ({ time: vnStamp(m.ts).slice(6), header: m.text.split('\n')[0] }));
      const digest = chats.length ? await ctx.digest(key, d) : null;
      threads.push({
        conversation: label,
        messages: chats.length,
        participants: [...new Set(chats.filter((m) => !m.self).map((m) => m.name))],
        first_last: chats.length ? [vnStamp(chats[0].ts).slice(6), vnStamp(chats.at(-1).ts).slice(6)] : null,
        digest,
        reports_sent: reports,
      });
    }
    const presence = ctx.archive.coverage(d);
    return {
      date: d,
      weekday: weekday(d),
      bot_present: { share_of_day: presence.share, intervals: presence.intervals },
      note: presence.share < 0.5 ? 'Hôm đó em không có mặt phần lớn thời gian, có thể thiếu tin nhắn.' : undefined,
      threads,
    };
  },
);

export const readConversation = tool(
  'read_conversation',
  'Đọc nguyên văn tin nhắn của một ngày trong nhật ký hội thoại, có thể giới hạn khoảng giờ hoặc lọc từ khóa; 80 tin mỗi trang.',
  {
    date: P.date(),
    start_time: { type: 'string', description: 'HH:MM' },
    end_time: { type: 'string', description: 'HH:MM' },
    query: { type: 'string', description: 'Chỉ lấy tin có chứa từ này' },
    offset: P.offset,
  },
  ['date'],
  async (ctx, { date, start_time: fromTime, end_time: toTime, query, offset }) => {
    const d = day(ctx, date);
    if (ctx.archive.isForgotten(d)) return { date: d, forgotten: true };
    const q = query ? String(query).toLowerCase() : null;
    const rows = [];
    for (const { key, label } of scopes(ctx)) {
      for (const m of ctx.archive.readDay(key, d)) {
        const hm = vnStamp(m.ts).slice(6);
        if ((fromTime && hm < fromTime) || (toTime && hm > toTime)) continue;
        if (q && !`${m.name} ${m.text}`.toLowerCase().includes(q)) continue;
        rows.push({
          conversation: label,
          time: hm,
          name: m.self ? 'Trợ lý (em)' : m.name,
          text: m.kind === 'report' ? `[báo cáo] ${m.text.slice(0, 600)}` : m.text.slice(0, 1500),
          quote: m.quote ? `${m.quote.name || ''}: ${String(m.quote.text).slice(0, 200)}` : undefined,
        });
      }
    }
    return { date: d, ...page(rows, offset, 80) };
  },
);

export const searchConversation = tool(
  'search_conversation',
  'Tìm từ khóa (tên tab, luồng, mã lỗi, tên người...) trong nhật ký hội thoại (mặc định 30 ngày gần nhất): những ngày có nhắc tới và các tin khớp.',
  { text: { type: 'string' }, start_date: P.date('Từ ngày'), end_date: P.date('Đến ngày') },
  ['text'],
  async (ctx, { text, start_date: from, end_date: to }) => {
    const range = days(ctx, from, to, 30, 31);
    const out = [];
    for (const { key, label } of scopes(ctx)) {
      for (const r of ctx.archive.search(key, text, range[0], range.at(-1))) out.push({ conversation: label, ...r });
    }
    return { text, from: range[0], to: range.at(-1), days: out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 20) };
  },
);

export const forgetConversation = tool(
  'forget_conversation',
  'Xóa toàn bộ trí nhớ và nhật ký của cuộc trò chuyện hiện tại. CHỈ dùng khi người dùng yêu cầu rõ ràng "quên đi", "xóa bộ nhớ".',
  {},
  [],
  async (ctx) => {
    ctx.archive.forget(ctx.conv.key);
    ctx.forgotten = true;
    return { done: true };
  },
);
