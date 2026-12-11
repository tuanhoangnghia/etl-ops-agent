// Chạy bộ eval của agent với Gemini thật (Vertex AI) trên dữ liệu tổng hợp; không đụng tới portal hay Zalo.
// Dùng:  node --env-file=.env evals/run.js [--runs=3] [--only=report_day,error_cause] [--concurrency=4] [--min=0.85]
//   Cần GOOGLE_CLOUD_PROJECT (và quyền gọi Vertex AI); BOT_MODEL/GEMINI_MODEL để đổi model.
//   --runs: chạy mỗi tình huống nhiều lần để đo độ ổn định; --min: thoát mã 1 nếu tỉ lệ đạt thấp hơn (dùng cho CI).
//   Kết quả chi tiết (kèm trace từng lượt) ghi ở evals/results/<thời điểm>.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLlm, reply } from '../src/bot/agent.js';
import { prepareTurn } from '../src/bot/turn.js';
import { pendingDraft } from '../src/bot/tools/meeting.js';
import { memoryTracer } from '../src/bot/trace.js';
import { CASES } from './cases.js';
import { createWorld, CONV, NOW, TODAY, PEOPLE } from './world.js';
import { score, aggregate } from './score.js';

/** Chạy một tình huống trong một thế giới mới, trả về kết quả đã chấm (kèm trace). */
export async function runCase(c, { llm }) {
  const world = createWorld();
  try {
    if (c.setup) await c.setup(world);
    // tác dụng phụ của bước dựng sẵn không tính vào kết quả
    for (const list of Object.values(world.effects)) list.length = 0;

    const asker = PEOPLE[c.as || 'quang'];
    const rec = { id: `q-${c.id}`, ts: NOW, uid: asker.uid, name: asker.name, text: c.prompt };
    world.archive.append(CONV.key, rec);
    const history = world.archive.recent(CONV.key, NOW - 48 * 3600e3).filter((m) => m.id !== rec.id);
    const pending = pendingDraft(world.meetings, CONV.key, rec.uid, NOW);
    const { incoming, prompt, rule, calling } = prepareTurn({ rec, history, nowMs: NOW, today: TODAY, conv: CONV, archive: world.archive, profiles: world.profiles, pending });
    const ctx = world.ctxFor({ uid: asker.uid, name: asker.name }, incoming);

    const tracer = memoryTracer();
    const trace = tracer.start({ kind: 'eval', case: c.id, input: incoming.text, rule, model: llm.model });
    let text = '';
    let error = null;
    try {
      text = await reply({ llm, ctx, prompt, today: TODAY, firstStep: calling, trace });
    } catch (err) {
      error = String(err.message || err);
    }
    const t = trace.end({ reply: text, ...(error ? { outcome: 'error', error } : {}) });
    const observed = {
      tools: (ctx.toolCalls || []).map((x) => x.name),
      reply: text,
      reports: world.effects.reports.length,
      inserts: world.effects.inserts.length,
    };
    const verdict = error ? { pass: false, failures: [`lỗi khi chạy: ${error}`] } : score(c.expect, observed);
    return { id: c.id, ...verdict, rule, observed, ms: t.ms, tokens: t.tokens.total || 0, steps: t.steps, trace: t };
  } finally {
    world.cleanup();
  }
}

/** Chạy danh sách việc với số luồng song song giới hạn, giữ thứ tự kết quả. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const pct = (x) => `${(x * 100).toFixed(0)}%`;

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
  const runs = Math.max(1, Number(opt('runs', 1)));
  const only = opt('only', '') ? new Set(opt('only').split(',')) : null;
  const cases = CASES.filter((c) => !only || only.has(c.id));
  const llm = createLlm();

  console.log(`Eval ${cases.length} tình huống × ${runs} lượt, model ${llm.model}\n`);
  const jobs = cases.flatMap((c) => Array.from({ length: runs }, () => c));
  const results = await pool(jobs, Number(opt('concurrency', 4)), async (c) => {
    const r = await runCase(c, { llm });
    console.log(`${r.pass ? '✅' : '❌'} ${c.id.padEnd(22)} ${String(r.ms).padStart(6)}ms ${String(r.tokens).padStart(6)} tok  [${r.rule}] ${r.observed.tools.join(' → ') || '(không gọi công cụ)'}${r.pass ? '' : `\n     ${r.failures.join('\n     ')}\n     trả lời: ${JSON.stringify(r.observed.reply.slice(0, 200))}`}`);
    return r;
  });

  const summary = aggregate(results);
  console.log('\nTình huống              đạt');
  for (const c of summary.cases) console.log(`${c.id.padEnd(24)}${c.passed}/${c.runs}`);
  console.log(`\nTỉ lệ đạt: ${pct(summary.pass_rate)} (${results.filter((r) => r.pass).length}/${summary.total_runs} lượt) · ổn định: ${summary.stable_cases}/${summary.cases.length} tình huống · trung bình ${summary.avg_ms}ms, ${summary.avg_tokens} token/lượt`);

  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
  fs.writeFileSync(file, JSON.stringify({ model: llm.model, runs, summary, results }, null, 2));
  console.log(`Chi tiết: ${path.relative(process.cwd(), file)}`);

  const min = opt('min');
  if (min !== undefined && summary.pass_rate < Number(min)) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
