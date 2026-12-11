import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ThreadType } from 'zca-js';
import { addDays } from '../src/time.js';
import { SOURCES } from '../src/config.js';
import { calendarHint, normDate, dateRange } from '../src/bot/dates.js';
import { shouldReply, stripMentions, textOf, toRecord, parseBotHours, isWorkingTime, nextOpening, hhmm } from '../src/bot/triggers.js';
import { recentWindow, formatLine } from '../src/bot/memory.js';
import { Archive } from '../src/bot/archive.js';
import { createData } from '../src/bot/data.js';
import { BackfillAcks } from '../src/bot/backfillAcks.js';
import { renderRange, dayLine } from '../src/bot/rangeReport.js';
import { splitText } from '../src/bot/zaloSend.js';
import { pngSize } from '../src/bot/gdt.js';
import { cleanCode } from '../src/bot/captchaOcr.js';
import { callTool, declarations } from '../src/bot/tools/index.js';
import { reply, chatPlain, firstStepTools, isBackfillFollowUp, recentReminder } from '../src/bot/agent.js';

const TODAY = '2026-10-31';
const NOW = Date.parse(`${TODAY}T10:00:00+07:00`);
const at = (date, hm) => Date.parse(`${date}T${hm}:00+07:00`);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'etl-bot-'));

// ---------- ngày tháng ----------
test('calendarHint đổi ngày tương đối thành ngày cụ thể', () => {
  const hint = calendarHint(TODAY);
  assert.match(hint, /Hôm nay: Thứ Bảy 31\/10\/2026 \(2026-10-31\)/);
  assert.match(hint, /Hôm kia: Thứ Năm 29\/10\/2026/);
  assert.match(hint, /4 ngày trước: Thứ Ba 27\/10\/2026 \(2026-10-27\)/);
  assert.match(hint, /Tuần này: 26\/10\/2026 → 01\/11\/2026/);
  assert.match(hint, /Tuần trước: 19\/10\/2026 → 25\/10\/2026/);
});

test('normDate nhận nhiều dạng ngày, dd/mm tương lai là năm ngoái', () => {
  assert.equal(normDate('2026-09-09', TODAY), '2026-09-09');
  assert.equal(normDate('9/9', TODAY), '2026-09-09');
  assert.equal(normDate('09/09/2026', TODAY), '2026-09-09');
  assert.equal(normDate('hôm qua', TODAY), '2026-10-30');
  assert.equal(normDate('15/12', TODAY), '2025-12-15');
  assert.throws(() => normDate('31/02/2026', TODAY));
  assert.throws(() => normDate('abc', TODAY));
});

test('dateRange chặn quá hôm nay và quá 31 ngày', () => {
  assert.deepEqual(dateRange('2026-10-30', '2026-11-05', TODAY), ['2026-10-30', '2026-10-31']);
  assert.equal(dateRange('2026-10-01', '2026-10-31', TODAY).length, 31);
  assert.throws(() => dateRange('2026-09-01', '2026-10-31', TODAY), /tối đa 31/);
});

// ---------- khi nào trả lời ----------
const SELF = '999';
const GROUP = '111';
const members = new Set(['1', '2']);
const allowedGroups = new Set([GROUP]);
const gmsg = (data, extra = {}) => ({ type: ThreadType.Group, threadId: GROUP, isSelf: false, data: { uidFrom: '1', content: 'hi', ...data }, ...extra });
const decide = (message) => shouldReply({ message, selfId: SELF, allowedGroups, members });

test('shouldReply: tag/trích tin bot thì trả lời, còn lại chỉ nghe', () => {
  assert.deepEqual(decide(gmsg({ mentions: [{ uid: SELF, pos: 0, len: 4 }] })), { record: true, reply: true, reason: 'tagged' });
  assert.equal(decide(gmsg({ quote: { ownerId: SELF } })).reason, 'quoted-bot');
  assert.deepEqual(decide(gmsg({})), { record: true, reply: false, reason: 'listen-only' });
  assert.equal(decide(gmsg({ mentions: [{ uid: '2', pos: 0, len: 2 }] })).reply, false);
  assert.equal(decide(gmsg({}, { threadId: '222' })).record, false);
  assert.equal(decide(gmsg({ mentions: [{ uid: SELF }] }, { isSelf: true })).reply, false);
});

test('shouldReply: nhắn riêng chỉ trả lời thành viên nhóm', () => {
  const dm = (uid) => ({ type: ThreadType.User, threadId: uid, isSelf: false, data: { uidFrom: uid, content: 'hi' } });
  assert.equal(decide(dm('2')).reply, true);
  assert.deepEqual(decide(dm('7')), { record: false, reply: false, reason: 'stranger' });
});

test('giờ trực: 08:00-18:00 giờ VN, ngoài giờ báo một lần mỗi đêm', () => {
  const h = parseBotHours('08:00-18:00');
  assert.deepEqual(h, { start: 480, end: 1080 });
  assert.equal(parseBotHours('off'), null);
  assert.equal(parseBotHours(''), null);
  assert.equal(parseBotHours('18:00-08:00'), null);
  const at = (s) => Date.parse(`${s}+07:00`);
  assert.equal(isWorkingTime(h, at('2026-11-11T07:59')), false);
  assert.equal(isWorkingTime(h, at('2026-11-11T08:00')), true);
  assert.equal(isWorkingTime(h, at('2026-11-11T17:59')), true);
  assert.equal(isWorkingTime(h, at('2026-11-11T18:00')), false);
  assert.equal(isWorkingTime(null, at('2026-11-11T03:00')), true);
  // 22:00 và 06:00 sáng hôm sau là cùng một đêm -> cùng mốc mở cửa 08:00 ngày 12
  assert.equal(nextOpening(h, at('2026-11-11T22:00')), at('2026-11-12T08:00'));
  assert.equal(nextOpening(h, at('2026-11-12T06:00')), at('2026-11-12T08:00'));
  assert.equal(hhmm(480), '8:00');
});

test('stripMentions bỏ @bot, textOf ghi nhãn tin không phải chữ', () => {
  assert.equal(stripMentions('@Trợ lý check 9/9 nhé', [{ uid: SELF, pos: 0, len: 7 }], SELF), 'check 9/9 nhé');
  assert.equal(stripMentions('@An xem giúp', [{ uid: '1', pos: 0, len: 3 }], SELF), '@An xem giúp');
  assert.equal(textOf({ msgType: 'chat.photo', content: { title: '' } }), '[ảnh]');
  assert.equal(textOf({ msgType: 'chat.sticker', content: {} }), '[sticker]');
});

test('toRecord giữ tin được trích và nhận ra báo cáo của chính bot', () => {
  const r = toRecord(gmsg({ msgId: 5, ts: '1700000000000', dName: 'An', quote: { ownerId: '2', msg: 'lỗi SALES', ts: 1699990000000 } }), new Map([['2', 'Bình']]));
  assert.deepEqual(r.quote, { uid: '2', name: 'Bình', text: 'lỗi SALES', ts: 1699990000000 });
  assert.equal(r.name, 'An');
  const self = toRecord(gmsg({ content: '🔴 MONITOR ETL 09/09/2026: 8 LỖI CẦN XỬ LÝ' }, { isSelf: true }));
  assert.equal(self.kind, 'report');
  assert.equal(self.self, true);
});

// ---------- trí nhớ ----------
test('recentWindow giữ đủ tin 48h, bỏ tin cũ hơn và chặn số ký tự', () => {
  const msgs = [
    { ts: NOW - 49 * 3600e3, name: 'A', text: 'cũ quá' },
    { ts: NOW - 47 * 3600e3, name: 'A', text: 'x'.repeat(100) },
    { ts: NOW - 3600e3, name: 'B', text: 'mới' },
  ];
  assert.equal(recentWindow(msgs, NOW).messages.length, 2);
  const tight = recentWindow(msgs, NOW, { maxChars: 60 });
  assert.deepEqual(tight.messages.map((m) => m.text), ['mới']);
  assert.equal(tight.dropped, 1);
});

test('formatLine: báo cáo chỉ giữ vài dòng đầu, có tin trích', () => {
  const line = formatLine({ ts: NOW, self: true, kind: 'report', text: 'a\nb\nc\nd\ne' });
  assert.match(line, /Trợ lý \(em\): \[báo cáo đã gửi\] a \| b \| c$/);
  assert.match(formatLine({ ts: NOW, name: 'An', text: 'ok', quote: { name: 'Bình', text: 'lỗi', ts: NOW } }), /An: \(trả lời Bình lúc 31\/10 10:00: "lỗi"\) ok/);
});

test('Archive: ghi theo ngày, không trùng, tìm kiếm, quên sau 30 ngày, xóa theo yêu cầu', () => {
  let now = NOW;
  const a = new Archive(tmp(), { now: () => now });
  assert.equal(a.append('g_1', { id: '1', ts: at('2026-10-27', '09:00'), name: 'An', text: 'SALES lỗi ORA-01654 ở DATA_IDX' }), true);
  assert.equal(a.append('g_1', { id: '1', ts: at('2026-10-27', '09:00'), name: 'An', text: 'trùng' }), false);
  a.append('g_1', { id: '2', ts: at('2026-10-27', '09:05'), name: 'Bình', text: 'Để anh báo DBA' });
  a.append('g_1', { id: '3', ts: at('2026-09-20', '09:00'), name: 'An', text: 'rất cũ' });
  assert.equal(a.readDay('g_1', '2026-10-27').length, 2);
  assert.deepEqual(a.search('g_1', 'data_idx', '2026-10-01', TODAY).map((d) => d.date), ['2026-10-27']);
  assert.equal(a.search('g_1', 'bao dba', '2026-10-01', TODAY)[0].matches[0].name, 'Bình'); // không dấu vẫn khớp
  assert.equal(a.recent('g_1', at('2026-10-27', '09:01')).length, 1);
  a.prune();
  assert.equal(a.readDay('g_1', '2026-09-20').length, 0);
  assert.equal(a.isForgotten('2026-09-20'), true);
  a.forget('g_1');
  assert.equal(a.readDay('g_1', '2026-10-27').length, 0);
});

test('Archive: thời gian có mặt phân biệt "không ai nói" với "em không có mặt"', () => {
  let now = at('2026-10-30', '08:00');
  const a = new Archive(tmp(), { now: () => now });
  a.online();
  now = at('2026-10-30', '20:00');
  a.heartbeat();
  a.offline();
  now = NOW;
  const c = a.coverage('2026-10-30');
  assert.equal(c.minutes, 720);
  assert.equal(c.share, 0.5);
  assert.deepEqual(c.intervals, ['08:00–20:00']);
  assert.equal(a.coverage('2026-10-28').share, 0);
});

// ---------- báo cáo khoảng ngày ----------
const fakeReport = (status, items = []) => ({
  status,
  text: status === 'error'
    ? ['🔴 X', 'dòng 2', ...items.map((t, i) => `${i + 1}) ${t}`)].join('\n')
    : status === 'warn' ? ['🟡 X', 'dòng 2', '🟡 Cần xem:', ...items.map((t) => `• ${t}`)].join('\n') : '✅ X',
});

test('renderRange: mỗi ngày một dòng, tiêu đề đếm theo trạng thái', () => {
  assert.equal(dayLine('2026-09-09', fakeReport('error', ['SALES – dwh_v_sales_order: kẹt Processing', 'ASSET – dwb_assets: kẹt'])), '09/09 🔴 2 lỗi – SALES – dwh_v_sales_order: kẹt Processing (+1)');
  const r = renderRange({
    from: '2026-09-08', to: '2026-09-10',
    days: [
      { date: '2026-09-08', report: fakeReport('ok') },
      { date: '2026-09-09', report: fakeReport('error', ['A']) },
      { date: '2026-09-10', report: fakeReport('warn', ['B']) },
    ],
    ai: 'Gợi ý chung.',
  });
  assert.equal(r.text.split('\n')[0], '📋 MONITOR ETL 08/09/2026 → 10/09/2026: 🔴 1 ngày lỗi · 🟡 1 ngày cần xem · ✅ 1 ngày ổn');
  assert.match(r.text, /^08\/09 ✅$/m);
  assert.match(r.text, /^10\/09 🟡 1 mục cần xem – B$/m);
  assert.match(r.text, /🤖 Gợi ý: Gợi ý chung\.$/);
  assert.equal(r.status, 'error');
  assert.equal(r.styles[1].st, 'c_db342e');
});

test('splitText cắt theo dòng, không vượt giới hạn', () => {
  const parts = splitText(Array.from({ length: 10 }, (_, i) => `dòng ${i} ${'x'.repeat(20)}`).join('\n'), 70);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 70));
  assert.equal(parts.join('\n').split('\n').length, 10);
});

// ---------- công cụ ----------
let seq = 5000;
function flow(date, hm, over = {}) {
  const id = seq++;
  return {
    SRC: 'SALES', JOBID: id, FLOWID: id, INTEGRATION_NAME: 'SALES', TARGET_DATA: 'prod_dwh.dwh_v_sales_order', SOURCE_DATA: 'sales.v_sales_order',
    JOB_DESCRIPTION: 'SALES job', SOURCE_RECORD_COUNT: 100, TARGET_RECORD_COUNT: 100, FLOW_STATUS: 'Success',
    FLOW_START_TIME: `${date}T${hm}:00.000Z`, FLOW_END_TIME: `${date}T${hm}:30.000Z`, ETL_ERROR_FLAG: 0, ...over,
  };
}

function fixture() {
  const byDate = {};
  const details = new Map();
  for (let i = 0; i < 20; i++) {
    const d = addDays(TODAY, -i);
    byDate[d] = [flow(d, '02:00'), flow(d, '14:00'), ...SOURCES.filter((s) => !['SALES', 'REVENUE', 'MARKETING'].includes(s)).map((s) => flow(d, '12:00', { SRC: s, INTEGRATION_NAME: s, TARGET_DATA: `prod_dwh.t_${s.toLowerCase()}` }))];
  }
  // 27/10: SALES lượt 14:00 lỗi tablespace; 28/10 vẫn còn
  for (const d of ['2026-10-27', '2026-10-28']) {
    const bad = byDate[d][1];
    bad.FLOW_STATUS = 'Warrning';
    details.set(`error|${bad.JOBID}|${bad.FLOWID}`, [
      { ERROR_MESSAGE: 'ORA-01654: unable to extend index PROD_DWH.X by 128 in tablespace DATA_IDX', ERROR_KEY: 'SECRET-KEY-1', ERROR_CREATED_DATE: `${d}T14:10:00.000Z` },
      { ERROR_MESSAGE: 'ORA-01654: unable to extend index PROD_DWH.X by 128 in tablespace DATA_IDX', ERROR_KEY: 'SECRET-KEY-2', ERROR_CREATED_DATE: `${d}T14:11:00.000Z` },
    ]);
  }
  const data = createData({
    loadDay: async (d) => byDate[d] || [],
    getDetails: async (kind, j, f) => details.get(`${kind}|${j}|${f}`) || [],
    now: () => NOW,
    acks: new BackfillAcks(tmp(), { now: () => NOW }),
  });
  return { data, byDate, archive: new Archive(tmp(), { now: () => NOW }) };
}

const ctxOf = ({ data, archive }, extra = {}) => ({
  data, archive, conv: { key: 'g_1', memoryKeys: [{ key: 'g_1', label: 'nhóm thử' }] },
  digest: async () => 'tóm tắt', sendReport: async () => {}, notify: async () => {}, ...extra,
});

test('mọi công cụ có khai báo hợp lệ cho Gemini', () => {
  assert.ok(declarations.length >= 19);
  for (const d of declarations) {
    assert.match(d.name, /^[a-z_]+$/);
    assert.equal(d.parametersJsonSchema.type, 'object');
    assert.ok(d.description.length > 20);
  }
});

test('chạy bù: list_backfill thấy ngày hổng, confirm_backfill ghi người xác nhận và bỏ khỏi danh sách', async () => {
  const fx = fixture();
  // lượt 02:00 cũng lỗi: ngày 28 và 29 không có lượt Success nào (có 1 lượt Success là đủ, không phải chạy bù)
  for (const d of ['2026-10-28', '2026-10-29']) fx.byDate[d][0].FLOW_STATUS = 'Fail';
  const ctx = ctxOf(fx, { speaker: { uid: 'u9', name: 'Trần Bình' } });
  // lượt 14:00 lỗi ngày 27 và 28 nằm trong cửa sổ 24h (đến 10:00) của ngày 28 và 29
  const before = await callTool(ctx, 'list_backfill', {});
  assert.deepEqual(before.pending_all, [{ source: 'SALES', flow: 'dwh_v_sales_order', days: ['2026-10-28', '2026-10-29'] }]);
  // hỏi một mục: trạng thái kèm các lượt chạy từ ngày đó tới nay làm căn cứ
  const one = await callTool(ctx, 'list_backfill', { source: 'SALES', date: '28/10' });
  assert.equal(one.items.length, 1);
  assert.match(one.items[0].status, /^CHƯA chạy bù/);
  assert.deepEqual(one.items[0].runs_since.slice(0, 2).map((r) => [r.start, r.status]), [['2026-10-28 02:00', 'Fail'], ['2026-10-28 14:00', 'Warrning']]);
  assert.equal(one.items[0].runs_since.length, 8);

  const miss = await callTool(ctx, 'confirm_backfill', { source: 'SALES', dates: ['2026-10-20'], status: 'done' });
  assert.equal(miss.recorded, 0);
  assert.match(miss.error, /không có ngày nào/i);
  assert.equal(miss.pending.length, 1);

  const ok = await callTool(ctx, 'confirm_backfill', { source: 'sales', dates: ['28/10'], status: 'done' });
  assert.equal(ok.recorded, 1);
  assert.equal(ok.by, 'Trần Bình');
  const after = await callTool(ctx, 'list_backfill', {});
  assert.deepEqual(after.pending_all, [{ source: 'SALES', flow: 'dwh_v_sales_order', days: ['2026-10-29'] }]);
  const acked = await callTool(ctx, 'list_backfill', { source: 'SALES', date: '2026-10-28' });
  assert.equal(acked.items.length, 1);
  assert.match(acked.items[0].status, /^ĐÃ CHẠY BÙ \(Trần Bình xác nhận lúc/);
  assert.match(acked.summary[0], /^SALES – dwh_v_sales_order, ngày 28\/10: ĐÃ CHẠY BÙ \(Trần Bình/);
  // hai luồng chép từ tin nhắc trong một chuỗi
  assert.equal((await callTool(ctx, 'list_backfill', { source: 'SALES', flow: 'abc, sales_order', date: '2026-10-29' })).items.length, 1);

  // không nói ngày: mọi ngày còn chờ của tab; báo cáo hằng ngày không còn mục chờ chạy bù
  await callTool(ctx, 'confirm_backfill', { source: 'SALES', status: 'not_needed' });
  const { report } = await fx.data.check(TODAY);
  assert.ok(!report.text.includes('Chờ chạy bù'));
});

test('chạy bù: luồng đang kẹt Processing không được trả lời như "hết chờ chạy bù, có thể đã chạy xong"', async () => {
  const fx = fixture();
  fx.byDate[TODAY][0].FLOW_STATUS = 'Processing'; // SALES lượt 02:00 hôm nay kẹt từ 8 tiếng trước
  const ctx = ctxOf(fx);
  const r = await callTool(ctx, 'list_backfill', { source: 'SALES', flow: 'sales_order', date: TODAY });
  assert.equal(r.still_failing.length, 1);
  assert.equal(r.still_failing[0].what, 'treo ở Processing quá lâu');
  assert.match(r.summary[0], /VẪN ĐANG LỖI/);
  assert.ok(!r.note, 'không được kèm gợi ý "lượt kẹt đã chạy xong"');
  // luồng khác không bị kéo vào
  const other = await callTool(ctx, 'list_backfill', { source: 'ASSET', date: TODAY });
  assert.equal(other.still_failing, undefined);
});

test('chạy bù: lượt kẹt đã có lượt chạy lại Success -> hết lỗi, latest_runs cho thấy lượt OK; không nêu ngày thì không kể ngày cũ', async () => {
  const fx = fixture();
  fx.byDate[TODAY][0].FLOW_STATUS = 'Processing'; // 02:00 treo
  fx.byDate[TODAY].push(flow(TODAY, '09:30', { TARGET_RECORD_COUNT: 584 })); // chạy lại OK
  fx.byDate['2026-10-28'][0].FLOW_STATUS = 'Fail'; // 28/10 không có lượt Success nào
  fx.byDate['2026-10-29'].push(flow('2026-10-29', '05:00')); // chạy bù ngày 28/10 từ 53 giờ trước
  const ctx = ctxOf(fx);
  const r = await callTool(ctx, 'list_backfill', { source: 'SALES', flow: 'sales_order' });
  assert.equal(r.still_failing, undefined);
  assert.deepEqual(r.latest_runs, [{ source: 'SALES', flow: 'dwh_v_sales_order', start: '09:30 31/10', status: 'Success', records: 584, earlier_problem: '02:00 31/10 Processing' }]);
  // kết luận rõ ở dòng đầu, không có câu vòng vo "không còn chờ chạy bù"
  assert.deepEqual(r.summary, ['SALES – dwh_v_sales_order: HIỆN ĐÃ OK, lượt mới nhất 09:30 31/10 Success (584 bản ghi); lượt 02:00 31/10 Processing trước đó đã được chạy lại, không cần chạy bù nữa.']);
  assert.equal(r.note, undefined);
  // Gemini chép "SALES - sales_order" vào flow mà không có source (như 19/11: flow "FIN - raw_fin"): vẫn ra đúng kết luận
  const copied = await callTool(ctx, 'list_backfill', { flow: 'SALES - sales_order', date: TODAY });
  assert.match(copied.summary[0], /^SALES – dwh_v_sales_order: HIỆN ĐÃ OK, lượt mới nhất 09:30/);
  // chạy bù 28/10 đã xong từ hơn 48h trước và người hỏi không nêu ngày: không kể
  assert.deepEqual(r.items, []);
  // nêu đúng ngày thì vẫn trả lời ngày đó
  assert.match((await callTool(ctx, 'list_backfill', { source: 'SALES', date: '28/10' })).items[0].status, /^ĐÃ chạy bù \(lượt ngoài giờ lịch lúc 05:00 29\/10\)/);
  const { findings } = await fx.data.check(TODAY);
  assert.ok(!findings.some((f) => f.level === 'error' && f.src === 'SALES' && f.type === 'stuck'));
  assert.ok(findings.some((f) => f.type === 'rerun-ok' && f.src === 'SALES'));
});

test('"kiểm tra xem còn lỗi không" là hỏi trạng thái, không bị ép gửi cả báo cáo ngày', () => {
  const only = (t) => firstStepTools(t)?.allowedFunctionNames;
  assert.deepEqual(only('kiểm tra hôm nay'), ['send_report', 'send_report_range']);
  assert.equal(only('kiểm tra xem còn lỗi không'), undefined);
  assert.equal(only('check xem ok chưa'), undefined);
  assert.equal(firstStepTools('kiểm tra xem còn lỗi không').mode, 'ANY');
});

test('trả lời tin NHẮC CHẠY BÙ ("check lại", "check FIN … 14/11") là hỏi đã chạy bù chưa, không phải gửi báo cáo', () => {
  const reminder = [
    '🔴 NHẮC CHẠY BÙ ETL 17/11/2026: 1 MỤC CHƯA CHẠY BÙ', '@Nguyễn An @Trần Bình', 'Các ngày dưới đây ...:',
    '• FIN – raw_fin, dwb_fin: 14/11 (đã 3 ngày)', '', 'Đã chạy bù hoặc không cần: trả lời tin này',
  ].join('\n');
  const bf = { mode: 'ANY', allowedFunctionNames: ['confirm_backfill', 'list_backfill'] };
  // đúng các câu trong nhóm sáng 17/11
  assert.ok(isBackfillFollowUp('check lại', { quotedText: reminder }));
  assert.ok(isBackfillFollowUp('check lại', { reminderText: reminder }));
  assert.ok(isBackfillFollowUp('check FIN – raw_fin, dwb_fin: 14/11', { reminderText: reminder }));
  assert.ok(isBackfillFollowUp('kiểm tra lại giúp em nhé', { reminderText: reminder }));
  assert.deepEqual(firstStepTools('check lại', { backfillFollowUp: true }), bf);
  // không có tin nhắc gần đây, hoặc hỏi tab khác: như cũ
  assert.ok(!isBackfillFollowUp('check lại', {}));
  assert.ok(!isBackfillFollowUp('check SALES hôm nay', { reminderText: reminder }));
  assert.ok(!isBackfillFollowUp('check 15/11', { reminderText: reminder }));
  assert.ok(!isBackfillFollowUp('check lại', { quotedText: '✅ MONITOR ETL 17/11/2026: KHÔNG CÓ LỖI' }));
  // tin nhắc quá 6 giờ thì không tính
  const at = Date.parse('2026-11-17T09:00:00+07:00');
  const hist = [{ self: true, ts: at, text: reminder }, { uid: 'x', ts: at + 60e3, text: 'ok' }];
  assert.equal(recentReminder(hist, at + 7 * 60e3).text, reminder);
  assert.equal(recentReminder(hist, at + 7 * 3600e3), null);
});

test('tin nói "chạy bù" buộc gọi công cụ chạy bù', () => {
  const bf = { mode: 'ANY', allowedFunctionNames: ['confirm_backfill', 'list_backfill'] };
  for (const t of ['FIN 14/11 đã chạy bù', 'chạy bù FIN xong rồi em', 'còn gì chưa chạy bù không', 'CRM_HUB 3/11 khong can chay bu']) assert.deepEqual(firstStepTools(t), bf, t);
  assert.notDeepEqual(firstStepTools('SALES lỗi gì, chạy lại chưa?'), bf);
});

test('list_runs liệt kê từng dòng, lọc và phân trang', async () => {
  const ctx = ctxOf(fixture());
  const r = await callTool(ctx, 'list_runs', { date: '2026-10-27', source: 'sales' });
  assert.equal(r.total, 2);
  assert.deepEqual(r.rows.map((x) => [x.start, x.status, x.duration]), [['2026-10-27 02:00', 'Success', "1'"], ['2026-10-27 14:00', 'Warrning', "1'"]]);
  const bad = await callTool(ctx, 'list_runs', { date: '2026-10-27', status: 'not_success' });
  assert.equal(bad.total, 1);
  const paged = await callTool(ctx, 'list_runs', { date: '2026-10-27', offset: 10 });
  assert.equal(paged.offset, 10);
  assert.equal(paged.total, 12);
  assert.equal(paged.rows.length, 2);
});

test('run_details và get_run không bao giờ lộ ERROR_KEY', async () => {
  const fx = fixture();
  const ctx = ctxOf(fx);
  const bad = fx.byDate['2026-10-27'][1];
  const r = await callTool(ctx, 'run_details', { date: '2026-10-27', source: 'SALES', flow: 'sales_order' });
  assert.equal(r.total, 2);
  assert.equal(r.by_pattern[0].count, 2);
  assert.equal(r.rows[0].created, '2026-10-27 14:10');
  const g = await callTool(ctx, 'get_run', { job_id: bad.JOBID, flow_id: bad.FLOWID, date: '2026-10-27' });
  assert.equal(g.error_details.total, 2);
  assert.doesNotMatch(JSON.stringify([r, g]), /SECRET-KEY/);
});

test('search_errors cho biết lỗi xuất hiện từ ngày nào đến ngày nào', async () => {
  const r = await callTool(ctxOf(fixture()), 'search_errors', { text: 'ora-01654', start_date: '2026-10-20', end_date: TODAY });
  assert.equal(r.first_seen, '2026-10-27');
  assert.equal(r.last_seen, '2026-10-28');
  assert.deepEqual(r.days[0].flows, ['SALES – dwh_v_sales_order']);
});

test('compare_days chỉ ra luồng thay đổi giữa hai ngày', async () => {
  const fx = fixture();
  fx.byDate['2026-10-26'].pop(); // bớt 1 luồng ở 26/10
  const r = await callTool(ctxOf(fx), 'compare_days', { date_a: '2026-10-26', date_b: '2026-10-27' });
  assert.equal(r.only_in_b.length, 1);
  assert.equal(r.changed_total, 1);
  assert.deepEqual(r.changed[0].statuses, [{ Success: 2 }, { Success: 1, Warrning: 1 }]);
});

test('check_day và flow_baseline dùng đúng bộ luật', async () => {
  const ctx = ctxOf(fixture());
  const c = await callTool(ctx, 'check_day', { date: '2026-10-27' });
  assert.equal(c.status, 'error');
  assert.equal(c.findings[0].what, 'chạy lỗi (Warrning)');
  const b = await callTool(ctx, 'flow_baseline', { source: 'SALES', flow: 'sales_order', date: '2026-10-27' });
  assert.equal(b.flows[0].expected_runs_per_day, 2);
  assert.deepEqual(b.usual_start_times.map((t) => t.slice(0, 5)).sort(), ['02:00', '14:00']);
});

test('send_report gửi đúng mẫu báo cáo; send_report_range từ chối khoảng quá dài', async () => {
  const sent = [];
  const ctx = ctxOf(fixture(), { sendReport: async (r) => sent.push(r) });
  process.env.GOOGLE_CLOUD_PROJECT = ''; // không gọi Gemini trong test
  const r = await callTool(ctx, 'send_report', { date: '2026-10-27' });
  assert.equal(r.sent, true);
  assert.match(sent[0].text, /^🔴 MONITOR ETL 27\/10\/2026: 1 LỖI CẦN XỬ LÝ/);
  const range = await callTool(ctx, 'send_report_range', { start_date: '2026-10-26', end_date: '2026-10-28' });
  assert.deepEqual(range.counts, { error: 2, warn: 0, ok: 1 });
  assert.match(sent[1].text, /^27\/10 🔴 1 lỗi – SALES – dwh_v_sales_order: chạy lỗi \(Warrning\)/m);
  const tooLong = await callTool(ctx, 'send_report_range', { start_date: '2026-08-01', end_date: TODAY });
  assert.equal(tooLong.sent, false);
});

test('recall_day báo nhật ký ngày, báo cáo đã gửi và việc em không có mặt', async () => {
  const fx = fixture();
  fx.archive.append('g_1', { id: 'a', ts: at('2026-10-27', '15:00'), name: 'An', text: 'SALES lỗi rồi' });
  fx.archive.append('g_1', { id: 'b', ts: at('2026-10-27', '21:00'), name: 'Bot', self: true, kind: 'report', text: '🔴 MONITOR ETL 27/10/2026: 1 LỖI\n...' });
  const r = await callTool(ctxOf(fx), 'recall_day', { date: '2026-10-27' });
  assert.equal(r.threads[0].messages, 1);
  assert.equal(r.threads[0].digest, 'tóm tắt');
  assert.deepEqual(r.threads[0].reports_sent, [{ time: '21:00', header: '🔴 MONITOR ETL 27/10/2026: 1 LỖI' }]);
  assert.match(r.note, /không có mặt/);
  const old = await callTool(ctxOf(fx), 'recall_day', { date: '2026-09-01' });
  assert.equal(old.forgotten, true);
});

test('callTool trả lỗi cho Gemini thay vì ném ra', async () => {
  const r = await callTool(ctxOf(fixture()), 'list_runs', { date: 'ngày mai nào đó' });
  assert.match(r.error, /Ngày không hợp lệ/);
});

// ---------- agent ----------
test('reply: gọi công cụ rồi trả lời; [IM_LANG] nghĩa là im lặng', async () => {
  const calls = [];
  const script = [
    { functionCalls: [{ id: 'c1', name: 'list_runs', args: { date: '2026-10-27', source: 'SALES' } }], candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_runs' } }] } }] },
    { functionCalls: [], text: '**SALES** ngày 27/10 có 2 lượt, lượt 14:00 bị Warrning ạ.' },
  ];
  const llm = { model: 'gemini-2.5-flash', ai: { models: { generateContent: async (req) => { calls.push(req); return script.shift(); } } } };
  const text = await reply({ llm, ctx: ctxOf(fixture()), prompt: 'SALES 27/10 sao?', today: TODAY });
  assert.equal(text, 'SALES ngày 27/10 có 2 lượt, lượt 14:00 bị Warrning ạ.');
  assert.equal(calls[1].contents.at(-1).parts[0].functionResponse.response.result.total, 2);
  assert.match(calls[0].config.systemInstruction, /4 ngày trước: Thứ Ba 27\/10\/2026/);

  const silent = { model: 'm', ai: { models: { generateContent: async () => ({ functionCalls: [], text: '[IM_LANG]' }) } } };
  assert.equal(await reply({ llm: silent, ctx: ctxOf(fixture()), prompt: 'cảm ơn', today: TODAY }), '');
});

test('chatPlain bỏ Markdown nhưng giữ xuống dòng', () => {
  assert.equal(chatPlain('## Kết quả\n**SALES** lỗi\n* dòng 1\n\n\n\nhết'), 'Kết quả\nSALES lỗi\n- dòng 1\n\nhết');
});

test('Archive.search khớp mọi từ, không cần đúng thứ tự; index cho biết ngày nào ai nói và ngày vắng mặt', () => {
  const a = new Archive(tmp(), { now: () => NOW });
  a.append('g_1', { id: '1', ts: at('2026-10-26', '10:00'), name: 'An', text: 'Sáng nay SALES dwh_v_sales_order chạy chậm quá' });
  a.append('g_1', { id: '2', ts: at('2026-10-28', '21:00'), name: 'Bot', self: true, kind: 'report', text: '🔴 MONITOR ETL' });
  assert.equal(a.search('g_1', 'sales chay cham', '2026-10-01', TODAY).length, 1);
  assert.equal(a.search('g_1', 'sales nhanh', '2026-10-01', TODAY).length, 0);
  a.savePresence([{ from: at('2026-10-27', '00:00'), to: NOW }]);
  const idx = a.index([{ key: 'g_1', label: 'nhóm' }], TODAY, 7);
  assert.ok(idx.includes('28/10: không ai nói gì, em gửi 1 báo cáo'));
  assert.ok(idx.includes('26/10: An (1 tin) [em vắng mặt phần lớn ngày này]'));
  assert.ok(idx.includes('25/10: không có tin [em vắng mặt phần lớn ngày này]'));
});

test('xưng hô: chỉ định tay > giới tính hồ sơ Zalo > trung tính, không đoán theo tên', async () => {
  const { addressOf, addressOverrides, peopleLines } = await import('../src/bot/people.js');
  const overrides = addressOverrides('1:chị, 3:anh');
  const genders = new Map([['1', 0], ['2', 1], ['3', 1]]);
  assert.deepEqual(addressOf('1', { overrides, genders }), { term: 'chị', source: 'chỉ định' });
  assert.deepEqual(addressOf('2', { overrides, genders }), { term: 'chị', source: 'hồ sơ Zalo' });
  assert.equal(addressOf('3', { overrides, genders }).term, 'anh');
  assert.deepEqual(addressOf('9', { overrides, genders }), { term: 'anh/chị', source: 'chưa rõ' });
  const lines = peopleLines([{ uid: '2', name: 'Thu Hà' }, { uid: '9', name: 'Quang' }, { uid: 'bot', name: 'Bot', self: true }, { uid: '2', name: 'Thu Hà' }], { genders });
  assert.deepEqual(lines, ['- Thu Hà: gọi là "chị"', '- Quang: gọi là "anh/chị" (chưa rõ giới tính, có thể gọi tên)']);
});

test('báo cáo hằng ngày: đúng giờ, không gửi trùng, gửi bù trong 2 giờ, thử lại sau 5 phút', async () => {
  const { parseReportTime, dueReport } = await import('../src/bot/dailyReport.js');
  const m = parseReportTime('21:00');
  assert.equal(m, 1260);
  assert.equal(parseReportTime('off'), null);
  assert.equal(parseReportTime(''), null);
  const t = (hm) => at(TODAY, hm);
  assert.equal(dueReport({ nowMs: t('20:59'), reportMin: m }), null);
  assert.equal(dueReport({ nowMs: t('21:00'), reportMin: m }), TODAY);
  assert.equal(dueReport({ nowMs: t('22:30'), reportMin: m }), TODAY); // bot khởi động lại lúc 22:30 vẫn gửi bù
  assert.equal(dueReport({ nowMs: t('23:01'), reportMin: m }), null); // quá 2 giờ thì thôi
  assert.equal(dueReport({ nowMs: t('21:30'), reportMin: m, lastSent: TODAY }), null);
  assert.equal(dueReport({ nowMs: t('21:03'), reportMin: m, lastTry: t('21:00') }), null);
  assert.equal(dueReport({ nowMs: t('21:05'), reportMin: m, lastTry: t('21:00') }), TODAY);
  assert.equal(dueReport({ nowMs: t('21:00'), reportMin: null }), null);
});

test('vòng đầu: tin chỉ nhờ check thì chỉ được gửi báo cáo; hỏi dữ liệu thì buộc tra công cụ', async () => {
  const report = { mode: 'ANY', allowedFunctionNames: ['send_report', 'send_report_range'] };
  for (const t of ['check hệ thống đi', 'Check 9/9', 'kiểm tra MONITOR ETL', 'em ơi check hôm qua', 'báo cáo theo mẫu ngày hôm nay đi', 'check từ 1/9 đến 15/9']) {
    assert.deepEqual(firstStepTools(t), report, t);
  }
  for (const t of ['báo cáo số records dwb_employees theo từng ngày cho 10 ngày gần nhất', 'check raw_fin 10 ngày', 'báo cáo số bản ghi tuần này', 'check SALES hôm qua', 'kiểm tra xem lỗi gì', 'check hôm nay sao rồi?', 'SALES lỗi gì', 'hôm nay tình hình sao', 'FIN còn kẹt không']) {
    assert.deepEqual(firstStepTools(t), { mode: 'ANY' }, t);
  }
  for (const t of ['nhớ giúp anh nhé', 'mail anh là quang.hn@example.com', 'sđt chị Hà 0901234567', 'quên email của anh đi']) {
    assert.deepEqual(firstStepTools(t), { mode: 'ANY' }, t);
  }
  for (const t of ['hi', 'cảm ơn em', 'oke', 'gìn giữ', 'nhớn', 'job 12345678901']) assert.equal(firstStepTools(t), null, t);

  const calls = [];
  const llm = { model: 'gemini-2.5-flash', ai: { models: { generateContent: async (req) => { calls.push(req); return { functionCalls: [], text: 'ok' }; } } } };
  await reply({ llm, ctx: ctxOf(fixture()), prompt: 'check hệ thống đi', today: TODAY, firstStep: report });
  assert.deepEqual(calls[0].config.toolConfig.functionCallingConfig, report);
  await reply({ llm, ctx: ctxOf(fixture()), prompt: 'hi', today: TODAY });
  assert.equal(calls[1].config.toolConfig, undefined);
});

test('captcha hóa đơn điện tử: tin nhắc captcha (gõ thiếu t cũng được) buộc gọi get_gdt_captcha', () => {
  const gdt = { mode: 'ANY', allowedFunctionNames: ['get_gdt_captcha'] };
  for (const t of ['lấy captcha', 'lấy capcha đi em', 'cho anh xem Captcha hóa đơn điện tử', 'cap cha đâu']) assert.deepEqual(firstStepTools(t), gdt, t);
  assert.equal(firstStepTools('hi'), null);
});

test('get_gdt_captcha: gửi ảnh kèm một dòng "Gemini đọc: <mã>"; lỗi trang thì báo lỗi, không gửi gì', async () => {
  const sent = [];
  const shot = { png: Buffer.from('png'), width: 585, height: 99 };
  const read = [];
  const ctx = {
    gdt: { loginCaptcha: async () => shot },
    readCaptcha: async (png) => { read.push(png); return { code: 'aB3xK', model: 'm', ms: 1 }; },
    sendImage: async (s, caption) => sent.push({ s, caption }),
  };
  const r = await callTool(ctx, 'get_gdt_captcha', {});
  assert.equal(r.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].s, shot);
  assert.equal(sent[0].caption, 'Gemini đọc: aB3xK');
  assert.equal(read[0], shot.png); // Gemini nhận đúng ảnh vừa chụp
  assert.equal(ctx.reportsSent, 1); // để Gemini được phép trả [IM_LANG]

  // Gemini không đọc được hoặc gọi lỗi: vẫn gửi ảnh để người tự đọc, caption nói rõ
  for (const readCaptcha of [async () => ({ code: null }), async () => { throw new Error('quota'); }, undefined]) {
    const out = [];
    await callTool({ gdt: { loginCaptcha: async () => shot }, readCaptcha, sendImage: async (s, c) => out.push(c) }, 'get_gdt_captcha', {});
    assert.equal(out.length, 1);
    assert.match(out[0], /không đọc được/);
  }

  const bad = { gdt: { loginCaptcha: async () => { throw new Error('Timeout 20000ms exceeded\nCall log: ...'); } }, sendImage: async () => assert.fail('không được gửi') };
  const e = await callTool(bad, 'get_gdt_captcha', {});
  assert.equal(e.sent, false);
  assert.match(e.error, /Timeout 20000ms/);
  assert.doesNotMatch(e.error, /Call log/);

  assert.equal((await callTool({}, 'get_gdt_captcha', {})).sent, false); // bot chưa bật tính năng
});

test('cleanCode chỉ giữ chữ và số; ? hoặc rỗng nghĩa là không đọc được', () => {
  assert.equal(cleanCode(' aB3-xK\n'), 'aB3xK');
  assert.equal(cleanCode('"7Q9m"'), '7Q9m');
  assert.equal(cleanCode('?'), null);
  assert.equal(cleanCode(''), null);
  assert.equal(cleanCode(undefined), null);
});

test('pngSize đọc kích thước từ khối IHDR', () => {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(b);
  b.writeUInt32BE(585, 16);
  b.writeUInt32BE(99, 20);
  assert.deepEqual(pngSize(b), { width: 585, height: 99 });
  assert.throws(() => pngSize(Buffer.from('not a png at all, definitely not')));
});

test('tab_summary kể từng lượt theo giờ, kèm số lượt trong khung báo cáo và thường lệ', async () => {
  const r = await callTool(ctxOf(fixture()), 'tab_summary', { date: '2026-10-29', source: 'SALES' });
  const [flow] = Object.values(r.flows);
  assert.equal(flow.run_list.length, 2);
  assert.match(flow.run_list[0], /^02:00 Success \d+→\d+$/);
  assert.equal(flow.usual_runs, 2);
  assert.equal(flow.report_window_runs, 2);
  assert.equal(flow.target_records, undefined);
  assert.match(r.frame, /ngày lịch 29\/10\/2026/);
  assert.doesNotMatch(r.frame, /chưa chạy/);
});

// ---------- sổ tay về con người ----------
test('sổ tay: nhận ra người theo tên, "tôi" là người đang nói, trùng tên thì hỏi lại', async () => {
  const { Profiles } = await import('../src/bot/profiles.js');
  const p = new Profiles(tmp(), { now: () => NOW });
  const directory = new Map([['1', 'Nguyễn Thu Hà'], ['2', 'Bùi Quang'], ['3', 'Lê Quang'], ['4', 'Minh']]);
  const speaker = { uid: '2', name: 'Bùi Quang' };
  assert.equal(p.resolve('tôi', { speaker, directory }).id, '2');
  assert.equal(p.resolve('mình', { speaker, directory }).id, '2');
  assert.equal(p.resolve('Minh', { speaker, directory }).id, '4'); // bỏ dấu thì trùng "mình"
  assert.equal(p.resolve('em Minh', { speaker, directory }).id, '4');
  assert.equal(p.resolve('chị thu ha', { speaker, directory }).id, '1');
  assert.equal(p.resolve('Lê Quang', { speaker, directory }).id, '3');
  assert.deepEqual(p.resolve('anh Quang', { speaker, directory }).ambiguous.sort(), ['Bùi Quang', 'Lê Quang']);
  // hồ sơ người ngoài nhóm trùng tên một thành viên: chọn thành viên
  p.remember({ id: 'n:nguyen thu ha', name: 'Nguyễn Thu Hà', isNew: true }, { topic: 'email', value: 'a@b.vn', by: speaker });
  assert.equal(p.resolve('Thu Hà', { speaker, directory }).id, '1');
  const outsider = p.resolve('anh Dũng bên PROC', { speaker, directory });
  assert.deepEqual([outsider.id, outsider.name, outsider.uid], ['n:dung ben proc', 'Dũng bên PROC', null]);
});

test('sổ tay: ghi, thay giá trị mới, chính chủ mới sửa/xóa được, không ghi bí mật, còn sau khi tải lại', async () => {
  const { Profiles } = await import('../src/bot/profiles.js');
  const dir = tmp();
  const p = new Profiles(dir, { now: () => NOW });
  const quang = { id: '2', uid: '2', name: 'Quang' };
  const ha = { uid: '1', name: 'Thu Hà' };
  assert.equal(p.remember(quang, { topic: 'email', value: 'quang@old.vn', by: ha }).saved, true);
  // người khác kể thì người khác (hoặc chính chủ) sửa được
  assert.equal(p.remember(quang, { topic: 'Email', value: 'quang@corp.vn', by: { uid: '2', name: 'Quang' } }).replaced, 'quang@old.vn');
  // chính chủ đã nói thì người khác không đè được
  assert.match(p.remember(quang, { topic: 'email', value: 'x@y.vn', by: ha }).error, /chỉ Quang/);
  assert.match(p.remember(quang, { topic: 'mật khẩu portal', value: 'abc', by: quang }).error, /mật khẩu/);
  p.remember(quang, { topic: 'phụ trách', value: 'FIN, SURVEY', by: ha });
  // nhắc lại điều đã biết thì giữ nguyên người kể
  assert.equal(p.remember(quang, { topic: 'phụ trách', value: 'fin, survey', by: quang }).already, true);
  p.remember(quang, { topic: 'số điện thoại', value: '0901', private: true, by: quang });

  const again = new Profiles(dir, { now: () => NOW });
  assert.deepEqual(again.about('2', {}).facts, ['email: quang@corp.vn (tự nói, 31/10/2026)', 'phụ trách: FIN, SURVEY (theo Thu Hà, 31/10/2026)']);
  assert.equal(again.about('2', {}).hidden_private, 1);
  // riêng tư: chỉ chính chủ hỏi trong tin nhắn riêng
  assert.equal(again.promptLines(['2'], { viewer: '2', direct: false })[0].includes('0901'), false);
  assert.match(again.promptLines(['2', '9'], { viewer: '2', direct: true })[0], /số điện thoại: 0901 \(tự nói, 31\/10\/2026, riêng tư\)/);
  assert.deepEqual(again.search('fin', {}).map((r) => r.person), ['Quang']);

  assert.match(again.forget(quang, { topic: 'email', by: ha }).error, /Chỉ Quang/);
  assert.equal(again.forget(quang, { topic: 'phụ trách', by: ha }).forgot, 'phụ trách');
  assert.match(again.forget(quang, { by: ha }).error, /Chỉ Quang/);
  assert.equal(again.forget(quang, { by: { uid: '2' } }).forgot, 'all');
  assert.equal(again.get('2'), null);
});

test('sổ tay qua công cụ: remember_person / recall_person / forget_fact theo người đang nói', async () => {
  const { Profiles } = await import('../src/bot/profiles.js');
  const fx = fixture();
  const ctx = ctxOf(fx, {
    profiles: new Profiles(tmp(), { now: () => NOW }),
    speaker: { uid: '2', name: 'Quang' },
    directory: new Map([['1', 'Thu Hà'], ['2', 'Quang']]),
  });
  assert.equal((await callTool(ctx, 'remember_person', { person: 'tôi', topic: 'email', value: 'quang@corp.vn' })).saved, true);
  assert.equal((await callTool(ctx, 'remember_person', { person: 'chị Thu Hà', topic: 'phụ trách', value: 'CRM_HUB' })).saved, true);
  const r = await callTool(ctx, 'recall_person', { person: 'Thu Hà' });
  assert.deepEqual(r.profile.facts, ['phụ trách: CRM_HUB (theo Quang, 31/10/2026)']);
  const q = await callTool(ctx, 'recall_person', { query: 'email' });
  assert.deepEqual(q.matches, [{ person: 'Quang', facts: ['email: quang@corp.vn (tự nói, 31/10/2026)'] }]);
  assert.equal((await callTool(ctx, 'forget_fact', { person: 'tôi', topic: 'email' })).forgot, 'email');
  // forget_conversation không đụng tới sổ tay
  await callTool(ctx, 'forget_conversation', {});
  assert.equal(ctx.profiles.about('1', {}).facts.length, 1);
});

test('đọc lại ban đêm: chỉ nhận người kể có trong hội thoại, không đè điều đã ghi trong ngày', async () => {
  const { Profiles } = await import('../src/bot/profiles.js');
  const p = new Profiles(tmp(), { now: () => NOW });
  const day = '2026-10-30';
  const dayStart = at(day, '00:00');
  p.remember({ id: '1', uid: '1', name: 'Thu Hà' }, { topic: 'email', value: 'ha@cu.vn', by: { uid: '1' }, ts: at('2026-10-01', '09:00') });
  p.remember({ id: '1', uid: '1', name: 'Thu Hà' }, { topic: 'phụ trách', value: 'FIN', by: { uid: '1' }, ts: at(day, '10:00') });
  const participants = new Map([['Thu Hà', '1'], ['Quang', '2']]);
  const results = p.absorb([
    { person: 'Thu Hà', topic: 'email', value: 'ha@moi.vn', told_by: 'Thu Hà', private: false },
    { person: 'Thu Hà', topic: 'phụ trách', value: 'PROC', told_by: 'Thu Hà', private: false },
    { person: 'Quang', topic: 'giờ làm', value: '8h-17h', told_by: 'Quang', private: false },
    { person: 'An', topic: 'email', value: 'an@x.vn', told_by: 'Người lạ', private: false },
  ], { participants, directory: new Map([['1', 'Thu Hà'], ['2', 'Quang']]), conv: 'g_1', dayStart, ts: at(day, '23:59') });
  assert.deepEqual(results.map((r) => r.result), ['đã ghi', 'giữ điều đã ghi khi chat', 'đã ghi', 'bỏ qua: không rõ người kể']);
  assert.match(p.about('1', {}).facts.join(' | '), /email: ha@moi.vn.*phụ trách: FIN|phụ trách: FIN.*email: ha@moi.vn/);
  assert.deepEqual(p.about('2', {}).facts, ['giờ làm: 8h-17h (tự nói, 30/10/2026)']);
  p.markConsolidated('g_1', day);
  assert.equal(p.isConsolidated('g_1', day), true);
});

test('reply: chưa gửi báo cáo mà Gemini trả [IM_LANG] sau khi gọi công cụ thì hỏi lại để trả lời', async () => {
  const script = [
    { functionCalls: [{ id: 'c1', name: 'recall_day', args: { date: '2026-10-30' } }], candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'recall_day' } }] } }] },
    { functionCalls: [], text: '[IM_LANG]' },
    { functionCalls: [], text: 'Dạ email của anh là quang@corp.vn ạ.' },
  ];
  const calls = [];
  const llm = { model: 'm', ai: { models: { generateContent: async (req) => { calls.push(req); return script.shift(); } } } };
  assert.equal(await reply({ llm, ctx: ctxOf(fixture()), prompt: 'mail anh là gì', today: TODAY }), 'Dạ email của anh là quang@corp.vn ạ.');
  assert.match(calls[2].contents.at(-1).parts[0].text, /không được im lặng hay trả \[IM_LANG\]/);
});

// ---------- đặt phòng họp ----------
async function meetingCtx({ busy = [] } = {}) {
  const { Profiles } = await import('../src/bot/profiles.js');
  const profiles = new Profiles(tmp(), { now: () => NOW });
  const by = { uid: '2', name: 'Quang' };
  profiles.remember({ id: '2', uid: '2', name: 'Quang' }, { topic: 'email', value: 'owner@example.com', by });
  profiles.remember({ id: '1', uid: '1', name: 'Thu Hà' }, { topic: 'email', value: 'ha@corp.vn', by });
  const inserted = [];
  const calendar = {
    account: 'owner@example.com',
    freeBusy: async (emails, a, b) => new Map(emails.map((e) => [e, { busy: busy.includes(e) ? [{ start: a, end: b }] : [] }])),
    insert: async (ev) => { inserted.push(ev); return { id: 'ev1', htmlLink: 'cal', hangoutLink: 'https://meet.google.com/x', attendees: ev.attendees }; },
    get: async (id) => ({ id, attendees: [{ resource: true, responseStatus: 'accepted' }], extendedProperties: { private: { etlBot: '2' } }, summary: 'Họp' }),
    remove: async () => ({}),
    listEvents: async () => [],
  };
  const rooms = [
    { name: 'HQ-3-ALPHA', capacity: 6, email: 'alpha@resource', uses: 3 },
    { name: 'BR-2-OMEGA', capacity: 8, email: 'omega@resource', uses: 9 },
    { name: 'HQ-3-DELTA', capacity: 20, email: 'delta@resource', uses: 5 },
    { name: 'HQ-3-BETA', capacity: 7, email: 'beta@resource', uses: 1 },
  ];
  const ctx = ctxOf(fixture(), {
    profiles, calendar, rooms: () => rooms, meetings: new Map(), now: () => NOW, sleep: async () => {},
    speaker: { uid: '2', name: 'Quang' }, directory: new Map([['1', 'Thu Hà'], ['2', 'Quang'], ['3', 'Dũng']]),
    incoming: { id: 'm1' }, conv: { key: 'g_1', label: 'nhóm thử', memoryKeys: [{ key: 'g_1', label: 'nhóm thử' }] },
  });
  return { ctx, inserted };
}

test('propose_meeting: lấy email từ sổ tay, chọn phòng trống nhỏ nhất đủ chỗ, thiếu email thì hỏi', async () => {
  const { ctx, inserted } = await meetingCtx({ busy: ['alpha@resource'] });
  const args = { title: '[ETL] FIN kẹt', date: '2026-11-01', start_time: '14:00', people: ['chị Thu Hà'], not_invited: ['Dũng: bận họp khách'] };
  const r = await callTool(ctx, 'propose_meeting', args);
  assert.equal(r.drafted, true);
  assert.equal(r.draft, '"[ETL] FIN kẹt" 14:00–14:30 01/11/2026, phòng HQ-3-BETA (7 chỗ), Google Meet, mời: Thu Hà <ha@corp.vn>; không mời: Dũng: bận họp khách');
  assert.equal(inserted.length, 0); // chưa tạo gì
  const missing = await callTool(ctx, 'propose_meeting', { ...args, people: ['Thu Hà', 'Dũng'] });
  assert.deepEqual(missing.missing_emails, ['Dũng']);
  const past = await callTool(ctx, 'propose_meeting', { ...args, date: '2026-10-31', start_time: '08:00' });
  assert.match(past.error, /đã qua/);
  const taken = await callTool(ctx, 'propose_meeting', { ...args, room: 'alpha' });
  assert.match(taken.error, /HQ-3-ALPHA bận/);
});

test('confirm_meeting: chỉ tạo khi người nhờ xác nhận ở tin sau; tạo kèm Meet, phòng, đánh dấu do bot đặt', async () => {
  const { ctx, inserted } = await meetingCtx();
  await callTool(ctx, 'propose_meeting', { title: 'Họp FIN', date: '2026-11-01', start_time: '15:00', duration_minutes: 60, people: ['Thu Hà'], room: 'HQ-3-DELTA', agenda: 'Bàn FIN' });
  assert.match((await callTool(ctx, 'confirm_meeting', {})).error, /chưa xác nhận/);
  // người khác đáp "ok" thì không tính
  const other = { ...ctx, speaker: { uid: '1', name: 'Thu Hà' }, incoming: { id: 'm2' } };
  assert.match((await callTool(other, 'confirm_meeting', {})).error, /Không có bản nháp/);
  const r = await callTool({ ...ctx, incoming: { id: 'm2' } }, 'confirm_meeting', {});
  assert.equal(r.created, true);
  assert.equal(r.meet_link, 'https://meet.google.com/x');
  assert.equal(r.room_status, 'phòng đã nhận');
  const ev = inserted[0];
  assert.equal(ev.start.dateTime, '2026-11-01T15:00:00+07:00');
  assert.equal(ev.end.dateTime, '2026-11-01T16:00:00+07:00');
  assert.deepEqual(ev.attendees.map((a) => a.email), ['ha@corp.vn', 'delta@resource']);
  assert.equal(ev.conferenceData.createRequest.conferenceSolutionKey.type, 'hangoutsMeet');
  assert.equal(ev.extendedProperties.private.etlBot, '2');
  assert.match(ev.description, /theo yêu cầu của Quang/);
  assert.equal(ctx.meetings.size, 0);
  // hủy: chỉ cuộc do bot đặt cho chính người này
  assert.equal((await callTool(ctx, 'cancel_meeting', { event_id: 'ev1' })).cancelled, true);
  assert.equal((await callTool(other, 'cancel_meeting', { event_id: 'ev1' })).cancelled, false);
});

test('phòng họp học từ lịch cũ; vòng đầu buộc gọi công cụ khi nhờ đặt phòng hoặc xác nhận bản nháp', async () => {
  const { roomsFromEvents, parseRoom } = await import('../src/bot/calendar.js');
  assert.deepEqual(parseRoom('HQ-3-DELTA (20)', 'h@r'), { name: 'HQ-3-DELTA', capacity: 20, email: 'h@r' });
  const rooms = roomsFromEvents([
    { attendees: [{ displayName: 'HQ-3-ALPHA (6)', email: 'c@r', resource: true }, { email: 'a@x' }] },
    { attendees: [{ displayName: 'HQ-3-ALPHA (6)', email: 'c@r', resource: true }] },
    { attendees: [{ displayName: 'HQ-3-DELTA (20)', email: 'h@r', resource: true }] },
  ]);
  assert.deepEqual(rooms.map((r) => [r.name, r.uses]), [['HQ-3-ALPHA', 2], ['HQ-3-DELTA', 1]]);
  assert.deepEqual(firstStepTools('đặt phòng họp chiều mai đi em'), { mode: 'ANY' });
  assert.deepEqual(firstStepTools('ok em', { pendingMeeting: true }), { mode: 'ANY', allowedFunctionNames: ['confirm_meeting', 'propose_meeting'] });
  assert.equal(firstStepTools('ok em'), null);
});

test('find_meeting_time: chỉ giờ mọi người và phòng cùng rảnh, bỏ nghỉ trưa và cuối tuần, mỗi ngày tối đa 3 lựa chọn', async () => {
  const { ctx } = await meetingCtx();
  const busy = {
    'ha@corp.vn': [['2026-11-02T08:30:00+07:00', '2026-11-02T12:00:00+07:00']],
    'alpha@resource': [['2026-11-02T00:00:00+07:00', '2026-11-02T23:59:00+07:00']],
  };
  ctx.calendar.freeBusy = async (emails) => new Map(emails.map((e) => [e, { busy: (busy[e] || []).map(([start, end]) => ({ start, end })) }]));
  const r = await callTool(ctx, 'find_meeting_time', { people: ['Thu Hà'], start_date: '2026-11-01', end_date: '2026-11-03' });
  assert.equal(r.headcount, 2);
  assert.deepEqual(r.options, [
    'Thứ Hai 02/11/2026 13:30–14:00 – phòng HQ-3-BETA (7)',
    'Thứ Hai 02/11/2026 14:30–15:00 – phòng HQ-3-BETA (7)',
    'Thứ Hai 02/11/2026 15:30–16:00 – phòng HQ-3-BETA (7)',
    'Thứ Ba 03/11/2026 08:30–09:00 – phòng HQ-3-ALPHA (6)',
    'Thứ Ba 03/11/2026 09:30–10:00 – phòng HQ-3-ALPHA (6)',
    'Thứ Ba 03/11/2026 10:30–11:00 – phòng HQ-3-ALPHA (6)',
  ]);
  assert.match((await callTool(ctx, 'find_meeting_time', { people: ['Dũng'], start_date: '2026-11-02' })).missing_emails[0], /Dũng/);
});

test('tin chỉ có @bot: câu hỏi là các tin người đó vừa gõ ngay trước (sau câu trả lời gần nhất của bot, trong 3 phút)', async () => {
  const { splitQuestion } = await import('../src/bot/triggers.js');
  const t = at('2026-11-02', '00:48');
  const history = [
    { uid: 'quang', ts: t - 600e3, text: 'chuyện cũ' },
    { uid: 'bot', self: true, ts: t - 60e3, text: 'Dạ anh muốn họp với ai ạ?' },
    { uid: 'quang', ts: t - 20e3, text: 'đọc cái anh mới bàn đi, rồi đặt lịch hộ anh' },
    { uid: 'ha', ts: t - 10e3, text: 'em rảnh' },
    { uid: 'quang', ts: t - 5e3, text: 'anh họp với chị thu ha' },
  ];
  assert.equal(splitQuestion({ uid: 'quang', ts: t }, history), 'đọc cái anh mới bàn đi, rồi đặt lịch hộ anh\nanh họp với chị thu ha');
  assert.equal(splitQuestion({ uid: 'quang', ts: t + 400e3 }, history), '');
});

test('find_meeting_time không ra giờ thì nói rõ ai bận lúc nào và tên các cuộc họp của chính người nhờ (chủ lịch)', async () => {
  const { ctx } = await meetingCtx();
  const busy = { 'owner@example.com': [['2026-11-02T14:00:00+07:00', '2026-11-02T17:00:00+07:00']] };
  ctx.calendar.freeBusy = async (emails) => new Map(emails.map((e) => [e, e === 'ha@corp.vn' ? { error: 'notFound' } : { busy: (busy[e] || []).map(([start, end]) => ({ start, end })) }]));
  ctx.calendar.listEvents = async () => [
    { summary: 'Weekly project sync', start: { dateTime: '2026-11-02T14:00:00+07:00' }, end: { dateTime: '2026-11-02T15:30:00+07:00' }, attendees: [{ self: true, responseStatus: 'accepted' }] },
    { summary: 'Bị từ chối', start: { dateTime: '2026-11-02T16:00:00+07:00' }, end: { dateTime: '2026-11-02T16:30:00+07:00' }, attendees: [{ self: true, responseStatus: 'declined' }] },
  ];
  const r = await callTool(ctx, 'find_meeting_time', { people: ['Thu Hà'], start_date: '2026-11-02', earliest: '14:00', duration_minutes: 60 });
  assert.equal(r.options, undefined);
  assert.deepEqual(r.busy, ['Quang bận: 14:00–17:00 ngày 02/11']);
  assert.deepEqual(r.requester_events, ['02/11 14:00–15:30 Weekly project sync']);
  assert.deepEqual(r.blocked_slots, { 'Quang bận': 6 }); // 14:00, 14:30 ... 16:30
  assert.match(r.calendar_not_visible[0], /Thu Hà \(không xem được lịch, không có nghĩa là bận\)/);
});

test('reply: nói "đã soạn bản nháp" mà chưa gọi propose_meeting thì bị bắt làm lại', async () => {
  const { ctx } = await meetingCtx();
  const script = [
    { functionCalls: [], text: 'Em đã soạn bản nháp cuộc họp 14:00, anh xác nhận nhé?' },
    { functionCalls: [{ id: 'c1', name: 'propose_meeting', args: { title: 'Họp', date: '2026-11-01', start_time: '14:00', people: ['Thu Hà'] } }], candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'propose_meeting' } }] } }] },
    { functionCalls: [], text: 'Bản nháp: "Họp" 14:00–14:30, anh xác nhận nhé?' },
  ];
  const calls = [];
  const llm = { model: 'm', ai: { models: { generateContent: async (req) => { calls.push(req); return script.shift(); } } } };
  const text = await reply({ llm, ctx, prompt: 'chiều 2h được không', today: TODAY });
  assert.ok(calls[1].contents.some((c) => /Chưa có bản nháp nào/.test(c.parts?.[0]?.text || '')));
  assert.equal(text, 'Bản nháp: "Họp" 14:00–14:30, anh xác nhận nhé?');
  assert.equal(ctx.meetings.size, 1);
});

test('data_warning_patterns dùng chung định nghĩa với báo cáo và trả kèm kết luận của báo cáo', async () => {
  const byDate = {};
  const warn = new Map();
  for (let i = 0; i < 20; i++) {
    const d = addDays(TODAY, -i);
    const ch = flow(d, '09:00', { SRC: 'CRM_HUB', INTEGRATION_NAME: 'CH', TARGET_DATA: 'prod_dwh.dwb_subcase', JOBID: 5000 + i, FLOWID: 5000 + i });
    byDate[d] = [ch, flow(d, '02:00')];
    const msgs = i === 0 ? ['Type MEMBER_TIER and code M invalid', 'NUMBER - a invalid number format']
      : i >= 10 && i <= 12 ? ['Type MEMBER_TIER and code A invalid'] : i <= 3 ? ['NUMBER - b invalid number format'] : [];
    if (msgs.length) {
      ch.ETL_ERROR_FLAG = 1;
      warn.set(ch.JOBID, msgs.map((m) => ({ ERROR_MESSAGE: m })));
    }
  }
  const data = createData({ loadDay: async (d) => byDate[d] || [], getDetails: async (kind, j) => (kind === 'warning' ? warn.get(j) || [] : []), now: () => NOW });
  const r = await callTool(ctxOf({ data, archive: new Archive(tmp(), { now: () => NOW }) }), 'data_warning_patterns', { source: 'CRM_HUB', start_date: TODAY, end_date: TODAY });
  const by = Object.fromEntries(r.patterns.map((p) => [p.pattern, p.history]));
  assert.equal(by['Type MEMBER_TIER and code … invalid'], 'xuất hiện lại sau 9 ngày vắng (lần cuối 21/10)');
  assert.equal(by['NUMBER - … invalid number format'], 'quen thuộc (lần gần nhất 30/10)');
  assert.deepEqual(r.report_verdict, [
    '🟡 dwb_subcase: cảnh báo dữ liệu xuất hiện lại sau 9 ngày vắng (lần cuối 21/10) – Type MEMBER_TIER and code M invalid',
    'ℹ️ dwb_subcase: 1 dòng theo mẫu quen thuộc',
  ]);
});
