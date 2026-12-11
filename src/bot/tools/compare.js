import { THRESHOLDS } from '../../config.js';
import { addDays, formatDuration } from '../../time.js';
import { tool, P, day, days, runRow, matchFlow, matchSource, runKey, flowName, durationOf, countBy, vnTime } from './common.js';

export const flowHistory = tool(
  'flow_history',
  'Lịch sử chạy của 1 luồng theo từng ngày lịch (mặc định 7 ngày, tối đa 31): giờ chạy, trạng thái, số bản ghi nguồn/đích, thời lượng của từng lượt. Dùng khi được hỏi số records/bản ghi của một bảng theo từng ngày; chỉ biết tên bảng (vd dwb_employees) thì bỏ trống source.',
  { source: P.source, flow: P.flow, start_date: P.date('Từ ngày'), end_date: P.date('Đến ngày') },
  ['flow'],
  async (ctx, { source, flow, start_date: from, end_date: to }) => {
    const out = [];
    for (const d of days(ctx, from, to, 7)) {
      const runs = (await ctx.data.loadDay(d)).filter((f) => matchSource(f, source) && matchFlow(f, flow))
        .sort((a, b) => String(a.FLOW_START_TIME).localeCompare(String(b.FLOW_START_TIME)));
      out.push({
        date: d,
        runs: runs.length,
        list: runs.map((f) => {
          const r = runRow(f);
          return { flow: r.target, time: r.start?.slice(11), status: r.status, source_records: r.source_records, target_records: r.target_records, duration: r.duration, data_warning: r.data_warning };
        }),
      });
    }
    return { tab: source ? String(source).toUpperCase() : '(mọi tab)', flow, days: out };
  },
);

function summarizeDay(flows) {
  const m = new Map();
  for (const f of flows) {
    const k = runKey(f);
    const s = m.get(k) || { flow: flowName(f), tab: f.SRC, runs: 0, statuses: {}, target_records: 0, max_duration_ms: 0 };
    s.runs += 1;
    s.statuses[f.FLOW_STATUS ?? '(rỗng)'] = (s.statuses[f.FLOW_STATUS ?? '(rỗng)'] || 0) + 1;
    s.target_records += Number(f.TARGET_RECORD_COUNT) || 0;
    s.max_duration_ms = Math.max(s.max_duration_ms, durationOf(f) || 0);
    m.set(k, s);
  }
  return m;
}

export const compareDays = tool(
  'compare_days',
  'So sánh 2 ngày lịch (có thể lọc 1 tab): luồng chỉ có ở ngày này mà không có ở ngày kia, luồng khác số lượt/trạng thái/số bản ghi/thời lượng.',
  { date_a: P.date('Ngày thứ nhất'), date_b: P.date('Ngày thứ hai'), source: P.source },
  ['date_a', 'date_b'],
  async (ctx, { date_a: a, date_b: b, source }) => {
    const da = day(ctx, a);
    const db = day(ctx, b);
    const [fa, fb] = await Promise.all([da, db].map(async (d) => (await ctx.data.loadDay(d)).filter((f) => matchSource(f, source))));
    const A = summarizeDay(fa);
    const B = summarizeDay(fb);
    const label = (s) => `${s.tab} – ${s.flow}`;
    const changed = [];
    for (const [k, x] of A) {
      const y = B.get(k);
      if (!y) continue;
      const sameStatus = JSON.stringify(x.statuses) === JSON.stringify(y.statuses);
      if (x.runs === y.runs && sameStatus && x.target_records === y.target_records) continue;
      changed.push({
        flow: label(x),
        runs: [x.runs, y.runs],
        statuses: [x.statuses, y.statuses],
        target_records: [x.target_records, y.target_records],
        max_duration: [formatDuration(x.max_duration_ms), formatDuration(y.max_duration_ms)],
      });
    }
    return {
      date_a: da,
      date_b: db,
      total_runs: [fa.length, fb.length],
      runs_per_tab: [countBy(fa, (f) => f.SRC), countBy(fb, (f) => f.SRC)],
      only_in_a: [...A].filter(([k]) => !B.has(k)).map(([, s]) => label(s)),
      only_in_b: [...B].filter(([k]) => !A.has(k)).map(([, s]) => label(s)),
      changed: changed.slice(0, 60),
      changed_total: changed.length,
    };
  },
);

export const flowBaseline = tool(
  'flow_baseline',
  'Mức "bình thường" mà bộ luật dùng cho 1 luồng (từ 14 ngày trước ngày đã cho): có chạy đều không, số lượt/ngày thường lệ, khoảng bản ghi đích min–max, thời lượng trung vị, tỉ lệ lệch nguồn/đích, giờ chạy thường gặp.',
  { source: P.source, flow: P.flow, date: P.date('Ngày tham chiếu (mặc định hôm nay)') },
  ['source', 'flow'],
  async (ctx, { source, flow, date }) => {
    const d = date ? day(ctx, date) : ctx.data.today();
    const r = await ctx.data.check(d);
    const src = String(source).toUpperCase();
    const keys = [...r.baseline.keys.values()].filter((s) => {
      const [ks, integration, target] = s.key.split('|');
      return ks === src && matchFlow({ INTEGRATION_NAME: integration, TARGET_DATA: target }, flow);
    });
    if (!keys.length) return { error: `Không thấy luồng "${flow}" trong tab ${src} ở 14 ngày trước ${d}.` };
    const times = {};
    for (let i = 1; i <= THRESHOLDS.historyDays; i++) {
      for (const f of await ctx.data.loadDay(addDays(d, -i))) {
        if (!keys.some((s) => s.key === runKey(f))) continue;
        const hm = vnTime(f.FLOW_START_TIME)?.slice(11, 16);
        if (hm) times[hm] = (times[hm] || 0) + 1;
      }
    }
    return {
      reference_date: d,
      history_days: r.baseline.historyDays,
      flows: keys.map((s) => ({
        flow: s.key.split('|')[2] || s.key.split('|')[1],
        runs_regularly: s.regular,
        expected_runs_per_day: s.expectedRuns,
        target_records_range: [s.minTarget, s.maxTarget],
        median_duration: s.medianDurationMs === null ? null : formatDuration(s.medianDurationMs),
        source_target_mismatch_share: Math.round(s.mismatchShare * 100) / 100,
        days_with_data_warnings: s.flagged.length,
      })),
      usual_start_times: Object.entries(times).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t, n]) => `${t} (${n} lần)`),
    };
  },
);
