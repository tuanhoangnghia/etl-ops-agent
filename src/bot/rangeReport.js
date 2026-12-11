import { formatDmy } from '../time.js';
import { dm } from './dates.js';

const ICON = { error: '🔴', warn: '🟡', ok: '✅' };
const MAX_TOP_LEN = 110;

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Dòng chính đầu tiên và số mục của một báo cáo ngày (đọc từ chính tin đã render). */
export function reportItems(report) {
  const lines = report.text.split('\n');
  const items = report.status === 'error'
    ? lines.filter((l) => /^\d+\) /.test(l)).map((l) => l.replace(/^\d+\) /, ''))
    : report.status === 'warn' ? lines.filter((l) => l.startsWith('• ')).map((l) => l.slice(2)) : [];
  return items;
}

export function dayLine(date, report) {
  const items = reportItems(report);
  if (report.status === 'ok') return `${dm(date)} ${ICON.ok}`;
  const label = report.status === 'error' ? `${items.length} lỗi` : `${items.length} mục cần xem`;
  const more = items.length > 1 ? ` (+${items.length - 1})` : '';
  return `${dm(date)} ${ICON[report.status]} ${label} – ${clip(items[0] || '', MAX_TOP_LEN)}${more}`;
}

/**
 * Bảng tóm tắt nhiều ngày, mỗi ngày một dòng. days: [{ date, report }] theo thứ tự ngày.
 * Trả về cùng dạng với renderReport() để gửi Zalo có định dạng.
 */
export function renderRange({ from, to, days, ai }) {
  const n = { error: 0, warn: 0, ok: 0 };
  for (const d of days) n[d.report.status] += 1;
  const status = n.error ? 'error' : n.warn ? 'warn' : 'ok';
  const header = `📋 MONITOR ETL ${formatDmy(from)} → ${formatDmy(to)}: 🔴 ${n.error} ngày lỗi · 🟡 ${n.warn} ngày cần xem · ✅ ${n.ok} ngày ổn`;
  const lines = [header, ...days.map((d) => dayLine(d.date, d.report))];
  if (ai) lines.push('', `🤖 Gợi ý: ${ai}`);
  const color = { error: 'c_db342e', warn: 'c_f27806', ok: 'c_15a85f' }[status];
  return {
    text: lines.join('\n'),
    styles: [{ start: 0, len: header.length, st: 'b' }, { start: 0, len: header.length, st: color }],
    mentions: [],
    important: false,
    status,
    counts: n,
  };
}
