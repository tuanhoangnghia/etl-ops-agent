import { THRESHOLDS } from './config.js';
import { flowKey } from './baseline.js';
import { shortTable, problemKey, sameProblem } from './checks.js';
import { parseVn } from './time.js';
import { windowEnd } from './window.js';

// Chạy bù: một luồng chạy đều mà có ngày không có lượt Success nào (không chạy / kẹt / lỗi) thì dữ liệu ngày đó có thể
// chưa được nạp, kể cả khi hôm sau đã chạy lại bình thường. Portal không ghi "lượt này nạp dữ liệu ngày nào",
// nên lượt chạy bù chỉ nhận ra được qua dấu vết: chạy ngoài giờ lịch (vd FIN thường 01:59, chạy bù theo lô buổi chiều)
// hoặc mô tả job lạ ("Job đồng bộ lại dữ liệu employee 17/08"). Mọi thứ tính lại từ portal mỗi lần, trong cửa sổ
// lịch sử; chỉ phần người xác nhận tay (acks) là được lưu.

const DAY_MS = 864e5;
const tod = (f) => {
  const t = String(f.FLOW_START_TIME || '');
  return Number(t.slice(11, 13)) * 60 + Number(t.slice(14, 16));
};
const circDist = (a, b) => {
  const d = Math.abs(a - b) % 1440;
  return Math.min(d, 1440 - d);
};
const isSuccess = (f) => f.FLOW_STATUS === 'Success';
export const ackKey = (src, flow, day) => `${src}|${flow}|${day}`;

/** Lịch thường lệ của từng luồng trong lịch sử: các khung giờ chạy và các mô tả job hay gặp. */
function schedules(history) {
  const days = Object.keys(history);
  const per = new Map();
  for (const d of days) {
    for (const f of history[d]) {
      const k = flowKey(f);
      if (!per.has(k)) per.set(k, { slots: new Map(), desc: new Map(), runs: 0 });
      const s = per.get(k);
      const b = Math.round(tod(f) / 30) % 48;
      if (!s.slots.has(b)) s.slots.set(b, new Set());
      s.slots.get(b).add(d);
      s.desc.set(f.JOB_DESCRIPTION, (s.desc.get(f.JOB_DESCRIPTION) || 0) + 1);
      s.runs += 1;
    }
  }
  const out = new Map();
  for (const [k, s] of per) {
    out.set(k, {
      slots: [...s.slots].filter(([, ds]) => ds.size >= days.length * THRESHOLDS.scheduleSlotShare).map(([b]) => b * 30),
      descs: new Set([...s.desc].filter(([, n]) => n >= s.runs * THRESHOLDS.usualJobDescShare).map(([d]) => d)),
    });
  }
  return out;
}

/** Lượt chạy ngoài lịch (chạy tay / chạy bù). Luồng không có giờ chạy cố định thì chỉ xét mô tả job. */
export function offSchedule(f, sched) {
  if (!sched) return false;
  if (f.JOB_DESCRIPTION && sched.descs.size && !sched.descs.has(f.JOB_DESCRIPTION)) return true;
  return sched.slots.length > 0 && sched.slots.every((s) => circDist(s, tod(f)) > THRESHOLDS.offScheduleMinutes);
}

/**
 * Luồng nên chạy đều: có mặt >= backfillShare số ngày lịch sử. Các lượt trong ngày đều nạp dữ liệu ngày T-1 (lượt sau
 * chỉ là chạy lại), nên ngày có ít nhất 1 lượt Success là đủ, không cần chạy bù (yêu cầu nhóm vận hành 04/12/2026).
 */
function regularFlows(history) {
  const days = Object.keys(history);
  const seen = new Map();
  for (const d of days) for (const k of new Set(history[d].map(flowKey))) seen.set(k, (seen.get(k) || 0) + 1);
  return new Set([...seen].filter(([, n]) => n >= days.length * THRESHOLDS.backfillShare).map(([k]) => k));
}

/**
 * Ngày hổng chờ chạy bù và lượt chạy bù mới thấy trong 24h qua.
 *   history   { 'YYYY-MM-DD': flows[] } cửa sổ 24h của các ngày trước (như analyze)
 *   today     flows[] cửa sổ 24h của ngày kiểm tra
 *   findings  phát hiện hôm nay (đã qua markErrorSince): lỗi đang diễn ra không tính là chờ chạy bù,
 *             vì báo cáo đã có dòng "Chưa khắc phục từ ..."
 *   acks      { "SRC|luồng|YYYY-MM-DD": { status: 'done'|'not_needed', by, at } } người đã xác nhận tay
 * Trả về {
 *   pending: [{ src, flow, day, lastCall }]   lastCall = ngày cũ nhất còn trong cửa sổ, mai sẽ không nhắc nữa
 *   done:    [{ src, flow, days[], at }]      lượt chạy bù từ doneSince (mặc định: 24h qua) đã lấp các ngày hổng nào
 *   fixed:   [{ src, flow, day, at }]         mọi ngày hổng trong cửa sổ đã thấy lượt chạy bù (kể cả cũ), để trả lời "chạy bù chưa"
 * }
 */
export function findBackfill({ date, tod: checkTod, today, history, findings = [], acks = {}, doneSince = null }) {
  const days = Object.keys(history).sort();
  if (!days.length) return { pending: [], done: [], fixed: [] };
  const all = { ...history, [date]: today };
  const sched = schedules(history);
  const regular = regularFlows(history);
  const ongoing = findings.filter((f) => f.level === 'error').map((f) => ({ key: problemKey(f), from: f.since || date }));
  const todayStart = doneSince ?? windowEnd(date, checkTod) - DAY_MS;

  // lượt chạy ngoài lịch thành công, theo luồng, sắp theo thời gian
  const extra = new Map();
  for (const d of [...days, date]) {
    for (const f of all[d]) {
      if (!isSuccess(f) || !offSchedule(f, sched.get(flowKey(f)))) continue;
      const k = flowKey(f);
      if (!extra.has(k)) extra.set(k, []);
      extra.get(k).push(f);
    }
  }
  for (const runs of extra.values()) runs.sort((a, b) => parseVn(a.FLOW_START_TIME) - parseVn(b.FLOW_START_TIME));

  const pending = [];
  const fixed = [];
  const doneBy = new Map(); // lượt chạy bù trong 24h qua -> các ngày hổng nó lấp
  for (const d of days) {
    const start = windowEnd(d, checkTod) - DAY_MS;
    const successes = new Map();
    for (const f of all[d]) if (isSuccess(f)) successes.set(flowKey(f), (successes.get(flowKey(f)) || 0) + 1);
    for (const k of regular) {
      if (successes.get(k)) continue;
      const [src, , target] = k.split('|');
      const flow = shortTable(target);
      const pk = `${src}|${flow}`;
      if (ongoing.some((o) => d >= o.from && sameProblem(pk, new Set([o.key])))) continue;
      if (acks[ackKey(src, flow, d)]) continue;
      const fix = (extra.get(k) || []).find((f) => parseVn(f.FLOW_START_TIME) > start);
      if (fix) {
        fixed.push({ src, flow, day: d, at: fix.FLOW_START_TIME });
        if (parseVn(fix.FLOW_START_TIME) > todayStart) {
          const id = `${k}|${fix.JOBID}|${fix.FLOWID}`;
          if (!doneBy.has(id)) doneBy.set(id, { src, flow, days: [], at: fix.FLOW_START_TIME });
          doneBy.get(id).days.push(d);
        }
        continue;
      }
      pending.push({ src, flow, day: d, lastCall: d === days[0] });
    }
  }
  return { pending, done: [...doneBy.values()], fixed };
}
