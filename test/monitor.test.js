import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, createMonitor } from '../src/bot/monitor.js';
import { createHeartbeat, timeSeriesBody, METRICS } from '../src/bot/health.js';

const NOW = Date.parse('2026-12-09T03:00:00Z'); // thứ Tư 10:00 VN
const MIN = 60e3;
const HOUR = 3600e3;
const turn = (over = {}) => ({ kind: 'reply', ts: NOW - 5 * MIN, ms: 3000, outcome: 'answer', llm: [{}], tools: [], tokens: { total: 20000 }, steps: 1, ...over });
const many = (n, over) => Array.from({ length: n }, () => turn(over));
const keys = (records) => evaluate(records, NOW).map((f) => f.key);
const past7 = (perDay) => Array.from({ length: 7 }, (_, d) => many(10, { ts: NOW - (d + 1.5) * 864e5, tokens: { total: perDay / 10 } })).flat();

test('monitor: lượt bình thường không báo gì', () => {
  assert.deepEqual(keys(many(30)), []);
});

test('monitor: Gemini lỗi ≥20% trong 1 giờ thì báo; dưới 3 lượt hoặc ngoài cửa sổ thì không', () => {
  assert.deepEqual(keys([...many(3, { llm: [{ error: '503' }] }), ...many(7)]), ['llm_errors']);
  assert.deepEqual(keys(many(2, { llm: [{ error: '503' }] })), []);
  assert.deepEqual(keys([...many(5, { llm: [{ error: '503' }], ts: NOW - 2 * HOUR }), ...many(5)]), []);
});

test('monitor: p95 độ trễ > 30s (từ 5 lượt) thì báo', () => {
  assert.deepEqual(keys(many(6, { ms: 45_000 })), ['latency']);
  assert.deepEqual(keys(many(4, { ms: 45_000 })), []);
});

test('monitor: ≥10% fallback/max_steps/error trong 24 giờ (từ 10 lượt) thì báo', () => {
  const at = NOW - 10 * HOUR;
  assert.deepEqual(keys([...many(2, { outcome: 'fallback', ts: at }), ...many(8, { ts: at })]), ['bad_outcomes']);
  assert.deepEqual(keys([...many(1, { outcome: 'max_steps' }), ...many(19)]), []);
});

test('monitor: token 24h > max(2× trung bình 7 ngày trước, 500k) thì báo', () => {
  assert.deepEqual(keys([...past7(200_000), ...many(30, { tokens: { total: 20_000 } })]), ['tokens']); // 600k > 400k, > 500k
  assert.deepEqual(keys([...past7(200_000), ...many(20, { tokens: { total: 20_000 } })]), []); // 400k < 500k
  assert.deepEqual(keys([...past7(400_000), ...many(30, { tokens: { total: 20_000 } })]), []); // 600k < 800k
});

function setup(records, start = NOW) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-'));
  const sent = [];
  let now = start;
  const tracer = { read: () => records.filter((r) => r.ts <= now) };
  const make = () => createMonitor({ tracer, notify: async (t) => sent.push(t), stateFile: path.join(dir, 'monitor-state.json'), now: () => now, log() {} });
  return { sent, make, at: (t) => (now = t), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('monitor: báo một lần, nhắc lại sau 6 giờ, báo "đã ổn lại" khi hết; nhớ qua restart', async () => {
  const records = many(6, { ms: 45_000 });
  const m = setup(records);
  try {
    await m.make().tick();
    assert.equal(m.sent.length, 1);
    assert.match(m.sent[0], /TRẢ LỜI CHẬM/);
    m.at(NOW + 30 * MIN);
    records.forEach((r) => (r.ts = NOW + 25 * MIN));
    await m.make().tick(); // bot khởi động lại: không báo trùng
    assert.equal(m.sent.length, 1);
    m.at(NOW + 6 * HOUR + MIN);
    records.forEach((r) => (r.ts = NOW + 6 * HOUR));
    await m.make().tick();
    assert.equal(m.sent.length, 2);
    assert.match(m.sent[1], /Vẫn còn từ 10:00 09\/12/);
    records.length = 0;
    await m.make().tick();
    assert.equal(m.sent.length, 3);
    assert.match(m.sent[2], /ĐÃ ỔN LẠI: Trả lời chậm/);
    await m.make().tick();
    assert.equal(m.sent.length, 3);
  } finally {
    m.cleanup();
  }
});

test('monitor: tổng kết tuần sáng thứ Hai từ 08:30, mỗi tuần một lần', async () => {
  const mon = Date.parse('2026-12-14T01:00:00Z'); // thứ Hai 08:00 VN
  const m = setup(many(4, { ts: mon - 864e5 }), mon);
  try {
    await m.make().tick();
    assert.equal(m.sent.length, 0, 'chưa tới 08:30');
    m.at(mon + 31 * MIN);
    await m.make().tick();
    assert.equal(m.sent.length, 1);
    assert.match(m.sent[0], /TỔNG KẾT 7 NGÀY\nLượt trả lời: 4 \(answer 4\)/);
    m.at(mon + 5 * HOUR);
    await m.make().tick();
    assert.equal(m.sent.length, 1);
  } finally {
    m.cleanup();
  }
});

test('heartbeat: gửi heartbeat + trạng thái Zalo, token lấy một lần, lỗi không ném ra', async () => {
  const calls = [];
  let fail = false;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('metadata')) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    if (fail) return { ok: false, status: 503, text: async () => 'down' };
    return { ok: true };
  };
  const logs = [];
  let zalo = true;
  const hb = createHeartbeat({ project: 'p1', state: () => ({ zaloConnected: zalo }), fetchImpl, now: () => NOW, log: (...a) => logs.push(a.join(' ')) });
  assert.equal(await hb.beat(), true);
  zalo = false;
  assert.equal(await hb.beat(), true);
  assert.equal(calls.filter((c) => c.url.includes('metadata')).length, 1);
  const posts = calls.filter((c) => c.url.includes('monitoring'));
  assert.equal(posts[0].url, 'https://monitoring.googleapis.com/v3/projects/p1/timeSeries');
  assert.equal(posts[0].opts.headers.Authorization, 'Bearer tok');
  const last = JSON.parse(posts[1].opts.body).timeSeries;
  assert.deepEqual(last.map((s) => [s.metric.type, s.points[0].value.int64Value]), [[METRICS.heartbeat, '1'], [METRICS.zalo, '0']]);
  fail = true;
  assert.equal(await hb.beat(), false);
  assert.equal(await hb.beat(), false);
  assert.equal(logs.length, 1, 'lỗi chỉ ghi log mỗi giờ một lần');
});

test('heartbeat: thân request đúng định dạng Cloud Monitoring', () => {
  const b = timeSeriesBody('p1', { zaloConnected: true }, NOW);
  assert.deepEqual(b.timeSeries[0].resource, { type: 'global', labels: { project_id: 'p1' } });
  assert.equal(b.timeSeries[0].points[0].interval.endTime, '2026-12-09T03:00:00.000Z');
});
