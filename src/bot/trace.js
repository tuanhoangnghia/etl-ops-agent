// Trace từng lượt trả lời của agent: mỗi lượt một dòng JSONL ở <dir>/traces/YYYY-MM-DD.jsonl (ngày giờ VN).
// Ghi: luật định tuyến, từng lần gọi model (độ trễ, token, số lần thử lại), từng công cụ (tham số, thời gian, lỗi,
// độ dài kết quả) và kết cục. KHÔNG ghi nội dung kết quả công cụ; câu hỏi/câu trả lời cắt ngắn (đã có trong nhật ký).
import fs from 'node:fs';
import path from 'node:path';
import { vnDateString, addDays } from '../time.js';

const TEXT_MAX = 500;
const cut = (s) => (s == null ? s : String(s).slice(0, TEXT_MAX));

/** Turn rỗng: dùng khi không cần trace (test, script). */
export const NO_TRACE = { llm() {}, tool() {}, set() {}, end() { return null; } };

class Turn {
  constructor(sink, meta, now) {
    this.sink = sink;
    this.now = now;
    this.t0 = now();
    this.rec = { id: `t${this.t0.toString(36)}${Math.random().toString(36).slice(2, 6)}`, ts: this.t0, ...meta, input: cut(meta.input), llm: [], tools: [] };
    this.done = false;
  }

  llm(entry) {
    this.rec.llm.push(entry);
  }

  tool(entry) {
    this.rec.tools.push(entry);
  }

  set(key, value) {
    this.rec[key] = value;
  }

  /** Chốt lượt: tính tổng và ghi ra đĩa. Gọi nhiều lần thì chỉ lần đầu có hiệu lực. */
  end(extra = {}) {
    if (this.done) return this.rec;
    this.done = true;
    const r = Object.assign(this.rec, extra, { reply: cut(extra.reply ?? this.rec.reply) });
    r.ms = this.now() - this.t0;
    r.steps = r.llm.length;
    r.retries = r.llm.reduce((n, x) => n + (x.retries || 0), 0);
    r.tokens = r.llm.reduce((t, x) => {
      for (const [k, v] of Object.entries(x.usage || {})) t[k] = (t[k] || 0) + v;
      return t;
    }, {});
    this.sink(r);
    return r;
  }
}

export class Tracer {
  constructor(dir, { now = () => Date.now(), retentionDays = 30 } = {}) {
    this.dir = path.join(dir, 'traces');
    this.now = now;
    this.retentionDays = retentionDays;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** meta: { kind, conv, speaker, input, rule, model } */
  start(meta = {}) {
    return new Turn((rec) => this.write(rec), meta, this.now);
  }

  write(rec) {
    try {
      fs.appendFileSync(path.join(this.dir, `${vnDateString(new Date(rec.ts))}.jsonl`), `${JSON.stringify(rec)}\n`);
    } catch (err) {
      console.log('Không ghi được trace:', err.message); // trace hỏng không được làm hỏng câu trả lời
    }
  }

  /** Các lượt trong n ngày gần nhất (tính cả hôm nay). */
  read(days = 7) {
    const today = vnDateString(new Date(this.now()));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const file = path.join(this.dir, `${addDays(today, -i)}.jsonl`);
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line));
        } catch { /* dòng hỏng (máy tắt giữa chừng): bỏ qua */ }
      }
    }
    return out;
  }

  prune() {
    const oldest = addDays(vnDateString(new Date(this.now())), -this.retentionDays);
    for (const f of fs.readdirSync(this.dir)) {
      if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < oldest) fs.rmSync(path.join(this.dir, f));
    }
  }
}

/** Tracer giữ các lượt trong bộ nhớ (eval, test): { start(meta), records }. */
export function memoryTracer(now = () => Date.now()) {
  const records = [];
  return { records, start: (meta = {}) => new Turn((rec) => records.push(rec), meta, now) };
}

const quantile =(sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
const countBy = (items) => items.reduce((m, k) => ((m[k] = (m[k] || 0) + 1), m), {});

/** Bảng thống kê dạng chữ (dùng cho scripts/trace-stats.js và tin tổng kết tuần gửi admin). */
export function formatSummary(s, title) {
  const top = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || '-';
  const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
  return `${title}
Lượt trả lời: ${s.turns} (${top(s.outcomes)})
Độ trễ: p50 ${sec(s.latency_ms.p50)} · p95 ${sec(s.latency_ms.p95)} · max ${sec(s.latency_ms.max)}
Token: ${s.tokens.total} tổng · ${s.tokens.per_turn}/lượt · ${s.steps_per_turn} lần gọi model/lượt
Gemini: ${s.llm_retries} lần thử lại · ${s.llm_errors} lượt có lỗi
Luật định tuyến: ${top(s.routes)}
Công cụ: ${top(s.tool_calls)}
Công cụ báo lỗi: ${top(s.tool_errors)}`;
}

/** Thống kê một tập lượt: độ trễ, token, công cụ, luật định tuyến, tỉ lệ lỗi. */
export function summarize(records) {
  const turns = records.filter((r) => r.kind === 'reply');
  const ms = turns.map((r) => r.ms).sort((a, b) => a - b);
  const tokens = turns.map((r) => r.tokens?.total || 0);
  const tools = turns.flatMap((r) => r.tools);
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  return {
    turns: turns.length,
    outcomes: countBy(turns.map((r) => r.outcome || 'unknown')),
    latency_ms: { p50: quantile(ms, 0.5), p95: quantile(ms, 0.95), max: ms.at(-1) || 0 },
    tokens: { total: sum(tokens), per_turn: turns.length ? Math.round(sum(tokens) / turns.length) : 0 },
    steps_per_turn: turns.length ? +(sum(turns.map((r) => r.steps)) / turns.length).toFixed(2) : 0,
    llm_retries: sum(turns.map((r) => r.retries || 0)),
    llm_errors: turns.filter((r) => r.llm.some((x) => x.error)).length,
    tool_calls: countBy(tools.map((t) => t.name)),
    tool_errors: countBy(tools.filter((t) => t.error).map((t) => t.name)),
    routes: countBy(turns.map((r) => r.rule || 'free')),
  };
}
