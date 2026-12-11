import { formatDmy, formatDuration, daysBetween, addDays } from './time.js';

const MAX_MESSAGE_LEN = 120;
const MAX_FLOWS_LISTED = 4;

function clip(s) {
  const one = String(s).split('\n')[0].replace(/\s+/g, ' ').trim();
  return one.length > MAX_MESSAGE_LEN ? `${one.slice(0, MAX_MESSAGE_LEN - 1)}…` : one;
}

function flowList(flows) {
  const uniq = [...new Set(flows.filter(Boolean))];
  const shown = uniq.slice(0, MAX_FLOWS_LISTED).join(', ');
  return uniq.length > MAX_FLOWS_LISTED ? `${shown} +${uniq.length - MAX_FLOWS_LISTED}` : shown;
}

// Gộp các phát hiện cùng tab, cùng loại, cùng nội dung lỗi thành một dòng.
function groupFindings(findings) {
  const groups = new Map();
  for (const f of findings) {
    const k = `${f.src}|${f.type}|${f.what}|${f.details[0]?.message || ''}`;
    const g = groups.get(k);
    if (g) {
      g.flows.push(f.flow);
      g.occurrences += f.occurrences || 1;
      g.ageMs = Math.max(g.ageMs || 0, f.ageMs || 0);
      g.errorRows += f.details.reduce((n, d) => n + d.count, 0);
      if (f.since && (!g.since || f.since < g.since)) g.since = f.since;
      g.sinceBefore = g.sinceBefore || f.sinceBefore;
    } else {
      groups.set(k, { ...f, flows: [f.flow], occurrences: f.occurrences || 1, errorRows: f.details.reduce((n, d) => n + d.count, 0) });
    }
  }
  return [...groups.values()];
}

const dm = (d) => formatDmy(d).slice(0, 5);

// Lỗi có từ những ngày trước mà chưa khắc phục (since do markErrorSince gắn): ngày nào cũng còn, liên tục tới nay.
// Viết "lỗi liên tục N ngày (20/11 → hôm nay)" chứ không "chưa khắc phục từ 20/11 (ngày thứ 6)": câu cũ bị hiểu là
// lỗi từ 20/11 nay đã chạy lại, chỉ còn chờ chạy bù.
// inline = true: dùng trong ngoặc sau tên tab, nên không lồng thêm ngoặc.
function sinceText(f, date, today, inline = false) {
  if (!f.since || !date) return '';
  const n = daysBetween(f.since, date) + 1;
  const end = date === today ? 'hôm nay' : dm(date);
  const runs = ['missing-run', 'empty-tab', 'all-empty'].includes(f.type) ? 'chưa ngày nào chạy đủ' : 'ngày nào cũng còn lỗi';
  const range = f.sinceBefore ? `từ ${dm(f.since)} hoặc sớm hơn → ${end}` : `${dm(f.since)} → ${end}`;
  const days = `lỗi liên tục ${f.sinceBefore ? 'ít nhất ' : ''}${n} ngày`;
  return inline ? `${days}, ${range}, ${runs}` : `${days} (${range}), ${runs}`;
}

function describe(g, date, today) {
  const extra = [];
  if (g.type === 'stuck') extra.push(`${g.occurrences > 1 ? `${g.occurrences} lượt, ` : ''}lâu nhất ${formatDuration(g.ageMs)}`);
  else if (g.occurrences > 1 && g.type === 'failed') extra.push(`${g.occurrences} lượt`);
  const head = `${g.src} – ${flowList(g.flows)}: ${g.what}${extra.length ? ` (${extra.join(', ')})` : ''}`;
  const lines = [head];
  const since = sinceText(g, date, today);
  if (since) lines.push(`   ⏰ ${since[0].toUpperCase()}${since.slice(1)}`);
  if (g.details[0]) {
    const more = g.details.length > 1 ? `, +${g.details.length - 1} lỗi khác` : '';
    const rows = g.errorRows > 1 ? ` (${g.errorRows} dòng${more})` : more ? ` (${more.slice(2)})` : '';
    lines.push(`   ${clip(g.details[0].message)}${rows}`);
  }
  return lines;
}

function errorLines(errors, date, today) {
  const out = [];
  const empty = errors.filter((f) => f.type === 'empty-tab');
  const rest = groupFindings(errors.filter((f) => f.type !== 'empty-tab'));
  const items = [];
  const paren = (f) => (sinceText(f, date, today, true) ? ` (${sinceText(f, date, today, true)})` : '');
  for (const f of errors.filter((x) => x.type === 'all-empty')) items.push([`Toàn hệ thống: ${f.what}${paren(f)}`]);
  if (empty.length) items.push([`Tab không có lượt chạy nào: ${empty.map((f) => `${f.src}${paren(f)}`).join(', ')}`]);
  for (const g of rest.filter((x) => x.type !== 'all-empty')) items.push(describe(g, date, today));
  items.forEach((lines, i) => out.push(`${i + 1}) ${lines[0]}`, ...lines.slice(1)));
  return { lines: out, count: items.length };
}

// "14/11, 15/11, 16/11, 20/11" -> "14/11–16/11, 20/11"
export function dayRanges(days) {
  const sorted = [...new Set(days)].sort();
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && daysBetween(sorted[j], sorted[j + 1]) === 1) j++;
    out.push(j > i + 1 ? `${dm(sorted[i])}–${dm(sorted[j])}` : j === i + 1 ? `${dm(sorted[i])}, ${dm(sorted[j])}` : dm(sorted[i]));
    i = j;
  }
  return out.join(', ');
}

// Gộp các luồng cùng tab có cùng danh sách ngày thành một dòng.
function groupByDays(items) {
  const byFlow = new Map();
  for (const p of items) {
    const k = `${p.src}|${p.flow}`;
    if (!byFlow.has(k)) byFlow.set(k, { src: p.src, flow: p.flow, days: [], lastCall: null, at: p.at });
    const f = byFlow.get(k);
    f.days.push(...(p.days || [p.day]));
    if (p.lastCall) f.lastCall = p.day;
    if (p.at && p.at < f.at) f.at = p.at;
  }
  const groups = new Map();
  for (const f of byFlow.values()) {
    const k = `${f.src}|${[...new Set(f.days)].sort().join(',')}`;
    if (!groups.has(k)) groups.set(k, { src: f.src, flows: [], days: f.days, lastCall: f.lastCall, at: f.at });
    const g = groups.get(k);
    g.flows.push(f.flow);
    if (f.at && f.at < g.at) g.at = f.at;
  }
  return [...groups.values()];
}

// thời gian portal là giờ VN gắn nhãn Z
const hmDm = (s) => `${String(s).slice(11, 16)} ${dm(String(s).slice(0, 10))}`;

const COLOR = { error: 'c_db342e', warn: 'c_f27806', ok: 'c_15a85f' };

// Thêm một dòng "@A @B" vào cuối lines, trả về vị trí tag cho Zalo.
function tagLine(lines, people) {
  const mentions = [];
  let line = '';
  const offset = lines.join('\n').length + 1;
  for (const p of people) {
    if (line) line += ' ';
    const tag = `@${p.name}`;
    mentions.push({ pos: offset + line.length, len: tag.length, uid: p.uid });
    line += tag;
  }
  lines.push(line);
  return mentions;
}

/**
 * Tin NHẮC CHẠY BÙ riêng (gửi buổi sáng ngày làm việc), cùng dạng { text, styles, mentions, important, status }
 * như renderReport; null nếu không có gì để nói.
 *   backfill: { pending, done } từ findBackfill(); date: ngày gửi tin.
 * Còn việc chờ chạy bù: dòng đầu đỏ, đánh dấu Quan trọng, tag người. Chỉ có lượt chạy bù mới thấy: một tin xanh ngắn.
 */
export function renderBackfill({ date, backfill, mentionPeople = [] }) {
  const pending = groupByDays(backfill.pending);
  const refilled = groupByDays(backfill.done.map((d) => ({ ...d, day: d.days[0] })));
  if (!pending.length && !refilled.length) return null;

  const status = pending.length ? 'error' : 'ok';
  const header = pending.length
    ? `🔴 NHẮC CHẠY BÙ ETL ${formatDmy(date)}: ${pending.length} MỤC CHƯA CHẠY BÙ`
    : `✅ CHẠY BÙ ETL ${formatDmy(date)}: ĐÃ THẤY CHẠY BÙ`;
  const lines = [header];
  let mentions = [];
  if (pending.length) {
    if (mentionPeople.length) mentions = tagLine(lines, mentionPeople);
    lines.push('Các ngày dưới đây có luồng lỗi/không chạy (đã báo trong báo cáo ngày đó), nay đã chạy lại nhưng chưa thấy chạy bù:');
    for (const g of pending) {
      const oldest = [...g.days].sort()[0];
      const age = daysBetween(oldest, date);
      lines.push(`• ${g.src} – ${flowList(g.flows)}: ${dayRanges(g.days)} (đã ${age} ngày${g.lastCall ? `, lần nhắc cuối cho ${dm(g.lastCall)}` : ''})`);
    }
    lines.push('', 'Đã chạy bù hoặc không cần: trả lời tin này, vd "FIN 14/11 đã chạy bù".');
  }
  if (refilled.length) {
    if (pending.length) lines.push('');
    for (const g of refilled) lines.push(`🔁✅ Đã thấy chạy bù: ${g.src} – ${flowList(g.flows)} cho ${dayRanges(g.days)} (lượt ${hmDm(g.at)})`);
  }
  const text = lines.join('\n');
  const styles = [
    { start: 0, len: header.length, st: 'b' },
    { start: 0, len: header.length, st: COLOR[status] },
  ];
  return { text, styles, mentions, important: status === 'error', status };
}

/**
 * Trả về nội dung tin Zalo kèm định dạng:
 *   { text, styles: [{start,len,st}], mentions: [{pos,len,uid}], important: bool }
 * mentionPeople: [{ uid, name }] — chỉ tag khi có lỗi và là ngày làm việc (workday).
 * summary: { totalRuns, sourcesWithData: string[], regularTabs, windowEnd: 'HH:MM' }
 * Việc chạy bù gửi thành tin riêng (renderBackfill), không nằm trong báo cáo ngày.
 */
export function renderReport({ date, findings, summary, ai, mentionPeople = [], workday = true, today = null }) {
  const errors = findings.filter((f) => f.level === 'error');
  const warns = groupFindings(findings.filter((f) => f.level === 'warn'));
  const known = findings.filter((f) => f.type === 'data-known');
  const running = findings.filter((f) => f.type === 'processing');
  const { lines: errLines, count: errCount } = errorLines(errors, date, today);

  let status;
  let header;
  if (errCount) {
    status = 'error';
    header = `🔴 MONITOR ETL ${formatDmy(date)}: ${errCount} LỖI CẦN XỬ LÝ`;
  } else if (warns.length) {
    status = 'warn';
    header = `🟡 MONITOR ETL ${formatDmy(date)}: ${warns.length} MỤC CẦN XEM`;
  } else {
    status = 'ok';
    header = `✅ MONITOR ETL ${formatDmy(date)}: KHÔNG CÓ LỖI`;
  }

  const lines = [header];
  lines.push(`Kiểm tra từ ${summary.windowEnd} ${dm(addDays(date, -1))} đến ${summary.windowEnd} ${dm(date)}: ${summary.totalRuns} lượt chạy, ${summary.sourcesWithData.length} tab có dữ liệu.`);

  let mentions = [];
  if (status === 'error' && mentionPeople.length && !workday) {
    lines.push('Cuối tuần nên chưa tag; sang ngày làm việc lỗi còn thì sẽ tag.');
  } else if (status === 'error' && mentionPeople.length) {
    mentions = tagLine(lines, mentionPeople);
  }

  if (errLines.length) lines.push('', ...errLines);
  if (warns.length) {
    lines.push('', '🟡 Cần xem:');
    for (const g of warns) {
      const [head, ...rest] = describe(g);
      lines.push(`• ${head}`, ...rest);
    }
  }

  const tail = [];
  if (status !== 'ok') {
    const flagged = new Set([...errors, ...findings.filter((f) => f.level === 'warn')].map((f) => f.src));
    const okSources = summary.sourcesWithData.filter((s) => !flagged.has(s));
    if (okSources.length) tail.push(`✅ Bình thường: ${okSources.join(', ')}`);
  }
  if (running.length) {
    tail.push(`⏳ Đang chạy: ${running.map((f) => `${f.src} – ${f.flow} (${formatDuration(f.ageMs)})`).join('; ')}`);
  }
  const rerun = findings.filter((f) => f.type === 'rerun-ok');
  if (rerun.length) tail.push(`🔁 Lỗi rồi, lượt sau đã OK: ${rerun.map((f) => `${f.src} – ${f.flow} (${f.what})`).join('; ')}`);
  if (known.length) {
    const bySrc = new Map();
    for (const f of known) bySrc.set(f.src, (bySrc.get(f.src) || 0) + (f.count || 0));
    const parts = [...bySrc].filter(([, n]) => n > 0).map(([s, n]) => `${s} ${n} dòng`);
    if (parts.length) tail.push(`ℹ️ Cảnh báo dữ liệu đã gặp nhiều lần, không cần xử lý: ${parts.join(', ')}`);
  }
  if (ai) tail.push(`🤖 Gợi ý: ${ai}`);
  if (tail.length) lines.push('', ...tail);

  const text = lines.join('\n');
  const styles = [
    { start: 0, len: header.length, st: 'b' },
    { start: 0, len: header.length, st: COLOR[status] },
  ];
  return { text, styles, mentions, important: status === 'error', status };
}
