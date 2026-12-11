import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, messagePattern, patternStatus, patternStatusText } from '../src/checks.js';
import { renderReport, renderBackfill, dayRanges } from '../src/report.js';
import { buildWindows, todOf } from '../src/window.js';
import { toPlain } from '../src/gemini.js';
import { addDays } from '../src/time.js';
import { SOURCES } from '../src/config.js';
import { runCheck } from '../src/run.js';

const DATE = '2026-10-31';
const NOW = Date.parse(`${DATE}T21:00:00+07:00`);
let seq = 1000;

// FLOW_START_TIME của portal là giờ VN gắn nhãn Z.
function flow(date, hhmm, over = {}) {
  const id = seq++;
  return {
    SRC: 'PLANNING', JOBID: id, FLOWID: id, INTEGRATION_NAME: 'PLANNING', TARGET_DATA: 'prod_dwh.dwb_plan_schedule',
    SOURCE_RECORD_COUNT: 1000, TARGET_RECORD_COUNT: 1000, FLOW_STATUS: 'Success',
    FLOW_START_TIME: `${date}T${hhmm}:00.000Z`, FLOW_END_TIME: `${date}T${hhmm}:30.000Z`, ETL_ERROR_FLAG: 0,
    ...over,
  };
}

const Q = { SRC: 'SURVEY', INTEGRATION_NAME: 'SURVEY', TARGET_DATA: 'prod_dwh.dwb_feedback' };
const OTHERS = SOURCES.filter((s) => !['PLANNING', 'SURVEY', 'PROC', 'REVENUE', 'MARKETING'].includes(s));

// Một ngày lịch: PLANNING 00:00 & 12:00; SURVEY 00:00, 12:00, 23:59; PROC luôn 0 bản ghi; các tab khác 1 lượt.
function calendarDay(date) {
  const proc = { SRC: 'PROC', INTEGRATION_NAME: 'PROC', TARGET_DATA: 'prod_dwh.dwb_actual_costs', SOURCE_RECORD_COUNT: 0, TARGET_RECORD_COUNT: 0 };
  return [
    flow(date, '00:00'), flow(date, '12:00'),
    flow(date, '00:00', Q), flow(date, '12:00', Q), flow(date, '23:59', Q),
    flow(date, '06:00', proc), flow(date, '13:00', proc),
    ...OTHERS.map((s) => flow(date, '12:00', { SRC: s, INTEGRATION_NAME: s, TARGET_DATA: `prod_dwh.t_${s.toLowerCase()}` })),
  ];
}

function calendar(days = 16, makeDay = calendarDay) {
  return Object.fromEntries(Array.from({ length: days }, (_, i) => {
    const d = addDays(DATE, -i);
    return [d, makeDay(d)];
  }));
}

const noDetails = async () => [];

async function run(byDate = calendar(), getDetails = noDetails) {
  const { today, history } = buildWindows(byDate, DATE, 14, todOf(NOW));
  return { ...(await analyze({ now: NOW, today, history, getDetails })), today };
}

const ofLevel = (r, level) => r.findings.filter((f) => f.level === level);
const pick = (byDate, date, pred) => byDate[date].find(pred);

test('cửa sổ 24h: lượt 23:59 hôm qua thuộc báo cáo hôm nay, lượt 23:59 hôm nay chưa tính', async () => {
  const r = await run();
  const q = r.today.filter((f) => f.SRC === 'SURVEY').map((f) => f.FLOW_START_TIME.slice(0, 16));
  assert.deepEqual(q.sort(), [`${addDays(DATE, -1)}T23:59`, `${DATE}T00:00`, `${DATE}T12:00`]);
});

test('ngày bình thường: không lỗi, không cảnh báo', async () => {
  const r = await run();
  assert.deepEqual(r.findings.filter((f) => f.level !== 'info'), []);
});

test('đổi lịch 00:00 -> 23:59 hôm trước không bị báo thiếu lượt (lỗi cũ của SURVEY)', async () => {
  const shifted = (d) => calendarDay(d).map((f) => (f.SRC === 'SURVEY' && f.FLOW_START_TIME.includes('T00:00')
    ? { ...f, FLOW_START_TIME: `${addDays(d, -1)}T23:58:00.000Z`, FLOW_END_TIME: `${addDays(d, -1)}T23:58:30.000Z` } : f));
  const byDate = calendar();
  for (const d of [DATE, addDays(DATE, -1), addDays(DATE, -2)]) byDate[d] = shifted(d);
  const r = await run(byDate);
  assert.equal(r.findings.filter((f) => f.type === 'missing-run').length, 0);
});

test('kẹt Processing kèm ORA ẩn -> LỖI, gom thông điệp; lượt 23:59 hôm qua kẹt cũng bị bắt', async () => {
  const byDate = calendar();
  const stuck = pick(byDate, addDays(DATE, -1), (f) => f.SRC === 'SURVEY' && f.FLOW_START_TIME.includes('T23:59'));
  Object.assign(stuck, { FLOW_STATUS: 'Processing', FLOW_END_TIME: null });
  // sau lượt kẹt không có lượt Success nào (lượt mới nhất vẫn kẹt)
  byDate[DATE] = byDate[DATE].filter((f) => f.SRC !== 'SURVEY');
  const ora = 'ORA-01654: unable to extend index PROD_DWH.X by 128 in tablespace DATA_IDX';
  const r = await run(byDate, async (kind, jobId) => (kind === 'error' && jobId === stuck.JOBID ? [{ ERROR_MESSAGE: ora }, { ERROR_MESSAGE: ora }] : []));
  const f = r.findings.find((x) => x.type === 'stuck');
  assert.equal(f.level, 'error');
  assert.equal(f.src, 'SURVEY');
  assert.equal(Math.round(f.ageMs / 60000), 21 * 60 + 1);
  assert.deepEqual(f.details, [{ message: ora, count: 2 }]);
});

test('Processing mới bắt đầu, chưa lỗi -> không báo lỗi, chỉ ghi "đang chạy"', async () => {
  const byDate = calendar();
  byDate[DATE].push(flow(DATE, '20:40', { FLOW_STATUS: 'Processing', FLOW_END_TIME: null, SRC: 'FIN', INTEGRATION_NAME: 'FIN', TARGET_DATA: 'prod_dwh.t_fin' }));
  const r = await run(byDate);
  assert.equal(ofLevel(r, 'error').length, 0);
  assert.ok(r.findings.some((f) => f.type === 'processing'));
});

test('trạng thái Warrning -> LỖI kèm chi tiết từ Error details', async () => {
  const byDate = calendar();
  const bad = pick(byDate, DATE, (f) => f.SRC === 'PLANNING' && f.FLOW_START_TIME.includes('T12:00'));
  bad.FLOW_STATUS = 'Warrning';
  const r = await run(byDate, async (kind, jobId) => (kind === 'error' && jobId === bad.JOBID ? [{ ERROR_MESSAGE: 'ORA-01722: invalid number' }] : []));
  const f = r.findings.find((x) => x.type === 'failed');
  assert.equal(f.what, 'chạy lỗi (Warrning)');
  assert.equal(f.details[0].message, 'ORA-01722: invalid number');
});

test('xét lượt mới nhất: kẹt/lỗi mà sau đó đã chạy lại Success -> không phải lỗi, báo "🔁 Lỗi rồi, lượt sau đã OK"', async () => {
  // như FIN 19/11: raw_fin 11:59 treo Processing mãi trên portal, 13:56 chạy lại OK
  const byDate = calendar();
  const fin = { SRC: 'FIN', INTEGRATION_NAME: 'FIN', TARGET_DATA: 'prod_dwh.t_fin' };
  byDate[DATE] = byDate[DATE].filter((f) => f.SRC !== 'FIN');
  byDate[DATE].push(flow(DATE, '11:59', { ...fin, FLOW_STATUS: 'Processing', FLOW_END_TIME: null }), flow(DATE, '13:56', fin));
  const stuckPlanning = pick(byDate, DATE, (f) => f.SRC === 'PLANNING' && f.FLOW_START_TIME.includes('T00:00'));
  stuckPlanning.FLOW_STATUS = 'Warrning'; // lượt 12:00 sau đó Success
  const r = await run(byDate, async () => [{ ERROR_MESSAGE: 'ORA-00060: deadlock' }]);
  assert.equal(ofLevel(r, 'error').filter((f) => ['FIN', 'PLANNING'].includes(f.src)).length, 0);
  const rerun = r.findings.filter((f) => f.type === 'rerun-ok').map((f) => `${f.src}|${f.what}`).sort();
  assert.deepEqual(rerun, ['FIN|lượt 11:59 treo Processing, lượt 13:56 OK', 'PLANNING|lượt 00:00 Warrning, lượt 12:00 OK']);
  const report = renderReport({ date: DATE, findings: r.findings, summary: { totalRuns: 1, sourcesWithData: ['FIN'], windowEnd: '21:00' }, ai: null });
  assert.match(report.text, /🔁 Lỗi rồi, lượt sau đã OK: .*FIN – t_fin \(lượt 11:59 treo Processing, lượt 13:56 OK\)/);
});

test('thiếu lượt mà trong ngày vẫn có lượt Success -> không lỗi (các lượt đều nạp dữ liệu T-1); không lượt nào Success -> LỖI', async () => {
  const byDate = calendar();
  byDate[DATE] = byDate[DATE].filter((f) => !(f.SRC === 'SURVEY' && f.FLOW_START_TIME.includes('T00:00')));
  const r = await run(byDate);
  assert.deepEqual(ofLevel(r, 'error'), []);

  for (const f of r.today.filter((x) => x.SRC === 'SURVEY')) f.FLOW_STATUS = 'Fail';
  const bad = await run(byDate);
  assert.ok(ofLevel(bad, 'error').some((f) => f.type === 'missing-run' && f.src === 'SURVEY' && f.what === 'chỉ chạy 2/3 lượt, thiếu lượt 00:00 (thường chạy 00:00, 12:00 và 23:59)'), JSON.stringify(bad.findings));
});

test('một tab không chạy -> LỖI empty-tab; cả hệ thống không chạy -> một dòng all-empty', async () => {
  const byDate = calendar();
  byDate[DATE] = byDate[DATE].filter((f) => f.SRC !== 'PLANNING');
  const r = await run(byDate);
  assert.deepEqual(ofLevel(r, 'error').map((f) => f.type), ['empty-tab']);

  const all = calendar();
  all[DATE] = [];
  all[addDays(DATE, -1)] = all[addDays(DATE, -1)].filter((f) => f.FLOW_START_TIME < `${addDays(DATE, -1)}T21:00`);
  const r2 = await run(all);
  assert.deepEqual(ofLevel(r2, 'error').map((f) => f.type), ['all-empty']);
});

test('mẫu thông điệp: giá trị khách nhập khác nhau vẫn cùng một mẫu', () => {
  assert.equal(messagePattern('NUMBER - Ab12 invalid number format'), messagePattern('NUMBER - not sure invalid number format'));
  assert.equal(messagePattern('Type MEMBER_TIER and code OPAQUE invalid'), messagePattern('Type MEMBER_TIER and code A invalid'));
  assert.notEqual(messagePattern('Type MEMBER_TIER and code A invalid'), messagePattern('Type PRODUCT_CLASS and code A invalid'));
});

test('cảnh báo dữ liệu: mẫu quen -> chỉ đếm (info); mẫu mới -> CẢNH BÁO; tăng vọt -> CẢNH BÁO', async () => {
  const byDate = calendar();
  const flagged = [];
  for (let i = 0; i <= 7; i++) {
    const f = pick(byDate, addDays(DATE, -i), (x) => x.SRC === 'SURVEY' && x.FLOW_START_TIME.includes('T12:00'));
    f.ETL_ERROR_FLAG = 1;
    flagged.push(f.JOBID);
  }
  const rows = (msgs) => msgs.map((m) => ({ ERROR_MESSAGE: m }));
  const known = async (kind) => (kind === 'warning' ? rows(['NUMBER - abc invalid number format', 'Type MEMBER_TIER and code X invalid']) : []);
  const r = await run(byDate, known);
  assert.deepEqual(r.findings.filter((f) => f.level !== 'info'), []);
  assert.equal(r.findings.find((f) => f.type === 'data-known').count, 2);

  const todayId = flagged[0];
  const withNew = async (kind, jobId) => (kind !== 'warning' ? [] : jobId === todayId
    ? rows(['NUMBER - Ab12 invalid number format', 'Type NATIONALITY_CODE and code XX invalid']) : await known(kind));
  const r2 = await run(byDate, withNew);
  const fresh = r2.findings.find((f) => f.type === 'data-new');
  assert.equal(fresh.level, 'warn');
  assert.deepEqual(fresh.details.map((d) => d.message), ['Type NATIONALITY_CODE and code XX invalid']);

  const spike = async (kind, jobId) => (kind !== 'warning' ? [] : jobId === todayId
    ? rows(Array(80).fill('NUMBER - x invalid number format')) : await known(kind));
  const r3 = await run(byDate, spike);
  assert.ok(r3.findings.some((f) => f.type === 'data-spike' && f.level === 'warn'));
});

test('cảnh báo dữ liệu: mẫu vắng lâu rồi quay lại -> CẢNH BÁO "xuất hiện lại sau N ngày vắng", so theo cả tab', async () => {
  const byDate = calendar();
  const ids = {};
  for (const i of [0, 1, 2, 3, 10, 11, 12]) {
    const f = pick(byDate, addDays(DATE, -i), (x) => x.SRC === 'SURVEY' && x.FLOW_START_TIME.includes('T12:00'));
    f.ETL_ERROR_FLAG = 1;
    ids[f.JOBID] = i;
  }
  const rows = (msgs) => msgs.map((m) => ({ ERROR_MESSAGE: m }));
  const details = async (kind, jobId) => {
    if (kind !== 'warning') return [];
    const i = ids[jobId];
    if (i === 0) return rows(['Type MEMBER_TIER and code M invalid', 'NUMBER - a invalid number format']);
    return i >= 10 ? rows(['Type MEMBER_TIER and code A invalid']) : rows(['NUMBER - b invalid number format']);
  };
  const r = await run(byDate, details);
  const warns = ofLevel(r, 'warn');
  assert.deepEqual(warns.map((f) => [f.type, f.what]), [['data-returned', 'cảnh báo dữ liệu xuất hiện lại sau 9 ngày vắng (lần cuối 21/10)']]);
  assert.deepEqual(warns[0].details.map((d) => d.message), ['Type MEMBER_TIER and code M invalid']);
  assert.equal(r.findings.find((f) => f.type === 'data-known').count, 1);
});

test('patternStatus: mới / xuất hiện lại / quen thuộc', () => {
  assert.deepEqual(patternStatus(null, '2026-11-02'), { status: 'new' });
  assert.equal(patternStatusText(patternStatus('2026-10-21', '2026-11-02')), 'xuất hiện lại sau 11 ngày vắng (lần cuối 21/10)');
  assert.equal(patternStatusText(patternStatus('2026-10-26', '2026-11-02')), 'quen thuộc (lần gần nhất 26/10)');
  assert.equal(patternStatusText({ status: 'new' }), 'kiểu mới (chưa có trong 14 ngày qua)');
});

test('source ≠ target ở luồng thường bằng nhau -> CẢNH BÁO; luồng luôn lệch thì bỏ qua', async () => {
  const byDate = calendar();
  pick(byDate, DATE, (f) => f.SRC === 'PLANNING').TARGET_RECORD_COUNT = 999;
  const r = await run(byDate);
  assert.deepEqual(ofLevel(r, 'warn').map((f) => f.what), ['nguồn 1000 ≠ đích 999']);

  const always = calendar();
  for (const day of Object.values(always)) for (const f of day) if (f.SRC === 'PLANNING') f.TARGET_RECORD_COUNT = 999;
  const r2 = await run(always);
  assert.equal(r2.findings.filter((f) => f.type === 'mismatch').length, 0);
});

test('khối lượng: đích 0 hoặc ngoài khoảng lịch sử -> CẢNH BÁO; luồng 2 chế độ nhỏ/lớn -> không', async () => {
  const byDate = calendar();
  const [a, b] = byDate[DATE].filter((f) => f.SRC === 'PLANNING');
  Object.assign(a, { SOURCE_RECORD_COUNT: 0, TARGET_RECORD_COUNT: 0 });
  Object.assign(b, { SOURCE_RECORD_COUNT: 100, TARGET_RECORD_COUNT: 100 });
  const r = await run(byDate);
  assert.deepEqual(r.findings.filter((f) => f.type === 'volume').map((f) => f.what).sort(),
    ['100 bản ghi (thường 1000–1000)', 'đích 0 bản ghi (thường 1000–1000)']);

  const bimodal = calendar(16, (d) => calendarDay(d).map((f) => {
    if (f.SRC !== 'PLANNING') return f;
    const n = f.FLOW_START_TIME.includes('T00:00') ? 2400 : 3_000_000;
    return { ...f, SOURCE_RECORD_COUNT: n, TARGET_RECORD_COUNT: n };
  }));
  const r2 = await run(bimodal);
  assert.equal(r2.findings.filter((f) => f.type === 'volume').length, 0);
});

const SUMMARY = { totalRuns: 102, sourcesWithData: ['PLANNING', 'FIN'], windowEnd: '21:00' };

test('tin ngày ổn: dòng đầu ✅, màu xanh, không tag, không đánh dấu quan trọng', () => {
  const r = renderReport({ date: DATE, findings: [{ level: 'info', type: 'data-known', src: 'CRM_HUB', count: 32, details: [] }], summary: SUMMARY, mentionPeople: [{ uid: '1', name: 'An' }] });
  assert.equal(r.status, 'ok');
  assert.equal(r.text.split('\n')[0], '✅ MONITOR ETL 31/10/2026: KHÔNG CÓ LỖI');
  assert.match(r.text, /Cảnh báo dữ liệu đã gặp nhiều lần, không cần xử lý: CRM_HUB 32 dòng/);
  assert.deepEqual(r.mentions, []);
  assert.equal(r.important, false);
  assert.ok(r.styles.some((s) => s.st === 'c_15a85f'));
});

test('tin ngày có lỗi: 🔴, tag đúng vị trí, gộp nhiều luồng cùng lỗi, gợi ý AI ở cuối', async () => {
  const byDate = calendar();
  for (const f of byDate[DATE].filter((x) => x.SRC === 'PLANNING')) f.FLOW_STATUS = 'Warrning';
  pick(byDate, DATE, (f) => f.SRC === 'FIN').TARGET_RECORD_COUNT = 1;
  const r = await run(byDate, async (kind) => (kind === 'error' ? [{ ERROR_MESSAGE: 'ORA-01654 boom' }] : []));
  const people = [{ uid: 'u1', name: 'Anh Quang' }, { uid: 'u2', name: 'Chị Lan' }];
  const rep = renderReport({ date: DATE, findings: r.findings, summary: SUMMARY, ai: 'Tablespace đầy, cần DBA mở rộng.', mentionPeople: people });

  assert.equal(rep.status, 'error');
  assert.ok(rep.important);
  assert.match(rep.text.split('\n')[0], /^🔴 MONITOR ETL 31\/10\/2026: 1 LỖI CẦN XỬ LÝ$/);
  assert.match(rep.text, /1\) PLANNING – dwb_plan_schedule: chạy lỗi \(Warrning\) \(2 lượt\)\n {3}ORA-01654 boom \(2 dòng\)/);
  for (const m of rep.mentions) assert.equal(rep.text.slice(m.pos, m.pos + m.len), `@${people.find((p) => p.uid === m.uid).name}`);
  assert.ok(rep.text.indexOf('🔴') < rep.text.indexOf('🟡 Cần xem') && rep.text.indexOf('🟡 Cần xem') < rep.text.indexOf('🤖 Gợi ý'));
  assert.ok(!rep.text.includes('ERROR_KEY'));
});

const FIN = (f) => f.SRC === 'FIN';
const dropFm = (byDate, date) => { byDate[date] = byDate[date].filter((f) => !FIN(f)); };
const loadFrom = (byDate) => async (d) => byDate[d] || [];
const PEOPLE = [{ uid: 'u1', name: 'Nguyễn An' }];

// DATE (31/10/2026) là thứ Bảy, DATE-1 là thứ Sáu.
const FRI = addDays(DATE, -1);
const FRI_NOW = Date.parse(`${FRI}T21:00:00+07:00`);

test('lỗi kéo dài: ghi ngày bắt đầu và ngày thứ mấy; lỗi mới hôm nay thì không ghi', async () => {
  const byDate = calendar(18);
  // FIN có lượt chạy ở tab riêng nên "cả tab không chạy"; SALES chỉ lỗi hôm nay
  for (const d of [FRI, addDays(FRI, -1), addDays(FRI, -2)]) dropFm(byDate, d);
  pick(byDate, FRI, (f) => f.SRC === 'SALES').FLOW_STATUS = 'Warrning';
  const { report, findings } = await runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false, mentionPeople: PEOPLE });

  assert.equal(findings.find((f) => f.src === 'FIN').since, addDays(FRI, -2));
  assert.equal(findings.find((f) => f.src === 'SALES').since, undefined);
  assert.match(report.text, /Tab không có lượt chạy nào: FIN \(lỗi liên tục 3 ngày, 28\/10 → 30\/10, chưa ngày nào chạy đủ\)/);
  assert.match(report.text, /SALES – t_sales: chạy lỗi \(Warrning\)\n(?! {3}⏰)/);
  assert.equal(report.mentions.length, 1, 'thứ Sáu: có tag');
});

test('lỗi kéo dài: hôm trước kẹt Processing, hôm nay không chạy = cùng một sự cố', async () => {
  const byDate = calendar(18);
  const fin = (d) => pick(byDate, d, FIN);
  fin(addDays(FRI, -1)).FLOW_STATUS = 'Processing';
  fin(addDays(FRI, -1)).FLOW_END_TIME = null;
  byDate[FRI] = byDate[FRI].map((f) => (FIN(f) ? { ...f, TARGET_DATA: 'prod_dwh.t_other' } : f));
  const { report } = await runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false });
  assert.match(report.text, /FIN – t_fin: không chạy lượt nào \(thường chạy 12:00\)\n {3}⏰ Lỗi liên tục 2 ngày \(29\/10 → 30\/10\), chưa ngày nào chạy đủ/);
});

test('lỗi đã khắc phục hôm sau thì báo cáo ngày không nhắc nữa (việc chạy bù để tin riêng)', async () => {
  const byDate = calendar(18);
  dropFm(byDate, addDays(FRI, -1));
  const { report, backfill } = await runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false, mentionPeople: PEOPLE });
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.mentions, []);
  assert.ok(!/chạy bù/i.test(report.text));
  assert.deepEqual(backfill.pending.map((p) => p.day), ['2026-10-29']);
});

test('cuối tuần: vẫn báo lỗi nhưng không tag', async () => {
  const byDate = calendar(18);
  dropFm(byDate, DATE);
  const { report } = await runCheck({ date: DATE, now: NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false, mentionPeople: PEOPLE });
  assert.equal(report.status, 'error');
  assert.ok(report.important);
  assert.deepEqual(report.mentions, []);
  assert.ok(!report.text.includes('@Nguyễn An'));
  assert.match(report.text, /Cuối tuần nên chưa tag/);
});

const checkFri = (byDate, extra = {}) => runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false, mentionPeople: PEOPLE, ...extra });

test('tin nhắc chạy bù: ngày hổng đã chạy lại vẫn được nhắc, dòng đầu đỏ, quan trọng, có tag', async () => {
  const byDate = calendar(18);
  dropFm(byDate, addDays(FRI, -2));
  pick(byDate, addDays(FRI, -3), FIN).FLOW_STATUS = 'Processing';
  const { report, backfill } = await checkFri(byDate);
  assert.deepEqual(backfill.pending.map((p) => [p.src, p.flow, p.day]), [['FIN', 't_fin', '2026-10-27'], ['FIN', 't_fin', '2026-10-28']]);
  assert.equal(report.status, 'ok', 'báo cáo ngày không chứa việc chạy bù');

  const msg = renderBackfill({ date: FRI, backfill, mentionPeople: PEOPLE });
  const lines = msg.text.split('\n');
  assert.equal(lines[0], '🔴 NHẮC CHẠY BÙ ETL 30/10/2026: 1 MỤC CHƯA CHẠY BÙ');
  assert.equal(lines[1], '@Nguyễn An');
  assert.match(msg.text, /\n• FIN – t_fin: 27\/10, 28\/10 \(đã 3 ngày\)\n/);
  assert.match(msg.text, /trả lời tin này, vd "FIN 14\/11 đã chạy bù"/);
  assert.ok(msg.important);
  assert.ok(msg.styles.some((s) => s.st === 'c_db342e'));
  for (const m of msg.mentions) assert.equal(msg.text.slice(m.pos, m.pos + m.len), '@Nguyễn An');
});

test('tin nhắc chạy bù: lượt chạy ngoài giờ lịch sau ngày hổng = đã chạy bù, báo một lần bằng tin xanh', async () => {
  const byDate = calendar(18);
  dropFm(byDate, addDays(FRI, -2));
  const fin = pick(byDate, FRI, FIN);
  byDate[FRI].push({ ...fin, JOBID: 1, FLOWID: 1, FLOW_START_TIME: `${FRI}T15:00:00.000Z`, FLOW_END_TIME: `${FRI}T15:01:00.000Z` });
  const { backfill } = await checkFri(byDate);
  assert.deepEqual(backfill.pending, []);
  const msg = renderBackfill({ date: FRI, backfill, mentionPeople: PEOPLE });
  assert.equal(msg.text, '✅ CHẠY BÙ ETL 30/10/2026: ĐÃ THẤY CHẠY BÙ\n🔁✅ Đã thấy chạy bù: FIN – t_fin cho 28/10 (lượt 15:00 30/10)');
  assert.deepEqual(msg.mentions, []);
  assert.equal(msg.important, false);
  // lần sau lượt đó đã cũ: không có gì để gửi
  const next = await runCheck({ date: DATE, now: NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false });
  assert.equal(renderBackfill({ date: DATE, backfill: next.backfill }), null);
});

test('chạy bù: lượt có mô tả job lạ (chạy tay) dù đúng giờ cũng là chạy bù', async () => {
  const byDate = calendar(18);
  for (const d of Object.keys(byDate)) for (const f of byDate[d]) f.JOB_DESCRIPTION = 'Job đồng bộ dữ liệu chạy hàng ngày';
  dropFm(byDate, addDays(FRI, -2));
  const fin = pick(byDate, addDays(FRI, -1), FIN);
  byDate[addDays(FRI, -1)].push({ ...fin, JOBID: 2, FLOWID: 2, JOB_DESCRIPTION: 'Job đồng bộ lại dữ liệu FIN 28/10' });
  const { backfill } = await checkFri(byDate);
  assert.deepEqual(backfill.pending, []);
});

test('chạy bù: luồng chuyển từ 1 lên 2 lượt/ngày thì các ngày trước khi đổi lịch không bị coi là hổng', async () => {
  // như BOOKING employees: 1 lượt/ngày đến 16/11, từ 17/11 thêm lượt 11:59; trung vị cả cửa sổ thành 2
  const byDate = calendar(18);
  for (let i = 0; i < 9; i++) {
    const d = addDays(FRI, -i);
    byDate[d].push({ ...pick(byDate, d, FIN), JOBID: 100 + i, FLOWID: 100 + i, FLOW_START_TIME: `${d}T02:00:00.000Z`, FLOW_END_TIME: `${d}T02:01:00.000Z` });
  }
  const { backfill } = await checkFri(byDate);
  assert.deepEqual(backfill.pending, []);
  // ngày chỉ chạy 1/2 lượt mà lượt đó Success thì đủ (các lượt đều nạp dữ liệu T-1), không cần chạy bù
  byDate[addDays(FRI, -3)] = byDate[addDays(FRI, -3)].filter((f) => !(FIN(f) && f.FLOW_START_TIME.includes('T02:00')));
  assert.deepEqual((await checkFri(byDate)).backfill.pending, []);
  // lượt còn lại cũng lỗi: không có lượt Success nào -> ngày hổng
  pick(byDate, addDays(FRI, -3), FIN).FLOW_STATUS = 'Fail';
  const again = await checkFri(byDate);
  assert.deepEqual(again.backfill.pending.map((p) => [p.src, p.day]), [['FIN', addDays(FRI, -3)]]);
});

test('chạy bù: lỗi còn đang diễn ra chưa nhắc chạy bù; ngày đã xác nhận tay thì bỏ', async () => {
  const byDate = calendar(18);
  for (const d of [FRI, addDays(FRI, -1)]) dropFm(byDate, d);
  dropFm(byDate, addDays(FRI, -4));
  const { report, backfill } = await checkFri(byDate);
  assert.deepEqual(backfill.pending.map((p) => p.day), ['2026-10-26']);
  assert.match(report.text, /FIN \(lỗi liên tục 2 ngày, 29\/10 → 30\/10/);
  const acked = await checkFri(byDate, { backfillAcks: { 'FIN|t_fin|2026-10-26': { status: 'done' } } });
  assert.deepEqual(acked.backfill.pending, []);
});

test('tin nhắc 9:00 đặt tên ngày theo khung giờ báo cáo (13:30), khớp báo cáo hằng ngày', async () => {
  const byDate = calendar(18);
  // SALES chạy 12:00; lượt 12:00 ngày 28/10 lỗi -> báo cáo 13:30 ngày 28/10 báo lỗi
  pick(byDate, addDays(FRI, -2), (f) => f.SRC === 'SALES').FLOW_STATUS = 'Warrning';
  // 9:00 sáng thứ Sáu: các lượt 12:00 hôm nay chưa chạy
  const at9 = Date.parse(`${FRI}T09:00:00+07:00`);
  byDate[FRI] = byDate[FRI].filter((f) => f.FLOW_START_TIME <= `${FRI}T09:00`);
  const r = await runCheck({ date: FRI, now: at9, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false, windowTod: 13 * 60 + 30 });
  assert.deepEqual(r.backfill.pending.filter((p) => p.src === 'SALES').map((p) => p.day), ['2026-10-28']);
});

test('luồng ngừng nhiều ngày vẫn là "chạy đều": hôm nay chạy 1/2 lượt mà lỗi, hay không chạy, vẫn bị báo', async () => {
  // như DATAHUB: ngừng 21/11–24/11 (4/14 ngày, còn 71% < 80%), 25/11 chỉ chạy đợt 12:00 -> trước đây báo "KHÔNG CÓ LỖI"
  const byDate = calendar(18);
  const NL = (f) => f.SRC === 'PLANNING';
  for (let i = 1; i <= 4; i++) byDate[addDays(FRI, -i)] = byDate[addDays(FRI, -i)].filter((f) => !NL(f));
  byDate[FRI] = byDate[FRI].filter((f) => !(NL(f) && f.FLOW_START_TIME.includes('T00:00')));
  pick(byDate, FRI, NL).FLOW_STATUS = 'Fail';
  const half = await runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false });
  assert.ok(half.findings.some((f) => f.type === 'missing-run' && f.src === 'PLANNING' && f.what === 'chỉ chạy 1/2 lượt, thiếu lượt 00:00 (thường chạy 00:00 và 12:00)'), JSON.stringify(half.findings));
  assert.equal(half.report.status, 'error');

  byDate[FRI] = byDate[FRI].filter((f) => !NL(f));
  const none = await runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false });
  assert.ok(none.findings.some((f) => f.type === 'empty-tab' && f.src === 'PLANNING'), JSON.stringify(none.findings));
});

test('luồng chỉ có 1-2 ngày ở đầu cửa sổ rồi thôi (chạy tay) không bị coi là chạy đều', async () => {
  const byDate = calendar(18);
  const days = Object.keys(byDate).sort();
  // 2 ngày đầu của cửa sổ 14 ngày trước FRI (calendar(18) bắt đầu sớm hơn cửa sổ 2 ngày)
  for (const d of days.slice(2, 4)) byDate[d].push(flow(d, '15:00', { SRC: 'SALES', INTEGRATION_NAME: 'SALES', TARGET_DATA: 'prod_dwh.t_adhoc' }));
  const r = await runCheck({ date: FRI, now: FRI_NOW, loadDay: loadFrom(byDate), getDetails: noDetails, useAi: false });
  assert.ok(!r.findings.some((f) => f.flow === 't_adhoc'), JSON.stringify(r.findings));
});

test('dayRanges gộp ngày liên tiếp', () => {
  assert.equal(dayRanges(['2026-11-16', '2026-11-14', '2026-11-15', '2026-11-20', '2026-11-22', '2026-11-23']), '14/11–16/11, 20/11, 22/11, 23/11');
});

test('Gemini: Markdown bị lọc, giữ nguyên tên bảng có dấu gạch dưới', () => {
  assert.equal(toPlain('**Tóm tắt:**\n1.  **`Type X`**: CRM_HUB dwb_case\n- việc cần làm'), 'Tóm tắt: Type X: CRM_HUB dwb_case việc cần làm');
});

test('giờ chạy thường lệ: gom giờ lệch vài phút, mỗi đợt 2 lượt; thiếu đợt nào thì nêu đợt đó', async () => {
  const { usualSlots, missingSlots } = await import('../src/baseline.js');
  // như DATAHUB dwr_datahub_cpn: 2 lượt lúc 00:00 và 2 lượt khoảng 12:10; có ngày lệch sang 12:28
  const days = Array.from({ length: 10 }, (_, i) => ['00:00', '00:01', i % 3 ? '12:13' : '12:28', '12:14']);
  const slots = usualSlots(days);
  assert.deepEqual(slots.map((s) => [s.label, s.expected]), [['00:00', 2], ['12:14', 2]]);
  assert.deepEqual(missingSlots(slots, ['12:13', '12:14']), ['00:00']);
  assert.deepEqual(missingSlots(slots, ['00:00', '00:00', '12:30']), ['12:14']);
  assert.deepEqual(missingSlots(slots, ['23:58', '00:02', '12:10', '12:20']), []);
  // giờ chỉ thỉnh thoảng mới có (chạy tay) không phải giờ thường lệ
  assert.deepEqual(usualSlots([['01:59'], ['01:59', '09:30'], ['01:59'], ['01:59']]).map((s) => s.label), ['01:59']);
});

test('lỗi liên tục: có một ngày ổn xen giữa thì chỉ đếm từ sau ngày ổn đó', async () => {
  const byDate = calendar(18);
  // FIN không chạy 24/10, 25/10; 26/10 chạy bình thường; không chạy lại 27/10 -> 30/10 (FRI)
  for (const i of [6, 5, 3, 2, 1, 0]) dropFm(byDate, addDays(FRI, -i));
  const { report } = await checkFri(byDate);
  assert.match(report.text, /FIN \(lỗi liên tục 4 ngày, 27\/10 → 30\/10, chưa ngày nào chạy đủ\)/);
  assert.ok(!/24\/10|25\/10/.test(report.text), report.text);
});
