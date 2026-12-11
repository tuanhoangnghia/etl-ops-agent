import { tool, P, day, vnTime } from './common.js';
import { shortTable } from '../../checks.js';
import { dateRange, vnStamp, dm } from '../dates.js';
import { parseVn, addDays } from '../../time.js';
import { SOURCES } from '../../config.js';

// Chạy bù (src/backfill.js): ngày hổng tính lại từ portal mỗi lần; người trong nhóm xác nhận tay qua confirm_backfill.

const STATUS = { done: 'đã chạy bù', not_needed: 'không cần chạy bù' };

function byFlow(items) {
  const out = new Map();
  for (const p of items) {
    const k = `${p.src}|${p.flow}`;
    if (!out.has(k)) out.set(k, { source: p.src, flow: p.flow, days: [] });
    out.get(k).days.push(...(p.days || [p.day]));
  }
  return [...out.values()];
}

const current = (ctx) => ctx.data.backfillCheck();
const RECENT_MS = 48 * 3600e3;
const hmDm = (s) => `${String(s).slice(11, 16)} ${dm(String(s).slice(0, 10))}`;

// Một câu cho mỗi nhóm (tab, ngày, trạng thái): "FIN – raw_fin, dwb_fin, ngày 14/11: ĐÃ chạy bù (lượt ngoài giờ lịch lúc 09:07 17/11)".
function summarize(items) {
  const groups = new Map();
  for (const it of items) {
    const k = `${it.source}|${it.date}|${it.status}`;
    if (!groups.has(k)) groups.set(k, { ...it, flows: [] });
    groups.get(k).flows.push(it.flow);
  }
  return [...groups.values()].map((g) => `${g.source} – ${g.flows.join(', ')}, ngày ${dm(g.date)}: ${g.status}`);
}

// Các lượt chạy của một luồng từ ngày hổng tới hôm nay (ngày lịch như portal), làm căn cứ khi trả lời "chạy bù chưa".
async function runsSince(ctx, src, flow, fromDay) {
  const out = [];
  for (const d of dateRange(fromDay, ctx.data.today(), ctx.data.today(), 31)) {
    for (const f of await ctx.data.loadDay(d)) {
      if (f.SRC !== src || shortTable(f.TARGET_DATA) !== flow) continue;
      out.push({ start: vnTime(f.FLOW_START_TIME), status: f.FLOW_STATUS, records: f.TARGET_RECORD_COUNT, job: f.JOB_DESCRIPTION });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start)).slice(-15);
}

// Lượt mới nhất của mỗi luồng (khớp src và/hoặc tên luồng) trong hôm qua + hôm nay theo ngày lịch như portal,
// kèm lượt kẹt/lỗi gần nhất trước nó (nếu có) để nói "lượt 11:59 kẹt, đã chạy lại OK lúc 13:56".
async function latestRuns(ctx, src, fl) {
  if (!src && !fl) return [];
  const runs = new Map();
  for (const d of [addDays(ctx.data.today(), -1), ctx.data.today()]) {
    for (const f of await ctx.data.loadDay(d)) {
      const flow = shortTable(f.TARGET_DATA);
      if ((src && f.SRC !== src) || (fl && !fl.some((x) => flow.toLowerCase().includes(x)))) continue;
      if (parseVn(f.FLOW_START_TIME) > ctx.data.now()) continue;
      const k = `${f.SRC}|${flow}`;
      if (!runs.has(k)) runs.set(k, []);
      runs.get(k).push(f);
    }
  }
  const out = [];
  for (const [k, fs] of runs) {
    fs.sort((a, b) => String(a.FLOW_START_TIME).localeCompare(String(b.FLOW_START_TIME)));
    const last = fs.at(-1);
    const bad = fs.slice(0, -1).reverse().find((f) => f.FLOW_STATUS !== 'Success');
    const [source, flow] = k.split('|');
    out.push({
      source, flow, start: hmDm(vnTime(last.FLOW_START_TIME)), status: last.FLOW_STATUS, records: last.TARGET_RECORD_COUNT,
      ...(bad && last.FLOW_STATUS === 'Success' ? { earlier_problem: `${hmDm(vnTime(bad.FLOW_START_TIME))} ${bad.FLOW_STATUS}` } : {}),
    });
  }
  return out;
}

// Một câu kết luận cho mỗi luồng theo lượt mới nhất (khi lượt đó không phải lỗi; lỗi đã có dòng VẪN ĐANG LỖI).
function latestLine(r) {
  const head = `${r.source} – ${r.flow}`;
  if (r.status === 'Success') {
    return `${head}: HIỆN ĐÃ OK, lượt mới nhất ${r.start} Success (${r.records ?? '?'} bản ghi)${r.earlier_problem ? `; lượt ${r.earlier_problem} trước đó đã được chạy lại, không cần chạy bù nữa` : ''}.`;
  }
  if (r.status === 'Processing') return `${head}: lượt ${r.start} đang chạy (Processing), chưa xong.`;
  return null;
}

export const listBackfill = tool(
  'list_backfill',
  'Trả lời việc CHẠY BÙ: đang chờ chạy bù những gì (luồng, ngày bị lỗi/không chạy trong 14 ngày qua, nay đã chạy lại), một mục cụ thể ĐÃ CHẠY BÙ CHƯA và căn cứ '
    + '(các lượt chạy của luồng đó từ ngày hổng tới nay; lượt ngoài giờ lịch = chạy bù), ai đã xác nhận tay. '
    + 'Dùng khi được hỏi "check lại", "FIN 14/11 chạy bù chưa", "còn gì chưa chạy bù", hoặc khi người ta trả lời tin NHẮC CHẠY BÙ. Lọc theo source/flow/date để hỏi một mục.',
  { source: P.source, flow: P.flow, date: P.date('Ngày dữ liệu cần chạy bù (ngày ghi trong tin nhắc)') },
  [],
  async (ctx, { source, flow, date }) => {
    const bf = await current(ctx);
    const acksMap = ctx.data.acks?.all() || {};
    // "raw_fin, dwb_fin" (chép từ tin nhắc) = nhiều luồng; "FIN - raw_fin" (chép từ tin cũ, không có source) = tab FIN, luồng raw_fin
    const tokens = flow ? String(flow).split(/[,;\s–—-]+/).filter(Boolean) : [];
    const tabInFlow = tokens.find((t) => SOURCES.includes(t.toUpperCase()));
    const src = source ? String(source).trim().toUpperCase() : tabInFlow ? tabInFlow.toUpperCase() : null;
    const flowTokens = tokens.filter((t) => t.toUpperCase() !== src).map((t) => t.toLowerCase());
    const fl = flowTokens.length ? flowTokens : null;
    const d = date ? day(ctx, date) : null;
    const match = (x) => (!src || x.src === src) && (!fl || fl.some((f) => x.flow.toLowerCase().includes(f))) && (!d || x.day === d);

    // Không nêu ngày: chỉ những gì còn chờ hoặc mới thay đổi trong 48 giờ, để Gemini không kể mục cũ người ta không hỏi
    // (19/11 hỏi "FIN có đang lỗi không" thì đừng kể chuyện chạy bù 14/11). Nêu đúng ngày thì trả lời ngày đó.
    const filtered = !!(src || fl || d);
    const recent = (ms) => !!d || ctx.data.now() - ms < RECENT_MS;
    const items = [];
    for (const p of bf.pending.filter(match)) items.push({ source: p.src, flow: p.flow, date: p.day, status: 'CHƯA chạy bù (sau ngày đó chưa thấy lượt chạy ngoài giờ lịch nào, chưa ai xác nhận)' });
    for (const p of (bf.fixed || []).filter(match)) {
      if (recent(parseVn(p.at))) items.push({ source: p.src, flow: p.flow, date: p.day, status: `ĐÃ chạy bù (lượt ngoài giờ lịch lúc ${hmDm(p.at)})` });
    }
    for (const [k, a] of Object.entries(acksMap)) {
      const [s, f, dd] = k.split('|');
      if (match({ src: s, flow: f, day: dd }) && recent(a.at)) items.push({ source: s, flow: f, date: dd, status: `${(STATUS[a.status] || a.status).toUpperCase()} (${a.by} xác nhận lúc ${vnStamp(a.at)}${a.note ? `: ${a.note}` : ''})` });
    }
    if (filtered) {
      for (const it of items) it.runs_since = await runsSince(ctx, it.source, it.flow, it.date);
    }
    const summary = summarize(items);
    // Luồng đang lỗi/kẹt không nằm trong "chờ chạy bù" (báo cáo đã có dòng riêng), nhưng KHÔNG được trả lời như đã xong.
    // Lấy từ lần kiểm tra tính đến BÂY GIỜ (bf dùng khung tới giờ báo cáo 13:30, sẽ sót lượt chạy lại sau đó).
    const ongoing = filtered ? (await ctx.data.check(ctx.data.today())).findings.filter((f) => f.level === 'error') : [];
    const stillFailing = filtered
      ? ongoing.filter((f) => (!src || f.src === src) && (!fl || !f.flow || fl.some((x) => f.flow.toLowerCase().includes(x))))
      : [];
    // Lượt mới nhất của từng luồng được hỏi (hôm qua–hôm nay): kết luận "hiện đã OK chưa" khi hỏi về hôm nay/hôm qua.
    const aboutNow = !d || d >= addDays(ctx.data.today(), -1);
    const latest = aboutNow ? await latestRuns(ctx, src, fl) : [];
    const failingKeys = new Set(stillFailing.map((f) => `${f.src}|${f.flow}`));
    const latestLines = latest.filter((r) => !failingKeys.has(`${r.source}|${r.flow}`)).map(latestLine).filter(Boolean);
    summary.unshift(...latestLines);
    for (const f of stillFailing) {
      summary.unshift(`${f.src}${f.flow ? ` – ${f.flow}` : ''}: VẪN ĐANG LỖI (${f.what || f.type}${f.ageMs ? `, đã ${Math.round(f.ageMs / 60000)} phút` : ''}) – chưa chạy xong, cần xử lý/chạy bù thủ công.`);
    }
    // "không còn chờ chạy bù" chỉ nói khi hỏi chung: cạnh "vẫn đang lỗi"/"đã OK" nó làm người đọc khó hiểu
    if (!bf.pending.length && !stillFailing.length && !latestLines.length) summary.push('Hiện không còn mục nào chờ chạy bù.');
    return {
      summary,
      items,
      ...(latest.length ? { latest_runs: latest } : {}),
      ...(stillFailing.length ? { still_failing: stillFailing.map((f) => ({ source: f.src, flow: f.flow, what: f.what || f.type, age_minutes: f.ageMs ? Math.round(f.ageMs / 60000) : undefined, since: f.since })) } : {}),
      ...(filtered && !items.length && !stillFailing.length && !latestLines.length ? { note: 'Không có ngày cần chạy bù khớp: ngày đó đã có lượt Success, hoặc ngoài 14 ngày, hoặc luồng không chạy đều.' } : {}),
      pending_all: byFlow(bf.pending),
      how: 'summary là kết luận: câu trả lời mở đầu bằng đúng kết luận ở dòng đầu summary (vd "FIN raw_fin hiện đã OK, lượt 13:56 Success 584 bản ghi"), không thêm "có thể", không nói "không còn chờ chạy bù" thay cho kết luận. '
        + 'Không suy ngược từ tin cũ trong hội thoại, kể cả câu trả lời cũ của em đang được trích (có thể đã lỗi thời). '
        + 'Lượt mới nhất Success = đã OK, lượt Processing/lỗi trước đó bỏ qua; still_failing = lượt mới nhất vẫn kẹt/lỗi. Chỉ kể mục ở ngày người ta hỏi. '
        + 'Portal không ghi lượt nào nạp dữ liệu ngày nào; "đã chạy bù" là suy ra từ lượt chạy ngoài giờ lịch hoặc mô tả job lạ sau ngày hổng, hoặc do người trong nhóm xác nhận (confirm_backfill).',
    };
  },
);

export const confirmBackfill = tool(
  'confirm_backfill',
  'Ghi nhận NGƯỜI ĐANG NÓI xác nhận một tab/luồng đã được chạy bù (status=done) hoặc không cần chạy bù (status=not_needed) cho các ngày đang chờ chạy bù. '
    + 'Gọi khi có người báo kiểu "FIN 14/11 đã chạy bù", "chạy bù FIN xong rồi", "CRM_HUB 3/11 không cần chạy bù". Không nói ngày thì áp cho mọi ngày đang chờ của tab/luồng đó. '
    + 'Sau khi ghi thì em không nhắc những ngày này trong tin NHẮC CHẠY BÙ buổi sáng nữa.',
  {
    source: P.source,
    flow: { ...P.flow, description: 'Tên luồng (một phần cũng được); bỏ trống = mọi luồng của tab' },
    dates: { type: 'array', items: { type: 'string' }, description: 'Các ngày dữ liệu đã chạy bù, dạng YYYY-MM-DD; bỏ trống = mọi ngày đang chờ của tab/luồng' },
    status: { type: 'string', enum: ['done', 'not_needed'] },
    note: { type: 'string', description: 'Ghi chú ngắn nếu người nói có nêu (vd lý do không cần chạy bù)' },
  },
  ['source', 'status'],
  async (ctx, { source, flow, dates, status, note }) => {
    if (!ctx.data.acks) return { error: 'Bot chưa bật sổ xác nhận chạy bù' };
    const src = String(source || '').trim().toUpperCase();
    const want = dates?.length ? new Set(dates.map((d) => day(ctx, d))) : null;
    const f = flow ? String(flow).toLowerCase() : null;
    const bf = await current(ctx);
    const matched = bf.pending.filter((p) => p.src === src && (!f || p.flow.toLowerCase().includes(f)) && (!want || want.has(p.day)));
    if (!matched.length) {
      return {
        recorded: 0,
        error: `Không có ngày nào của ${src}${flow ? ` – ${flow}` : ''}${want ? ` (${[...want].join(', ')})` : ''} đang chờ chạy bù.`,
        pending: byFlow(bf.pending),
      };
    }
    ctx.data.acks.add(matched, { status, by: ctx.speaker, note });
    return { recorded: matched.length, status: STATUS[status], by: ctx.speaker?.name, items: byFlow(matched) };
  },
);
