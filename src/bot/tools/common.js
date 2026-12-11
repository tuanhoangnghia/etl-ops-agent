import { shortTable, messagePattern } from '../../checks.js';
import { formatDuration, parseVn } from '../../time.js';
import { normDate, dateRange } from '../dates.js';
import { fold } from '../archive.js';

export const PAGE = 50;
export const MAX_RESULT_CHARS = 20_000;

/** Khai báo một công cụ cho Gemini (JSON Schema) kèm hàm chạy. */
export function tool(name, description, properties, required, run) {
  return {
    declaration: {
      name,
      description,
      parametersJsonSchema: { type: 'object', properties, required, additionalProperties: false },
    },
    run,
  };
}

export const P = {
  date: (what = 'Ngày') => ({ type: 'string', description: `${what}, dạng YYYY-MM-DD` }),
  source: { type: 'string', description: 'Tên tab, ví dụ PLANNING, CRM_HUB, SALES' },
  flow: { type: 'string', description: 'Tên luồng hoặc bảng đích (một phần cũng được), ví dụ dwh_v_sales_order' },
  offset: { type: 'integer', description: 'Bỏ qua bao nhiêu dòng đầu (xem trang tiếp theo)' },
};

export const day = (ctx, s) => normDate(s, ctx.data.today());

/** Khoảng ngày; thiếu from thì lùi defaultDays ngày tính từ to. */
export function days(ctx, from, to, defaultDays = 7, max = 31) {
  const today = ctx.data.today();
  const end = to ? normDate(to, today) : today;
  const start = from ? normDate(from, today) : new Date(Date.parse(`${end}T00:00:00Z`) - (defaultDays - 1) * 864e5).toISOString().slice(0, 10);
  return dateRange(start, end, today, max);
}

// thời gian trên portal đã là giờ VN (nhãn Z bị gắn nhầm)
export const vnTime = (s) => (s ? String(s).replace('T', ' ').replace(/(\.\d+)?Z$/, '').slice(0, 16) : null);

export function durationOf(f) {
  const a = parseVn(f.FLOW_START_TIME);
  const b = parseVn(f.FLOW_END_TIME);
  return a && b && b >= a ? b - a : null;
}

/** Một dòng Monitor ETL như trên portal. */
export function runRow(f) {
  const ms = durationOf(f);
  return {
    tab: f.SRC,
    job_id: f.JOBID,
    flow_id: f.FLOWID,
    integration: f.INTEGRATION_NAME,
    job: f.JOB_DESCRIPTION,
    source: f.SOURCE_DATA,
    target: shortTable(f.TARGET_DATA),
    source_records: f.SOURCE_RECORD_COUNT,
    target_records: f.TARGET_RECORD_COUNT,
    status: f.FLOW_STATUS ?? '(rỗng)',
    start: vnTime(f.FLOW_START_TIME),
    end: vnTime(f.FLOW_END_TIME),
    duration: ms === null ? null : formatDuration(ms),
    data_warning: f.ETL_ERROR_FLAG === 1,
  };
}

export const flowName = (f) => shortTable(f.TARGET_DATA) || f.INTEGRATION_NAME;
export const runKey = (f) => `${f.SRC}|${f.INTEGRATION_NAME}|${f.TARGET_DATA}`;

export const matchSource = (f, src) => !src || f.SRC === String(src).trim().toUpperCase();

export function matchFlow(f, q) {
  if (!q) return true;
  const n = fold(q);
  return [f.INTEGRATION_NAME, f.TARGET_DATA, shortTable(f.TARGET_DATA), f.SOURCE_DATA, f.JOB_DESCRIPTION].some((v) => fold(v).includes(n));
}

/** Chi tiết Error/ETL Details: chỉ thông điệp và thời điểm, KHÔNG BAO GIỜ có ERROR_KEY. */
export const detailRow = (r, i) => ({ n: i + 1, message: String(r.ERROR_MESSAGE || '').trim(), created: vnTime(r.ERROR_CREATED_DATE) });

export function byPattern(rows) {
  const groups = new Map();
  for (const r of rows) {
    const msg = String(r.ERROR_MESSAGE || '').trim();
    const p = messagePattern(msg);
    const g = groups.get(p) || { pattern: p, example: msg.slice(0, 300), count: 0 };
    g.count += 1;
    groups.set(p, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

export function page(items, offset = 0, size = PAGE) {
  const start = Math.max(0, Number(offset) || 0);
  const slice = items.slice(start, start + size);
  return { total: items.length, offset: start, rows: slice, next_offset: start + size < items.length ? start + size : null };
}

export const countBy = (items, fn) => items.reduce((m, x) => {
  const k = fn(x);
  m[k] = (m[k] || 0) + 1;
  return m;
}, {});

/** Cắt kết quả quá dài để không làm tràn ngữ cảnh của Gemini. */
export function fit(result) {
  const s = JSON.stringify(result);
  if (s.length <= MAX_RESULT_CHARS) return result;
  return { truncated: true, note: 'Kết quả quá dài, đã cắt bớt. Hãy thu hẹp điều kiện hoặc dùng offset.', partial: s.slice(0, MAX_RESULT_CHARS) };
}
