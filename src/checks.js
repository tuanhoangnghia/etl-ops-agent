import { THRESHOLDS, SOURCES } from './config.js';
import { buildBaseline, flowKey, median, missingSlots } from './baseline.js';
import { parseVn, vnDateString, formatDmy, daysBetween } from './time.js';

const joinVi = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} và ${xs.at(-1)}` : xs[0] || '');
const MAX_SLOTS_LISTED = 4;

/** "chỉ chạy 1/2 lượt, thiếu lượt 00:00 (thường chạy 00:00 và 12:00)" / "không chạy lượt nào (thường chạy 01:59)". */
function missingText(stat, runs) {
  const actual = runs.length;
  const slots = stat.slots || [];
  const usual = slots.length && slots.length <= MAX_SLOTS_LISTED
    ? `thường chạy ${joinVi(slots.map((s) => s.label))}`
    : `thường ${stat.expectedRuns} lượt/ngày`;
  if (actual === 0) return `không chạy lượt nào (${usual})`;
  const missing = missingSlots(slots, runs.map((f) => String(f.FLOW_START_TIME || '').slice(11, 16)));
  const which = missing.length && missing.length <= MAX_SLOTS_LISTED ? `, thiếu lượt ${joinVi(missing)}` : '';
  return `chỉ chạy ${actual}/${stat.expectedRuns} lượt${which} (${usual})`;
}

export const shortTable = (t) => String(t || '').replace(/^[a-z]+_(dwh|int)\./i, '');

// Cảnh báo dữ liệu khác nhau chủ yếu ở giá trị khách nhập ("Ab12", "not sure"...),
// nên so sánh "mới/cũ" theo MẪU thông điệp chứ không theo nguyên văn.
export function messagePattern(msg) {
  return String(msg || '').trim()
    .replace(/^NUMBER - [\s\S]* invalid number format$/, 'NUMBER - … invalid number format')
    .replace(/^(Type \S+ and code )[\s\S]*( invalid)$/, '$1…$2')
    .replace(/\d+/g, '#');
}

function groupMessages(rows) {
  const counts = new Map();
  for (const r of rows) {
    const msg = String(r.ERROR_MESSAGE || '').trim();
    counts.set(msg, (counts.get(msg) || 0) + 1);
  }
  return [...counts].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count);
}

/**
 * Hàm kiểm tra chính. Toàn bộ quyết định "có lỗi hay không" nằm ở đây (luật cố định), không có AI.
 *
 * input:
 *   now      mốc thời gian (ms) dùng để tính tuổi luồng Processing
 *   today    flows[] trong cửa sổ 24h kết thúc lúc kiểm tra (mỗi dòng có thêm SRC)
 *   history  { 'YYYY-MM-DD': flows[] } cửa sổ 24h tương ứng của các ngày trước
 *   getDetails(kind, jobId, flowId) -> rows[]   kind: 'error' | 'warning'
 *
 * Mỗi phát hiện: { level: error|warn|info, type, src, flow?, what, details[], ageMs?, count? }
 */
export async function analyze({ now, today, history, getDetails, day = vnDateString(new Date(now)), baseline = buildBaseline(history) }) {
  const findings = [];
  const tabHistory = new Map();

  const byKey = new Map();
  for (const f of today) {
    const k = flowKey(f);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(f);
  }

  // Tab không có lượt chạy nào
  const sourcesToday = new Set(today.map((f) => f.SRC));
  const expectsRuns = (src) => [...baseline.keys].some(([k, st]) => k.startsWith(`${src}|`) && st.regular && st.expectedRuns > 0);
  const regularSources = SOURCES.filter((s) => baseline.sources.get(s)?.regular && expectsRuns(s));
  const emptyTabs = regularSources.filter((s) => !sourcesToday.has(s));
  if (regularSources.length && emptyTabs.length === regularSources.length) {
    findings.push({ level: 'error', type: 'all-empty', src: 'ALL', what: `không có lượt chạy nào trên cả ${regularSources.length} tab, hệ thống ETL có thể đã dừng`, details: [] });
  } else {
    for (const src of emptyTabs) findings.push({ level: 'error', type: 'empty-tab', src, what: 'không có lượt chạy nào', details: [] });
  }

  // Luồng thiếu lần chạy (kể cả luồng không chạy lần nào) trong các tab vẫn có dữ liệu.
  // Các lượt trong ngày đều nạp dữ liệu ngày T-1 (lượt sau chỉ là chạy lại), nên có 1 lượt Success là đủ (yêu cầu
  // nhóm vận hành 04/12/2026): chỉ báo thiếu lượt khi cả ngày không có lượt Success nào.
  for (const [k, stat] of baseline.keys) {
    const [src, , target] = k.split('|');
    if (!stat.regular || !sourcesToday.has(src)) continue;
    const runs = byKey.get(k) || [];
    const actual = runs.length;
    if (runs.some((f) => f.FLOW_STATUS === 'Success')) continue;
    if (stat.expectedRuns > 0 && actual < stat.expectedRuns) {
      findings.push({
        level: 'error', type: 'missing-run', src, flow: shortTable(target),
        what: missingText(stat, byKey.get(k) || []),
        details: [],
      });
    }
  }

  for (const [k, flows] of byKey) {
    const stat = baseline.keys.get(k);
    const [src] = k.split('|');
    const flow = shortTable(flows[0].TARGET_DATA);
    // Nhóm vận hành xét theo LƯỢT MỚI NHẤT: lượt kẹt/lỗi mà sau đó luồng đã chạy lại Success thì không còn là lỗi
    // (vd FIN raw_fin kẹt 11:59, chạy lại OK 13:56). Lượt Processing treo đó portal để nguyên mãi, nên bỏ qua.
    const lastOk = flows.filter((f) => f.FLOW_STATUS === 'Success').map((f) => parseVn(f.FLOW_START_TIME)).reduce((a, b) => Math.max(a, b), -Infinity);
    const hm = (f) => String(f.FLOW_START_TIME || '').slice(11, 16);

    for (const f of flows) {
      const status = f.FLOW_STATUS;

      if (status !== 'Success' && lastOk > parseVn(f.FLOW_START_TIME)) {
        const okRun = flows.find((x) => x.FLOW_STATUS === 'Success' && parseVn(x.FLOW_START_TIME) === lastOk);
        const was = status === 'Processing' ? 'treo Processing' : status === null ? 'trạng thái rỗng' : status;
        findings.push({ level: 'info', type: 'rerun-ok', src, flow, what: `lượt ${hm(f)} ${was}, lượt ${hm(okRun)} OK`, details: [] });
        continue;
      }

      if (status === 'Processing') {
        const ageMs = now - parseVn(f.FLOW_START_TIME);
        const limit = Math.max(
          THRESHOLDS.minProcessingMinutes * 60000,
          THRESHOLDS.processingDurationFactor * (stat?.medianDurationMs || 0),
        );
        // UI không hiện nút Error details cho Processing, nhưng lỗi ORA vẫn thường nằm ở đó
        const errs = await getDetails('error', f.JOBID, f.FLOWID);
        if (ageMs > limit || errs.length) {
          findings.push({ level: 'error', type: 'stuck', src, flow, what: 'treo ở Processing quá lâu', ageMs, details: groupMessages(errs) });
        } else {
          findings.push({ level: 'info', type: 'processing', src, flow, what: 'đang chạy', ageMs, details: [] });
        }
        continue;
      }

      if (status !== 'Success') {
        const errs = await getDetails('error', f.JOBID, f.FLOWID);
        findings.push({
          level: 'error', type: 'failed', src, flow,
          what: `chạy lỗi (${status === null ? 'trạng thái rỗng' : status})`, details: groupMessages(errs),
        });
        continue;
      }

      const s = f.SOURCE_RECORD_COUNT;
      const t = f.TARGET_RECORD_COUNT;
      if (Number.isFinite(s) && Number.isFinite(t) && s !== t && stat && stat.mismatchShare <= THRESHOLDS.mismatchAlwaysShare) {
        findings.push({ level: 'warn', type: 'mismatch', src, flow, what: `nguồn ${s} ≠ đích ${t}`, details: [] });
      }
      if (Number.isFinite(t) && stat?.maxTarget >= THRESHOLDS.volumeMinMax) {
        const range = `thường ${stat.minTarget}–${stat.maxTarget}`;
        if (t === 0 && stat.minTarget > 0) {
          findings.push({ level: 'warn', type: 'volume', src, flow, what: `đích 0 bản ghi (${range})`, details: [] });
        } else if (t > 0 && (t < stat.minTarget * THRESHOLDS.volumeLowRatio || t > stat.maxTarget * THRESHOLDS.volumeHighRatio)) {
          findings.push({ level: 'warn', type: 'volume', src, flow, what: `${t} bản ghi (${range})`, details: [] });
        }
      }
    }

    const flagged = flows.filter((f) => f.ETL_ERROR_FLAG === 1 && f.FLOW_STATUS === 'Success');
    if (flagged.length) {
      if (!tabHistory.has(src)) tabHistory.set(src, await warningHistory(baseline, src, getDetails));
      findings.push(...await checkDataWarnings({ src, flow, key: k, flagged, hist: tabHistory.get(src), day, getDetails }));
    }
  }

  return { findings: dedupe(findings), baseline };
}

const dayGap = daysBetween;

// Lỗi kéo dài nhiều ngày: một lỗi hôm nay được coi là "cùng sự cố" với ngày trước nếu ngày đó cùng luồng cũng lỗi
// (bất kể loại: kẹt hôm trước thì hôm sau thường thành "không chạy"), hoặc cả tab / cả hệ thống không chạy.
export const problemKey = (f) => (f.type === 'all-empty' ? 'ALL' : f.type === 'empty-tab' ? f.src : `${f.src}|${f.flow}`);

export function sameProblem(key, past) {
  if (past.has('ALL')) return true;
  if (key === 'ALL') return false;
  const src = key.split('|')[0];
  if (past.has(src)) return true;
  return key.includes('|') ? past.has(key) : [...past].some((k) => k.startsWith(`${src}|`));
}

/**
 * Gắn f.since (YYYY-MM-DD) cho mỗi lỗi hôm nay đã có từ những ngày trước, liên tục tới hôm nay:
 * chạy lại luật trên cửa sổ 24h của từng ngày trước (dữ liệu đã tải sẵn, không gọi thêm portal), lùi dần đến ngày
 * đầu tiên còn lỗi. f.sinceBefore = true nếu lỗi có suốt cả cửa sổ lịch sử. Lỗi đã hết thì tự không còn trong báo cáo.
 */
export async function markErrorSince({ findings, history, baseline, now }) {
  let open = findings.filter((f) => f.level === 'error').map((f) => ({ f, key: problemKey(f) }));
  const days = Object.keys(history).sort().reverse();
  for (const [i, day] of days.entries()) {
    if (!open.length) return;
    const { findings: past } = await analyze({
      now: now - (i + 1) * 864e5, today: history[day], history: {}, baseline, day, getDetails: async () => [],
    });
    const keys = new Set(past.filter((p) => p.level === 'error').map(problemKey));
    open = open.filter((o) => sameProblem(o.key, keys));
    for (const o of open) o.f.since = day;
  }
  for (const o of open) o.f.sinceBefore = true;
}

/**
 * Một mẫu cảnh báo dữ liệu so với lịch sử của CẢ TAB. Báo cáo và công cụ data_warning_patterns của bot dùng chung
 * định nghĩa này (trước đây báo cáo so theo từng luồng, bot so theo cả tab, nên một nói "mới" một nói "quen").
 *   lastSeen: ngày gần nhất trước `day` mẫu xuất hiện trong tab (trong historyDays ngày), hoặc null
 *   new       chưa có trong historyDays ngày
 *   returned  có, nhưng vắng hơn dataHistoryDays ngày gần nhất (vd MEMBER_TIER vắng 22/10–01/11 rồi quay lại)
 *   known     có trong dataHistoryDays ngày gần nhất
 */
export function patternStatus(lastSeen, day) {
  if (!lastSeen) return { status: 'new' };
  const gap = dayGap(lastSeen, day);
  return { status: gap > THRESHOLDS.dataHistoryDays ? 'returned' : 'known', lastSeen, absentDays: gap - 1 };
}

export function patternStatusText(s) {
  const dm = (d) => formatDmy(d).slice(0, 5);
  if (s.status === 'new') return `kiểu mới (chưa có trong ${THRESHOLDS.historyDays} ngày qua)`;
  if (s.status === 'returned') return `xuất hiện lại sau ${s.absentDays} ngày vắng (lần cuối ${dm(s.lastSeen)})`;
  return `quen thuộc (lần gần nhất ${dm(s.lastSeen)})`;
}

// Lịch sử cảnh báo dữ liệu của cả tab trong cửa sổ lịch sử: mẫu -> ngày gần nhất; số dòng theo ngày của từng luồng.
async function warningHistory(baseline, src, getDetails) {
  const byDay = new Map();
  for (const [k, st] of baseline.keys) {
    if (!k.startsWith(`${src}|`)) continue;
    for (const { day, flows } of st.flagged) byDay.set(day, [...(byDay.get(day) || []), ...flows]);
  }
  const lastSeen = new Map();
  const totals = new Map();
  for (const day of [...byDay.keys()].sort()) {
    for (const f of byDay.get(day)) {
      const rows = await getDetails('warning', f.JOBID, f.FLOWID);
      rows.forEach((r) => lastSeen.set(messagePattern(r.ERROR_MESSAGE), day));
      const t = totals.get(flowKey(f)) || new Map();
      t.set(day, (t.get(day) || 0) + rows.length);
      totals.set(flowKey(f), t);
    }
  }
  return { lastSeen, totals };
}

// Cảnh báo chất lượng dữ liệu (nút "ETL Details"): quen thuộc thì chỉ đếm (info);
// MẪU mới, mẫu xuất hiện lại sau thời gian dài vắng, hoặc số lượng tăng vọt thì nâng lên cảnh báo.
async function checkDataWarnings({ src, flow, key, flagged, hist, day, getDetails }) {
  const rows = (await Promise.all(flagged.map((f) => getDetails('warning', f.JOBID, f.FLOWID)))).flat();
  if (!rows.length) return [];

  const out = [];
  const fresh = [];
  const back = new Map(); // ngày thấy lần cuối -> các dòng
  for (const r of rows) {
    const s = patternStatus(hist.lastSeen.get(messagePattern(r.ERROR_MESSAGE)), day);
    if (s.status === 'new') fresh.push(r);
    else if (s.status === 'returned') back.set(s.lastSeen, [...(back.get(s.lastSeen) || []), r]);
  }
  if (fresh.length) {
    out.push({ level: 'warn', type: 'data-new', src, flow, what: `cảnh báo dữ liệu ${patternStatusText({ status: 'new' })}`, details: groupMessages(fresh) });
  }
  for (const [lastSeen, rs] of back) {
    out.push({ level: 'warn', type: 'data-returned', src, flow, what: `cảnh báo dữ liệu ${patternStatusText(patternStatus(lastSeen, day))}`, details: groupMessages(rs) });
  }
  const dayTotals = [...(hist.totals.get(key) || new Map())].sort(([a], [b]) => a.localeCompare(b)).slice(-THRESHOLDS.dataHistoryDays).map(([, n]) => n);
  const typical = median(dayTotals);
  if (dayTotals.length >= 3 && rows.length > Math.max(THRESHOLDS.dataSpikeMin, THRESHOLDS.dataSpikeFactor * typical)) {
    out.push({ level: 'warn', type: 'data-spike', src, flow, what: `cảnh báo dữ liệu tăng vọt (${rows.length}, thường ~${Math.round(typical)})`, details: [] });
  }
  const unusual = fresh.length + [...back.values()].reduce((n, rs) => n + rs.length, 0);
  out.push({ level: 'info', type: 'data-known', src, flow, what: 'cảnh báo dữ liệu', count: rows.length - unusual, details: [] });
  return out;
}

function dedupe(findings) {
  const seen = new Map();
  for (const f of findings) {
    const k = `${f.level}|${f.type}|${f.src}|${f.flow || ''}|${f.what}`;
    const prev = seen.get(k);
    if (!prev) {
      seen.set(k, { ...f, occurrences: 1 });
      continue;
    }
    prev.occurrences += 1;
    if ((f.ageMs || 0) > (prev.ageMs || 0)) prev.ageMs = f.ageMs;
    if (f.count) prev.count = (prev.count || 0) + f.count;
    const merged = new Map(prev.details.map((d) => [d.message, { ...d }]));
    for (const d of f.details || []) {
      const cur = merged.get(d.message);
      if (cur) cur.count += d.count;
      else merged.set(d.message, { ...d });
    }
    prev.details = [...merged.values()].sort((a, b) => b.count - a.count);
  }
  const order = { error: 0, warn: 1, info: 2 };
  return [...seen.values()].sort((a, b) => order[a.level] - order[b.level] || a.src.localeCompare(b.src));
}
