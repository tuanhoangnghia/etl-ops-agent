import { THRESHOLDS } from './config.js';
import { parseVn } from './time.js';

export const flowKey = (f) => `${f.SRC}|${f.INTEGRATION_NAME}|${f.TARGET_DATA}`;

export function median(nums) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

const isSuccess = (f) => f.FLOW_STATUS === 'Success';

/**
 * present: mảng true/false theo ngày (cũ -> mới). "Chạy đều" = có mặt >= regularShare số ngày, HOẶC đã chạy đều
 * cho đến lần chạy cuối rồi ngừng (tính trên các ngày tới lần có mặt cuối, cần ít nhất minRegularDaysBeforeStop ngày).
 * Không có vế sau thì luồng hỏng càng lâu càng thôi bị báo: DATAHUB ngừng 21/11–24/11 thì đến 24/11 chỉ còn 11/14 ngày
 * (< 80%), báo cáo bỏ qua cả 5 bảng không chạy và cả việc 25/11 chỉ chạy 1/2 đợt.
 * Trả về { regular, upTo }: upTo = số ngày dùng để tính số lượt thường lệ (bỏ các ngày ngừng ở cuối).
 */
export function regularity(present) {
  const n = present.length;
  const count = present.filter(Boolean).length;
  const upTo = present.lastIndexOf(true) + 1;
  if (n > 0 && count / n >= THRESHOLDS.regularShare) return { regular: count > 0, upTo };
  const before = upTo ? count / upTo : 0;
  return { regular: upTo >= THRESHOLDS.minRegularDaysBeforeStop && before >= THRESHOLDS.regularShare, upTo };
}

const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const SLOT_GAP_MIN = 45;

/**
 * Các giờ chạy thường lệ của một luồng, để báo "thiếu lượt 00:00 (thường chạy 00:00 và 12:00)".
 * dayTimes: mỗi ngày có chạy một mảng 'HH:MM'. Gom các giờ cách nhau <= 45 phút thành một khung; khung có mặt
 * ở >= nửa số ngày là giờ thường lệ. label = giờ hay gặp nhất trong khung; expected = trung vị số lượt/ngày của khung.
 */
export function usualSlots(dayTimes) {
  if (!dayTimes.length) return [];
  const all = dayTimes.flatMap((ts, d) => ts.map((t) => ({ t, m: toMin(t), d }))).sort((a, b) => a.m - b.m);
  const clusters = [];
  for (const x of all) {
    const last = clusters.at(-1);
    if (last && x.m - last.at(-1).m <= SLOT_GAP_MIN) last.push(x);
    else clusters.push([x]);
  }
  const slots = [];
  for (const c of clusters) {
    const perDay = dayTimes.map((_, d) => c.filter((x) => x.d === d).length);
    if (perDay.filter((k) => k > 0).length < dayTimes.length / 2) continue;
    const freq = new Map();
    for (const x of c) freq.set(x.t, (freq.get(x.t) || 0) + 1);
    const label = [...freq].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    slots.push({ label, min: toMin(label), expected: median(perDay) });
  }
  return slots;
}

/**
 * Lượt thường lệ bị thiếu hôm nay: gán mỗi lượt hôm nay vào khung gần nhất (lệch <= 90 phút, tính vòng qua nửa đêm),
 * khung nào ít lượt hơn thường lệ là thiếu. Trả về label các khung thiếu.
 */
export function missingSlots(slots, times) {
  const count = slots.map(() => 0);
  for (const t of times) {
    const m = toMin(t);
    let best = -1;
    let bestDist = 91;
    slots.forEach((s, i) => {
      const d = Math.min(Math.abs(s.min - m), 1440 - Math.abs(s.min - m));
      if (d < bestDist) [best, bestDist] = [i, d];
    });
    if (best >= 0) count[best] += 1;
  }
  return slots.filter((s, i) => count[i] < s.expected).map((s) => s.label);
}

/**
 * history: { 'YYYY-MM-DD': flows[] } — cửa sổ 24h của các ngày trước ngày kiểm tra.
 * Trả về thống kê "bình thường" theo từng luồng (key) và theo từng tab (source).
 */
export function buildBaseline(history) {
  const days = Object.keys(history).sort();
  const n = days.length;
  const byKey = new Map();
  const bySource = new Map();

  days.forEach((day, i) => {
    const perKey = new Map();
    for (const f of history[day]) {
      const k = flowKey(f);
      if (!perKey.has(k)) perKey.set(k, []);
      perKey.get(k).push(f);
    }
    for (const src of new Set(history[day].map((f) => f.SRC))) {
      if (!bySource.has(src)) bySource.set(src, Array(n).fill(false));
      bySource.get(src)[i] = true;
    }

    for (const [k, flows] of perKey) {
      let s = byKey.get(k);
      if (!s) {
        s = { daysPresent: 0, perDay: Array(n).fill(0), dayTimes: Array(n).fill(null), targets: [], durations: [], mismatch: 0, compared: 0, flagged: [] };
        byKey.set(k, s);
      }
      s.daysPresent += 1;
      s.perDay[i] = flows.length;
      s.dayTimes[i] = flows.map((f) => String(f.FLOW_START_TIME || '').slice(11, 16)).filter((t) => /^\d\d:\d\d$/.test(t));
      for (const f of flows) {
        if (!isSuccess(f)) continue;
        if (Number.isFinite(f.TARGET_RECORD_COUNT)) s.targets.push(f.TARGET_RECORD_COUNT);
        const start = parseVn(f.FLOW_START_TIME);
        const end = parseVn(f.FLOW_END_TIME);
        if (start && end && end >= start) s.durations.push(end - start);
        if (Number.isFinite(f.SOURCE_RECORD_COUNT) && Number.isFinite(f.TARGET_RECORD_COUNT)) {
          s.compared += 1;
          if (f.SOURCE_RECORD_COUNT !== f.TARGET_RECORD_COUNT) s.mismatch += 1;
        }
      }
      const flagged = flows.filter((f) => f.ETL_ERROR_FLAG === 1);
      if (flagged.length) s.flagged.push({ day, flows: flagged });
    }
  });

  const stats = new Map();
  for (const [k, s] of byKey) {
    // ngày vắng mặt tính là 0 lượt, để trung vị phản ánh đúng "thường lệ"; các ngày ngừng ở cuối thì bỏ,
    // để luồng đang hỏng vẫn được so với số lượt lúc còn chạy
    const { regular, upTo } = regularity(s.perDay.map((c) => c > 0));
    stats.set(k, {
      key: k,
      regular,
      expectedRuns: median(s.perDay.slice(0, upTo)) ?? 0,
      slots: usualSlots(s.dayTimes.slice(0, upTo).filter(Boolean)),
      minTarget: s.targets.length ? Math.min(...s.targets) : null,
      maxTarget: s.targets.length ? Math.max(...s.targets) : null,
      medianDurationMs: median(s.durations),
      mismatchShare: s.compared ? s.mismatch / s.compared : 0,
      flagged: s.flagged,
    });
  }
  const sources = new Map();
  for (const [src, present] of bySource) sources.set(src, { regular: regularity(present).regular });

  return { historyDays: n, keys: stats, sources };
}
