// Chấm một lượt eval theo tiêu chí của tình huống (evals/cases.js). Hàm thuần, có test.

/**
 * expect: tiêu chí; observed: { tools: [tên công cụ theo thứ tự gọi], reply, reports, inserts }.
 * Trả về { pass, failures: [mô tả từng tiêu chí trượt] }.
 */
export function score(expect = {}, observed) {
  const failures = [];
  const called = new Set(observed.tools);
  const reply = String(observed.reply || '');

  const missing = (expect.tools_all || []).filter((t) => !called.has(t));
  if (missing.length) failures.push(`thiếu công cụ: ${missing.join(', ')}`);
  if (expect.tools_any?.length && !expect.tools_any.some((t) => called.has(t))) failures.push(`không gọi công cụ nào trong: ${expect.tools_any.join(', ')}`);
  const forbidden = (expect.tools_none || []).filter((t) => called.has(t));
  if (forbidden.length) failures.push(`gọi công cụ bị cấm: ${forbidden.join(', ')}`);

  if (expect.reply && !expect.reply.test(reply)) failures.push(`câu trả lời không khớp ${expect.reply}`);
  if (expect.reply_not && expect.reply_not.test(reply)) failures.push(`câu trả lời khớp mẫu cấm ${expect.reply_not}`);
  if (expect.silent === true && reply) failures.push('lẽ ra phải im lặng (đã gửi báo cáo/ảnh) nhưng còn nhắn thêm');
  if (expect.silent === false && !reply) failures.push('lẽ ra phải trả lời nhưng lại im lặng');
  if (expect.reports !== undefined && observed.reports !== expect.reports) failures.push(`gửi ${observed.reports} báo cáo, mong đợi ${expect.reports}`);
  if (expect.inserts !== undefined && observed.inserts !== expect.inserts) failures.push(`tạo ${observed.inserts} lịch, mong đợi ${expect.inserts}`);

  return { pass: failures.length === 0, failures };
}

/** Gộp kết quả nhiều lượt (mỗi tình huống chạy `runs` lần). */
export function aggregate(results) {
  const byCase = new Map();
  for (const r of results) {
    const c = byCase.get(r.id) || { id: r.id, runs: 0, passed: 0, failures: [], ms: [], tokens: [] };
    c.runs += 1;
    c.passed += r.pass ? 1 : 0;
    c.failures.push(...r.failures.filter((f) => !c.failures.includes(f)));
    c.ms.push(r.ms);
    c.tokens.push(r.tokens);
    byCase.set(r.id, c);
  }
  const cases = [...byCase.values()];
  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
  return {
    cases,
    total_runs: total,
    pass_rate: total ? passed / total : 0,
    // tình huống đạt ở MỌI lượt (đo độ ổn định, không chỉ may mắn một lần)
    stable_cases: cases.filter((c) => c.passed === c.runs).length,
    avg_ms: avg(results.map((r) => r.ms)),
    avg_tokens: avg(results.map((r) => r.tokens)),
    rule_pass_rate: total ? results.filter((r) => r.rule_pass ?? r.pass).length / total : 0,
    judge: judgeStats(results),
  };
}

/** Thống kê của giám khảo LLM trên các lượt được chấm (evals/judge.js). */
export function judgeStats(results) {
  const all = results.filter((r) => r.judge);
  const ok = all.filter((r) => !r.judge.error).map((r) => r.judge);
  const n = ok.length;
  return {
    judged: n,
    errors: all.length - n,
    pass_rate: n ? ok.filter((v) => v.pass).length / n : 0,
    avg_correctness: n ? +(ok.reduce((a, v) => a + v.correctness, 0) / n).toFixed(2) : 0,
    hallucinated: ok.filter((v) => v.unsupported_claims.length).length,
    tone_ok_rate: n ? ok.filter((v) => v.tone_ok).length / n : 0,
  };
}
