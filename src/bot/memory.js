import { vnStamp } from './dates.js';

const HOURS = 48;
const MAX_CHARS = 200_000;
const REPORT_PREVIEW_LINES = 3;

const clip = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** Một dòng hội thoại như người đọc thấy; báo cáo dài chỉ giữ vài dòng đầu. */
export function formatLine(m) {
  const who = m.self ? 'Trợ lý (em)' : m.name || m.uid;
  const body = m.kind === 'report'
    ? `[báo cáo đã gửi] ${String(m.text).split('\n').slice(0, REPORT_PREVIEW_LINES).join(' | ')}`
    : m.text;
  const quote = m.quote ? `(trả lời ${m.quote.name || 'tin'} lúc ${vnStamp(m.quote.ts)}: "${clip(m.quote.text, 160)}") ` : '';
  return `[${vnStamp(m.ts)}] ${who}: ${quote}${body}`;
}

/**
 * Trí nhớ nguyên văn: mọi tin trong 48 giờ gần nhất; nếu nhóm nói quá nhiều thì bỏ tin cũ nhất
 * cho tới khi vừa giới hạn ký tự, để lời nhắc không phình mãi.
 */
export function recentWindow(messages, nowMs, { hours = HOURS, maxChars = MAX_CHARS } = {}) {
  const since = nowMs - hours * 3600 * 1000;
  const kept = messages.filter((m) => m.ts >= since && m.ts <= nowMs).sort((a, b) => a.ts - b.ts);
  const lines = kept.map(formatLine);
  let total = lines.reduce((n, l) => n + l.length + 1, 0);
  let start = 0;
  while (total > maxChars && start < lines.length) total -= lines[start++].length + 1;
  return { messages: kept.slice(start), lines: lines.slice(start), dropped: start };
}
