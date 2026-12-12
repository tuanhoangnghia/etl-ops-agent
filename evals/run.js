// Chạy bộ eval của agent với Gemini thật (Vertex AI) trên dữ liệu tổng hợp; không đụng tới portal hay Zalo.
// Dùng:  node --env-file=.env evals/run.js [--runs=3] [--only=report_day,error_cause] [--concurrency=4] [--min=0.85] [--no-judge]
//        node --env-file=.env evals/run.js --calibrate      kiểm chứng giám khảo trên các câu trả lời đã biết đúng/sai
//   Cần GOOGLE_CLOUD_PROJECT (và quyền gọi Vertex AI); BOT_MODEL/GEMINI_MODEL để đổi model của agent,
//   EVAL_JUDGE_MODEL/EVAL_JUDGE_LOCATION để đổi giám khảo (mặc định gemini-3.1-pro-preview ở global).
//   Mỗi lượt được chấm 2 lớp: luật (evals/score.js: hành vi, công cụ, tác dụng phụ) và giám khảo LLM (evals/judge.js:
//   độ đúng so với đáp án tham chiếu, khẳng định vô căn cứ) cho tình huống có câu trả lời bằng chữ. Đạt = qua cả hai.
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
import { createJudge, judge, CALIBRATION, calibrationEvidence } from './judge.js';

/** Chạy một tình huống trong một thế giới mới, trả về kết quả đã chấm (kèm trace). */
export async function runCase(c, { llm, judgeLlm = null }) {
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
    const rules = error ? { pass: false, failures: [`lỗi khi chạy: ${error}`] } : score(c.expect, observed);
    let verdict = null;
    if (judgeLlm && c.judge && !error) {
      try {
        verdict = await judge(judgeLlm, { question: c.prompt, asker: asker.name, today: `${TODAY} (thứ Sáu), 10:00`, reference: c.judge, toolCalls: ctx.toolCalls || [], reply: text });
      } catch (err) {
        verdict = { error: String(err.message || err).slice(0, 300) };
      }
    }
    const failures = [...rules.failures];
    if (verdict && !verdict.error && !verdict.pass) {
      if (verdict.correctness < 4) failures.push(`giám khảo: độ đúng ${verdict.correctness}/5 (${verdict.reasoning.slice(0, 200)})`);
      for (const claim of verdict.unsupported_claims) failures.push(`giám khảo: khẳng định vô căn cứ: ${claim}`);
    }
    // giám khảo lỗi (mạng, định dạng) thì không tính là trượt, chỉ ghi lại để biết lượt đó chưa được chấm
    const pass = rules.pass && (!verdict || !!verdict.error || verdict.pass);
    return { id: c.id, pass, rule_pass: rules.pass, judge: verdict, failures, rule, observed, ms: t.ms, tokens: t.tokens.total || 0, steps: t.steps, trace: t };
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

/** Kiểm chứng giám khảo: chấm các câu trả lời viết tay đã biết nên đạt hay trượt, in mức khớp nhãn. */
async function calibrate(judgeLlm) {
  console.log(`Hiệu chỉnh giám khảo ${judgeLlm.model}: ${CALIBRATION.length} câu trả lời đã gán nhãn\n`);
  const byId = new Map(CASES.map((c) => [c.id, c]));
  let agree = 0;
  for (const item of CALIBRATION) {
    const c = byId.get(item.case);
    const v = await judge(judgeLlm, { question: c.prompt, asker: 'Quang', today: `${TODAY} (thứ Sáu), 10:00`, reference: c.judge, toolCalls: await calibrationEvidence(item), reply: item.reply });
    const ok = v.pass === item.expect;
    agree += ok ? 1 : 0;
    console.log(`${ok ? '✅' : '❌'} ${item.id.padEnd(20)} nhãn ${item.expect ? 'đạt ' : 'trượt'} · giám khảo ${v.pass ? 'đạt ' : 'trượt'} (đúng ${v.correctness}/5${v.unsupported_claims.length ? `, vô căn cứ: ${v.unsupported_claims.join('; ')}` : ''})`);
  }
  console.log(`\nGiám khảo khớp nhãn: ${agree}/${CALIBRATION.length}`);
  return agree === CALIBRATION.length;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
  const runs = Math.max(1, Number(opt('runs', 1)));
  const only = opt('only', '') ? new Set(opt('only').split(',')) : null;
  const cases = CASES.filter((c) => !only || only.has(c.id));
  const llm = createLlm();
  const judgeLlm = args.includes('--no-judge') ? null : createJudge();
  if (args.includes('--calibrate')) {
    if (!judgeLlm) throw new Error('--calibrate cần giám khảo (bỏ --no-judge)');
    process.exit((await calibrate(judgeLlm)) ? 0 : 1);
  }

  console.log(`Eval ${cases.length} tình huống × ${runs} lượt, model ${llm.model}${judgeLlm ? `, giám khảo ${judgeLlm.model}` : ', không có giám khảo'}\n`);
  const jobs = cases.flatMap((c) => Array.from({ length: runs }, () => c));
  const results = await pool(jobs, Number(opt('concurrency', 4)), async (c) => {
    const r = await runCase(c, { llm, judgeLlm });
    const j = !r.judge ? '     ' : r.judge.error ? ' ⚖ ? ' : ` ⚖ ${r.judge.correctness}/5`;
    console.log(`${r.pass ? '✅' : '❌'} ${c.id.padEnd(22)} ${String(r.ms).padStart(6)}ms ${String(r.tokens).padStart(6)} tok${j}  [${r.rule}] ${r.observed.tools.join(' → ') || '(không gọi công cụ)'}${r.pass ? '' : `\n     ${r.failures.join('\n     ')}\n     trả lời: ${JSON.stringify(r.observed.reply.slice(0, 200))}`}`);
    return r;
  });

  const summary = aggregate(results);
  console.log('\nTình huống              đạt');
  for (const c of summary.cases) console.log(`${c.id.padEnd(24)}${c.passed}/${c.runs}`);
  console.log(`\nTỉ lệ đạt: ${pct(summary.pass_rate)} (${results.filter((r) => r.pass).length}/${summary.total_runs} lượt) · ổn định: ${summary.stable_cases}/${summary.cases.length} tình huống · trung bình ${summary.avg_ms}ms, ${summary.avg_tokens} token/lượt`);
  console.log(`Luật: ${pct(summary.rule_pass_rate)} đạt`);
  const jd = summary.judge;
  if (jd.judged) console.log(`Giám khảo (${judgeLlm.model}): ${jd.judged} lượt được chấm · ${pct(jd.pass_rate)} đạt · độ đúng trung bình ${jd.avg_correctness}/5 · ${jd.hallucinated} lượt có khẳng định vô căn cứ · giọng văn ổn ${pct(jd.tone_ok_rate)}${jd.errors ? ` · ${jd.errors} lượt giám khảo lỗi` : ''}`);

  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
  fs.writeFileSync(file, JSON.stringify({ model: llm.model, judge_model: judgeLlm?.model || null, runs, summary, results }, null, 2));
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
