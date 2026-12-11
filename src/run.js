import { analyze, markErrorSince } from './checks.js';
import { isWorkday, vnDateString } from './time.js';
import { findBackfill } from './backfill.js';
import { renderReport } from './report.js';
import { summarize } from './gemini.js';
import { SOURCES, THRESHOLDS } from './config.js';
import { todOf, calendarDaysNeeded, buildWindows } from './window.js';

const hhmm = (tod) => `${String(Math.floor(tod / 60)).padStart(2, '0')}:${String(tod % 60).padStart(2, '0')}`;

/**
 * Một lần kiểm tra hoàn chỉnh, dùng chung cho chạy thật (main.js) và back-test.
 * loadDay(date) -> flows[] của một ngày lịch; getDetails như trong analyze().
 */
/**
 * windowTod (phút trong ngày, tùy chọn): mốc kết thúc khung 24h thay cho giờ của `now`. Tin nhắc chạy bù 9:00
 * dùng giờ báo cáo (13:30) để tên ngày khớp báo cáo hằng ngày; khung của hôm nay khi đó mới chạy được một phần.
 * doneSince (ms, tùy chọn): lượt chạy bù từ mốc này trở đi được báo "đã thấy chạy bù".
 */
export async function runCheck({ date, now, loadDay, getDetails, useAi = true, mentionPeople = [], backfillAcks = {}, windowTod = null, doneSince = null }) {
  const tod = windowTod ?? todOf(now);
  const byDate = {};
  // từng ngày một để không dồn tải lên portal; trong một ngày các tab được tải song song
  for (const d of calendarDaysNeeded(date, THRESHOLDS.historyDays)) byDate[d] = await loadDay(d);
  const { today, history } = buildWindows(byDate, date, THRESHOLDS.historyDays, tod);

  const { findings, baseline } = await analyze({ now, today, history, getDetails, day: date });
  await markErrorSince({ findings, history, baseline, now });
  const backfill = findBackfill({ date, tod, today, history, findings, acks: backfillAcks, doneSince });

  let ai = null;
  if (useAi) {
    try {
      ai = await summarize(findings);
    } catch (err) {
      console.error('Gemini lỗi, bỏ qua phần Gợi ý:', err.message);
    }
  }

  const summary = {
    totalRuns: today.length,
    sourcesWithData: SOURCES.filter((s) => today.some((f) => f.SRC === s)),
    windowEnd: hhmm(tod),
  };
  // chỉ tag thứ Hai–thứ Sáu; lỗi cuối tuần chưa khắc phục sẽ được tag ở báo cáo ngày làm việc kế tiếp
  // "→ hôm nay" chỉ khi đúng là báo cáo của hôm nay theo đồng hồ thật (ngày cũ được kiểm tra với now giả = cuối ngày đó)
  const report = renderReport({ date, findings, summary, ai, mentionPeople, workday: isWorkday(date), today: vnDateString(new Date()) });
  return { report, findings, today, baseline, summary, backfill };
}

export function loadDayWith(client) {
  return async (date) => (await Promise.all(SOURCES.map((s) => client.getFlows(date, s)))).flat();
}

export function detailsWith(client) {
  const cache = new Map();
  return (kind, jobId, flowId) => {
    const key = `${kind}|${jobId}|${flowId}`;
    if (!cache.has(key)) cache.set(key, kind === 'error' ? client.getErrorDetails(jobId, flowId) : client.getWarningDetails(jobId, flowId));
    return cache.get(key);
  };
}
