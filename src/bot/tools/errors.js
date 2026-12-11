import { messagePattern, patternStatus, patternStatusText } from '../../checks.js';
import { THRESHOLDS } from '../../config.js';
import { addDays } from '../../time.js';
import { fold } from '../archive.js';
import { tool, P, day, days, page, runRow, matchFlow, matchSource, detailRow, byPattern, flowName } from './common.js';

const LOOKBACK_DAYS = THRESHOLDS.historyDays;

async function detailsOf(ctx, f, kind) {
  const out = [];
  if (kind !== 'warning') out.push(...(await ctx.data.getDetails('error', f.JOBID, f.FLOWID)).map((r) => ({ ...r, kind: 'error' })));
  if (kind !== 'error' && f.ETL_ERROR_FLAG === 1) out.push(...(await ctx.data.getDetails('warning', f.JOBID, f.FLOWID)).map((r) => ({ ...r, kind: 'warning' })));
  return out;
}

export const runDetails = tool(
  'run_details',
  'Đọc từng dòng chi tiết lỗi (Error details) và/hoặc cảnh báo dữ liệu (ETL Details): thông điệp, thời điểm tạo, gom theo mẫu + số lượng, có phân trang. Chỉ định 1 lượt bằng job_id + flow_id, hoặc mọi lượt của 1 luồng trong 1 ngày bằng date + source + flow.',
  {
    job_id: { type: 'integer' },
    flow_id: { type: 'integer' },
    date: P.date(),
    source: P.source,
    flow: P.flow,
    kind: { type: 'string', enum: ['error', 'warning', 'both'], description: 'error = Error details, warning = ETL Details (cảnh báo dữ liệu)' },
    offset: P.offset,
  },
  [],
  async (ctx, { job_id: jobId, flow_id: flowId, date, source, flow, kind = 'both', offset }) => {
    let runs;
    if (jobId && flowId) {
      const f = await ctx.data.findRun(jobId, flowId, date ? day(ctx, date) : null);
      if (!f) return { error: 'Không tìm thấy lượt chạy này, hãy cho biết ngày (date).' };
      runs = [f];
    } else {
      if (!date || !source || !flow) return { error: 'Cần job_id + flow_id, hoặc date + source + flow.' };
      runs = (await ctx.data.loadDay(day(ctx, date))).filter((f) => matchSource(f, source) && matchFlow(f, flow));
      if (!runs.length) return { error: 'Không có lượt chạy nào khớp trong ngày đó.' };
    }
    const rows = [];
    for (const f of runs) for (const r of await detailsOf(ctx, f, kind)) rows.push({ ...r, run: `${f.JOBID}/${f.FLOWID}` });
    const listed = rows.map((r, i) => ({ ...detailRow(r, i), kind: r.kind, run: r.run }));
    return {
      runs: runs.map(runRow),
      by_pattern: byPattern(rows),
      ...page(listed, offset),
    };
  },
);

export const searchErrors = tool(
  'search_errors',
  'Tìm một lỗi hoặc đoạn thông điệp (ví dụ "ORA-01654", "DATA_IDX", "deadlock") trong Error details/ETL Details của mọi lượt chạy trong một khoảng ngày (tối đa 31 ngày, mặc định 14 ngày gần nhất): ngày xuất hiện đầu/cuối, số lần mỗi ngày, các luồng bị.',
  { text: { type: 'string' }, start_date: P.date('Từ ngày'), end_date: P.date('Đến ngày'), source: P.source },
  ['text'],
  async (ctx, { text, start_date: from, end_date: to, source }) => {
    const q = fold(text);
    const perDay = [];
    for (const d of days(ctx, from, to, 14)) {
      const flows = (await ctx.data.loadDay(d)).filter((f) => matchSource(f, source) && (f.FLOW_STATUS !== 'Success' || f.ETL_ERROR_FLAG === 1));
      let count = 0;
      const hitFlows = new Set();
      let example = null;
      for (const f of flows) {
        const hits = (await detailsOf(ctx, f, 'both')).filter((r) => fold(r.ERROR_MESSAGE).includes(q));
        if (!hits.length) continue;
        count += hits.length;
        hitFlows.add(`${f.SRC} – ${flowName(f)}`);
        example ||= String(hits[0].ERROR_MESSAGE).slice(0, 300);
      }
      if (count) perDay.push({ date: d, rows: count, flows: [...hitFlows], example });
    }
    return {
      text,
      searched_days: days(ctx, from, to, 14).length,
      first_seen: perDay[0]?.date || null,
      last_seen: perDay.at(-1)?.date || null,
      days: perDay,
    };
  },
);

export const dataWarningPatterns = tool(
  'data_warning_patterns',
  `Các mẫu cảnh báo dữ liệu (nút ETL Details, ví dụ "NUMBER - … invalid number format", "Type PRODUCT_CLASS and code … invalid") của 1 tab trong khoảng ngày (mặc định 7 ngày): số dòng mỗi ngày, ví dụ, mẫu đó là mới / xuất hiện lại sau bao lâu vắng / quen thuộc (so với ${LOOKBACK_DAYS} ngày trước, cả tab, giống báo cáo), kèm kết luận của báo cáo (report_verdict).`,
  { source: P.source, start_date: P.date('Từ ngày'), end_date: P.date('Đến ngày') },
  ['source'],
  async (ctx, { source, start_date: from, end_date: to }) => {
    const range = days(ctx, from, to, 7);
    const scan = async (dates, onRow) => {
      for (const d of dates) {
        const flows = (await ctx.data.loadDay(d)).filter((f) => matchSource(f, source) && f.ETL_ERROR_FLAG === 1);
        for (const f of flows) for (const r of await ctx.data.getDetails('warning', f.JOBID, f.FLOWID)) onRow(d, f, r);
      }
    };
    const patterns = new Map();
    await scan(range, (d, f, r) => {
      const p = messagePattern(r.ERROR_MESSAGE);
      const g = patterns.get(p) || { pattern: p, example: String(r.ERROR_MESSAGE).slice(0, 200), total: 0, per_day: {}, flows: new Set() };
      g.total += 1;
      g.per_day[d] = (g.per_day[d] || 0) + 1;
      g.flows.add(flowName(f));
      patterns.set(p, g);
    });
    // mẫu -> ngày gần nhất xuất hiện trước khoảng (quét từ cũ đến mới nên giữ ngày mới nhất)
    const before = new Map();
    await scan(Array.from({ length: LOOKBACK_DAYS }, (_, i) => addDays(range[0], -LOOKBACK_DAYS + i)), (d, f, r) => before.set(messagePattern(r.ERROR_MESSAGE), d));
    const tab = String(source).toUpperCase();
    // kết luận của bộ luật (báo cáo) cho ngày cuối khoảng, để câu trả lời không nói ngược báo cáo
    const r = await ctx.data.check(range.at(-1));
    const verdict = r.findings.filter((f) => f.src === tab && f.type.startsWith('data-'))
      .map((f) => (f.level === 'warn' ? `🟡 ${f.flow}: ${f.what}${f.details[0] ? ` – ${f.details[0].message}` : ''}` : `ℹ️ ${f.flow}: ${f.count} dòng theo mẫu quen thuộc`));
    return {
      tab,
      from: range[0],
      to: range.at(-1),
      report_verdict: verdict.length ? verdict : ['không có cảnh báo dữ liệu trong khung 24h của báo cáo'],
      note: `report_verdict là kết luận của báo cáo (khung 24h đến ${r.summary.windowEnd} ngày ${range.at(-1)}); giải thích báo cáo phải khớp với nó. history so theo cả tab, ${LOOKBACK_DAYS} ngày, giống báo cáo.`,
      days_without_warnings: range.filter((d) => ![...patterns.values()].some((g) => g.per_day[d])),
      patterns: [...patterns.values()].sort((a, b) => b.total - a.total).map((g) => {
        const first = Object.keys(g.per_day).sort()[0];
        return { ...g, flows: [...g.flows], history: patternStatusText(patternStatus(before.get(g.pattern), first)) };
      }),
    };
  },
);
