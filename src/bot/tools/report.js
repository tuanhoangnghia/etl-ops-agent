import { summarize } from '../../gemini.js';
import { formatDmy } from '../../time.js';
import { renderRange } from '../rangeReport.js';
import { tool, P, day, days } from './common.js';

const MAX_RANGE = 31;
const SENT_NOTE = 'Báo cáo đã hiện trong cuộc trò chuyện. Trả lời đúng [IM_LANG], trừ khi người hỏi còn hỏi thêm điều khác.';

export const sendReport = tool(
  'send_report',
  'Gửi BÁO CÁO đúng mẫu báo cáo hằng ngày (🔴/🟡/✅, danh sách lỗi, Gợi ý) cho 1 ngày vào cuộc trò chuyện. Dùng khi được nhờ "check / kiểm tra / báo cáo" một ngày. Công cụ tự gửi tin; em không viết lại báo cáo.',
  { date: P.date() },
  ['date'],
  async (ctx, { date }) => {
    const d = day(ctx, date);
    const r = await ctx.data.check(d, { useAi: true });
    await ctx.sendReport(r.report);
    ctx.reportsSent = (ctx.reportsSent || 0) + 1;
    return { sent: true, date: d, status: r.report.status, header: r.report.text.split('\n')[0], note: SENT_NOTE };
  },
);

export const sendReportRange = tool(
  'send_report_range',
  `Gửi BÁO CÁO cho một khoảng ngày (tối đa ${MAX_RANGE} ngày): mỗi ngày một dòng 🔴/🟡/✅ kèm lỗi chính, cuối có Gợi ý chung. Dùng khi được nhờ "check từ ngày A đến ngày B", "check tuần này". Công cụ tự gửi tin.`,
  { start_date: P.date('Từ ngày'), end_date: P.date('Đến ngày') },
  ['start_date', 'end_date'],
  async (ctx, { start_date: from, end_date: to }) => {
    let range;
    try {
      range = days(ctx, from, to, 7, MAX_RANGE);
    } catch (err) {
      return { sent: false, error: err.message };
    }
    if (range.length > 3) await ctx.notify(`Em đang kiểm tra ${range.length} ngày (${formatDmy(range[0])} → ${formatDmy(range.at(-1))}), anh/chị chờ em chút ạ…`);
    const results = [];
    for (const d of range) results.push({ date: d, ...(await ctx.data.check(d)) });
    let ai = null;
    try {
      ai = await summarize(results.flatMap((r) => r.findings));
    } catch (err) {
      console.error('Gemini lỗi khi tóm tắt khoảng ngày:', err.message);
    }
    const report = renderRange({ from: range[0], to: range.at(-1), days: results, ai });
    await ctx.sendReport(report);
    ctx.reportsSent = (ctx.reportsSent || 0) + 1;
    return { sent: true, from: range[0], to: range.at(-1), counts: report.counts, note: SENT_NOTE };
  },
);
