import { runCheck } from '../run.js';
import { addDays, endOfCheckDay, vnDateString } from '../time.js';

// 1 phút: người ta hay hỏi "check lại" ngay sau khi chạy lại job (13:57 hỏi, lượt chạy lại xong 13:57)
const LIVE_TTL_MS = 60 * 1000;
const DETAILS_TTL_MS = 10 * 60 * 1000;
const MAX_DETAILS = 20_000;

/**
 * Lớp đọc dữ liệu portal cho bot, có cache trong bộ nhớ:
 *   ngày đã qua (trước hôm qua) không đổi nữa nên giữ luôn; hôm nay/hôm qua làm mới sau 5 phút.
 * loadDay / getDetails giống của run.js (portal thật hoặc cache đĩa khi chạy thử).
 */
export function createData({ loadDay: rawLoadDay, getDetails: rawGetDetails, now = () => Date.now(), acks = null, reportTod = null }) {
  const days = new Map();
  const details = new Map();
  const checks = new Map();
  const today = () => vnDateString(new Date(now()));
  const settled = (date) => date < addDays(today(), -1);

  function cached(map, key, ttl, load) {
    const hit = map.get(key);
    if (hit && (ttl === Infinity || now() - hit.at < ttl)) return hit.promise;
    const promise = load();
    map.set(key, { at: now(), promise });
    promise.catch(() => map.delete(key));
    return promise;
  }

  const loadDay = (date) => {
    if (date > today()) return Promise.resolve([]);
    return cached(days, date, settled(date) ? Infinity : LIVE_TTL_MS, () => rawLoadDay(date));
  };

  const getDetails = (kind, jobId, flowId) => {
    if (details.size > MAX_DETAILS) details.clear();
    return cached(details, `${kind}|${jobId}|${flowId}`, DETAILS_TTL_MS, () => rawGetDetails(kind, jobId, flowId));
  };

  /** Một lần kiểm tra theo luật, như báo cáo hằng ngày (ngày cũ: tính đến 21:00 ngày đó). */
  // xác nhận chạy bù (acks) đổi thì kết quả ngày cũ cũng đổi, nên đưa version vào khóa cache
  const check = (date, { useAi = false, mentionPeople = [] } = {}) => {
    const run = () => runCheck({ date, now: date === today() ? now() : endOfCheckDay(date), loadDay, getDetails, useAi, mentionPeople, backfillAcks: acks?.all() || {} });
    return settled(date) && !mentionPeople.length ? cached(checks, `${date}|${useAi}|${acks?.version || 0}`, Infinity, run) : run();
  };

  /**
   * Việc chạy bù tính đến lúc này, đặt tên ngày theo khung 24h của báo cáo hằng ngày (reportTod, vd 13:30) để
   * "FIN 14/11" trong tin nhắc chạy bù đúng là ngày 14/11 của báo cáo. doneSince: mốc báo "đã thấy chạy bù".
   */
  const backfillCheck = async ({ doneSince = null } = {}) => {
    const r = await runCheck({ date: today(), now: now(), loadDay, getDetails, useAi: false, backfillAcks: acks?.all() || {}, windowTod: reportTod, doneSince });
    return r.backfill;
  };

  /** Tìm một lượt chạy theo JOBID/FLOWID trong ngày đã cho, hoặc trong các ngày đã tải. */
  async function findRun(jobId, flowId, date) {
    const match = (f) => String(f.JOBID) === String(jobId) && String(f.FLOWID) === String(flowId);
    if (date) return (await loadDay(date)).find(match) || null;
    for (const { promise } of days.values()) {
      const hit = (await promise.catch(() => [])).find(match);
      if (hit) return hit;
    }
    return null;
  }

  return { loadDay, getDetails, check, backfillCheck, findRun, today, now, acks };
}
