import { addDays, formatDmy, vnDateString } from '../time.js';

const WEEKDAYS = ['Chủ nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

export const weekday = (date) => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
export const dm = (date) => formatDmy(date).slice(0, 5);

// giờ VN của một mốc ms, dạng "dd/mm HH:MM"
export function vnStamp(ms) {
  const d = new Date(ms + 7 * 3600 * 1000).toISOString();
  return `${d.slice(8, 10)}/${d.slice(5, 7)} ${d.slice(11, 16)}`;
}

export const vnDateOf = (ms) => vnDateString(new Date(ms));

/**
 * Bảng lịch đưa vào lời nhắc để Gemini tự đổi "4 ngày trước", "thứ 2 tuần trước"... thành ngày cụ thể
 * (mô hình tính lịch hay sai, tra bảng thì không).
 */
export function calendarHint(today, days = 14) {
  const label = (d) => `${weekday(d)} ${formatDmy(d)} (${d})`;
  const lines = [`Hôm nay: ${label(today)}.`, `Hôm qua: ${label(addDays(today, -1))}.`, `Hôm kia: ${label(addDays(today, -2))}.`];
  for (let i = 3; i <= days; i++) lines.push(`${i} ngày trước: ${label(addDays(today, -i))}.`);
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // 0 = Thứ Hai
  const monday = addDays(today, -dow);
  lines.push(`Tuần này: ${formatDmy(monday)} → ${formatDmy(addDays(monday, 6))}.`);
  lines.push(`Tuần trước: ${formatDmy(addDays(monday, -7))} → ${formatDmy(addDays(monday, -1))}.`);
  return lines.join('\n');
}

/** Chuẩn hóa tham số ngày từ công cụ: YYYY-MM-DD, dd/mm, dd/mm/yyyy, "hôm nay", "hôm qua". */
export function normDate(input, today) {
  const s = String(input ?? '').trim().toLowerCase();
  if (!s || s === 'today' || s === 'hôm nay') return today;
  if (s === 'yesterday' || s === 'hôm qua') return addDays(today, -1);
  if (ISO_RE.test(s)) return checkReal(s, input);
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?$/);
  if (!m) throw new Error(`Ngày không hợp lệ: ${input}`);
  const pad = (n) => String(n).padStart(2, '0');
  let date = `${m[3] || today.slice(0, 4)}-${pad(m[2])}-${pad(m[1])}`;
  // "15/12" nói vào tháng 1 nghĩa là năm ngoái
  if (!m[3] && date > today) date = `${Number(today.slice(0, 4)) - 1}${date.slice(4)}`;
  return checkReal(date, input);
}

function checkReal(date, input) {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) throw new Error(`Ngày không hợp lệ: ${input}`);
  return date;
}

/** Danh sách ngày từ from đến to (bao gồm), không vượt quá max ngày và không quá hôm nay. */
export function dateRange(from, to, today, max = 31) {
  if (from > to) [from, to] = [to, from];
  if (to > today) to = today;
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    out.push(d);
    if (out.length > max) throw new Error(`Khoảng ngày quá dài (tối đa ${max} ngày), hãy chia nhỏ`);
  }
  return out;
}
