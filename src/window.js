import { addDays } from './time.js';
import { parseVn } from './time.js';

// Kiểm tra theo cửa sổ 24 giờ kết thúc ở giờ kiểm tra, thay vì theo ngày lịch:
// có luồng dời lịch qua lại mốc nửa đêm (00:00 <-> 23:59 hôm trước), và lượt 23:59 phải được
// kiểm tra ở lần chạy tối hôm sau chứ không bị bỏ qua.

export function todOf(nowMs) {
  const d = new Date(nowMs + 7 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function windowEnd(dateStr, tod) {
  return Date.parse(`${dateStr}T00:00:00+07:00`) + tod * 60000;
}

/** byDate: { 'YYYY-MM-DD': flows[] } theo ngày lịch. Trả về flows có giờ bắt đầu trong (end - 24h, end]. */
export function windowFlows(byDate, dateStr, tod) {
  const end = windowEnd(dateStr, tod);
  const start = end - 24 * 3600 * 1000;
  return [...(byDate[addDays(dateStr, -1)] || []), ...(byDate[dateStr] || [])].filter((f) => {
    const t = parseVn(f.FLOW_START_TIME);
    return t > start && t <= end;
  });
}

/** Các ngày lịch cần tải để dựng cửa sổ của ngày date và historyDays ngày trước đó. */
export function calendarDaysNeeded(date, historyDays) {
  return Array.from({ length: historyDays + 2 }, (_, i) => addDays(date, -i));
}

/** Dựng { today, history } cho analyze() từ dữ liệu theo ngày lịch. */
export function buildWindows(byDate, date, historyDays, tod) {
  const history = {};
  for (let i = 1; i <= historyDays; i++) {
    const d = addDays(date, -i);
    history[d] = windowFlows(byDate, d, tod);
  }
  return { today: windowFlows(byDate, date, tod), history };
}
