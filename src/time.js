// Portal ghi FLOW_START_TIME dạng "2026-10-31T12:00:17.000Z" nhưng đó thực chất là
// giờ Việt Nam (UTC+7) bị gắn nhãn Z nhầm. Mọi so sánh phải đi qua parseVn().
export function parseVn(s) {
  if (!s) return null;
  return Date.parse(String(s).replace(/Z$/, '+07:00'));
}

export function vnDateString(date = new Date()) {
  const vn = new Date(date.getTime() + 7 * 3600 * 1000);
  return vn.toISOString().slice(0, 10);
}

export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function formatDmy(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}

export function formatDuration(ms) {
  const mins = Math.round(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}'` : `${m}'`;
}

/** Thứ Hai–thứ Sáu (ngày lễ chưa tính). */
export function isWorkday(dateStr) {
  const wd = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return wd >= 1 && wd <= 5;
}

/** Số ngày từ from đến to (YYYY-MM-DD). */
export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5);
}

// Mốc "bây giờ" khi chạy back-test cho một ngày cũ: 21:00 giờ VN của ngày đó.
export function endOfCheckDay(dateStr) {
  return Date.parse(`${dateStr}T21:00:00+07:00`);
}
