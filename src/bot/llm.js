// Lớp gọi Gemini dùng chung cho bot: thử lại khi lỗi tạm thời (429/5xx, mạng) và ghi độ trễ + token vào trace.
// Không thử lại khi hết thời gian chờ (abortSignal): người hỏi đã chờ đủ lâu, trả lời lỗi ngay còn hơn.

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_MESSAGE = /\b(429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed/i;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lỗi tạm thời, gọi lại có thể thành công. */
export function isRetryable(err) {
  if (!err || err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  const status = Number(err.status ?? err.code ?? err.response?.status);
  if (RETRY_STATUS.has(status)) return true;
  return RETRY_MESSAGE.test(String(err.message || ''));
}

/** Chạy fn, lỗi tạm thời thì đợi theo cấp số nhân có jitter rồi thử lại (tối đa `retries` lần). */
export async function withRetry(fn, { retries = 3, baseMs = 1000, maxMs = 15_000, sleep = defaultSleep, onRetry, random = Math.random } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      const delay = Math.round(Math.min(maxMs, baseMs * 2 ** attempt) * (0.5 + random() / 2));
      onRetry?.(err, attempt + 1, delay);
      await sleep(delay);
    }
  }
}

/** Token của một lần gọi (usageMetadata của Gemini). */
export function usageOf(res) {
  const u = res?.usageMetadata || {};
  return {
    input: u.promptTokenCount || 0,
    output: u.candidatesTokenCount || 0,
    thinking: u.thoughtsTokenCount || 0,
    cached: u.cachedContentTokenCount || 0,
    total: u.totalTokenCount || 0,
  };
}

/**
 * generateContent có thử lại và ghi trace.
 * llm = { ai, model, sleep? }; trace = Turn của trace.js (hoặc bỏ trống); purpose = 'reply' | 'digest' | 'facts' | 'captcha'.
 */
export async function generate(llm, request, { trace, purpose = 'reply', step } = {}) {
  const t0 = Date.now();
  let retries = 0;
  const entry = { purpose, step, model: request.model };
  try {
    const res = await withRetry(() => llm.ai.models.generateContent(request), {
      sleep: llm.sleep,
      onRetry: (err, n, delay) => {
        retries = n;
        console.log(`  Gemini lỗi tạm thời (${String(err.message).slice(0, 120)}), thử lại lần ${n} sau ${delay}ms`);
      },
    });
    trace?.llm({ ...entry, ms: Date.now() - t0, retries, usage: usageOf(res), finish: res.candidates?.[0]?.finishReason || null });
    return res;
  } catch (err) {
    trace?.llm({ ...entry, ms: Date.now() - t0, retries, error: String(err.message || err).slice(0, 300) });
    throw err;
  }
}
