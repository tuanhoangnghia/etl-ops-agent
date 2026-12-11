import { compact } from '../../gemini.js';
import { formatDmy } from '../../time.js';
import { tool, P, day, days, countBy, flowName, matchSource, runKey, vnTime } from './common.js';

const slim = (findings) => compact(findings).map(({ level, type, source, flow, what, occurrences, messages }) => ({
  level, type, source, flow, what, occurrences, messages: messages.slice(0, 3),
}));

export const checkDay = tool(
  'check_day',
  'Chạy bộ luật kiểm tra như báo cáo hằng ngày cho 1 ngày (khung 24h đến 21:00 ngày đó, hoặc đến giờ hiện tại nếu là hôm nay) và trả kết quả để em suy luận. KHÔNG gửi báo cáo.',
  { date: P.date() },
  ['date'],
  async (ctx, { date }) => {
    const d = day(ctx, date);
    const r = await ctx.data.check(d);
    const real = r.findings.filter((f) => f.level !== 'info');
    return {
      date: d,
      window: `24 giờ đến ${r.summary.windowEnd} ngày ${formatDmy(d)}`,
      status: r.report.status,
      total_runs: r.summary.totalRuns,
      tabs_with_data: r.summary.sourcesWithData,
      runs_per_tab: countBy(r.today, (f) => f.SRC),
      findings: slim(real),
      info: r.findings.filter((f) => f.level === 'info').map((f) => ({ type: f.type, source: f.src, flow: f.flow, what: f.what, count: f.count })),
    };
  },
);

export const tabSummary = tool(
  'tab_summary',
  'Tóm tắt một tab trong 1 ngày lịch (như khi mở tab đó trên portal): từng lượt của mỗi luồng (giờ, trạng thái, bản ghi), số lượt trong khung 24h của báo cáo so với thường lệ, và các phát hiện của luật cho tab này.',
  { date: P.date(), source: P.source },
  ['date', 'source'],
  async (ctx, { date, source }) => {
    const d = day(ctx, date);
    const src = String(source).toUpperCase();
    const [flows, r] = await Promise.all([ctx.data.loadDay(d), ctx.data.check(d)]);
    const mine = flows.filter((f) => matchSource(f, src))
      .sort((a, b) => String(a.FLOW_START_TIME).localeCompare(String(b.FLOW_START_TIME)));
    // số lượt theo ngày lịch (portal) khác số lượt trong khung 24h của báo cáo: gửi cả hai để Gemini không lẫn
    const inWindow = countBy(r.today.filter((f) => f.SRC === src), runKey);
    const perFlow = {};
    for (const f of mine) {
      const k = flowName(f);
      const p = perFlow[k] || (perFlow[k] = {
        runs: 0, statuses: {}, run_list: [], data_warning_runs: 0,
        report_window_runs: inWindow[runKey(f)] || 0,
        usual_runs: r.baseline.keys.get(runKey(f))?.expectedRuns ?? null,
      });
      p.runs += 1;
      p.statuses[f.FLOW_STATUS ?? '(rỗng)'] = (p.statuses[f.FLOW_STATUS ?? '(rỗng)'] || 0) + 1;
      p.run_list.push(`${vnTime(f.FLOW_START_TIME)?.slice(11)} ${f.FLOW_STATUS ?? '(rỗng)'} ${f.SOURCE_RECORD_COUNT}→${f.TARGET_RECORD_COUNT}`);
      if (f.ETL_ERROR_FLAG === 1) p.data_warning_runs += 1;
    }
    const isToday = d === ctx.data.today();
    return {
      date: d,
      tab: src,
      frame: `runs/run_list: ngày lịch ${formatDmy(d)} 00:00–23:59 như portal${isToday ? `, mới đến ${r.summary.windowEnd} nên các lượt sau giờ này (vd lượt 23:59) chưa chạy` : ''}. `
        + `report_window_runs/usual_runs: khung 24h đến ${r.summary.windowEnd} mà báo cáo dùng (lượt 23:59 hôm trước tính vào hôm nay).`,
      total_runs: mine.length,
      statuses: countBy(mine, (f) => f.FLOW_STATUS ?? '(rỗng)'),
      flows: perFlow,
      rule_findings: slim(r.findings.filter((f) => f.src === src || f.src === 'ALL')),
    };
  },
);

export const rangeStats = tool(
  'range_stats',
  'Thống kê kết quả luật theo từng ngày trong một khoảng (tối đa 31 ngày): trạng thái, số lỗi theo loại, tab bị lỗi, lỗi đầu tiên; có thể lọc 1 tab. Dùng cho câu hỏi kiểu "tuần này tab nào hay lỗi nhất".',
  { start_date: P.date('Từ ngày'), end_date: P.date('Đến ngày'), source: P.source },
  ['start_date', 'end_date'],
  async (ctx, { start_date: from, end_date: to, source }) => {
    const src = source ? String(source).toUpperCase() : null;
    const out = [];
    const errorDaysByTab = {};
    for (const d of days(ctx, from, to)) {
      const r = await ctx.data.check(d);
      const fs = r.findings.filter((f) => f.level !== 'info' && (!src || f.src === src || f.src === 'ALL'));
      const errors = fs.filter((f) => f.level === 'error');
      for (const t of new Set(errors.map((f) => f.src))) errorDaysByTab[t] = (errorDaysByTab[t] || 0) + 1;
      out.push({
        date: d,
        status: errors.length ? 'error' : fs.length ? 'warn' : 'ok',
        errors: errors.length,
        warnings: fs.length - errors.length,
        types: countBy(fs, (f) => f.type),
        tabs_with_errors: [...new Set(errors.map((f) => f.src))],
        first_error: errors[0] ? `${errors[0].src}${errors[0].flow ? ` – ${errors[0].flow}` : ''}: ${errors[0].what}${errors[0].details[0] ? ` (${errors[0].details[0].message.slice(0, 120)})` : ''}` : null,
      });
    }
    return { tab: src, days: out, error_days_by_tab: errorDaysByTab };
  },
);
