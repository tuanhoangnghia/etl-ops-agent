import { GoogleGenAI } from '@google/genai';
import { env } from './config.js';
import { withRetry } from './bot/llm.js';

const SYSTEM = `Bạn là kỹ sư vận hành hệ thống kho dữ liệu (Oracle DWH, các luồng ETL) của doanh nghiệp.
Bạn nhận danh sách lỗi/cảnh báo đã được hệ thống luật xác định và đã được liệt kê trong tin nhắn. KHÔNG nhắc lại danh sách,
KHÔNG thêm, bớt hay đổi mức độ của phát hiện nào.
Viết TỐI ĐA 2 câu tiếng Việt: nguyên nhân chung khả dĩ và việc cần làm (ai cần làm gì).
Ví dụ: ORA-01654/ORA-01653 = tablespace đầy, cần DBA mở rộng rồi chạy lại; ORA-00257 = đầy vùng archive log; ORA-00060 = deadlock, thường tự hết khi chạy lại;
nhiều tab cùng không chạy = nghi bộ lập lịch ETL hoặc kết nối nguồn bị dừng.
unresolvedSince (nếu có) là ngày lỗi bắt đầu và đến nay vẫn chưa khắc phục.
"NUMBER - X invalid number format" nghĩa là giá trị X trong dữ liệu nguồn không phải số; "Type T and code C invalid" nghĩa là mã C chưa có trong danh mục T.
Viết văn bản thuần (plain text) một đoạn: không Markdown, không dấu *, không gạch đầu dòng, không xuống dòng.
Viết hoa đầu câu và giữ nguyên chữ hoa của mã lỗi, tên tab, tên bảng, tên tablespace (ví dụ ORA-01654, DATA_IDX, CRM_HUB). Không bịa số liệu.`;

// Dữ liệu gửi cho AI đã rút gọn; ERROR_KEY (có thể là mã khách hàng) không bao giờ được đưa vào.
export function compact(findings) {
  return findings.map((f) => ({
    level: f.level,
    type: f.type,
    source: f.src,
    flow: f.flow,
    what: f.what,
    occurrences: f.occurrences,
    ...(f.since ? { unresolvedSince: f.since } : {}),
    messages: (f.details || []).slice(0, 5).map((d) => ({ message: d.message.slice(0, 300), count: d.count })),
  }));
}

// Zalo không hiển thị Markdown; làm sạch phòng khi model vẫn chèn vào.
export function toPlain(text) {
  return String(text || '')
    .replace(/[*`#>]+/g, '')
    .replace(/^\s*(\d+[.)]|[-•])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Chỉ gọi khi có lỗi hoặc mục cần xem; ngày ổn không cần AI. */
export async function summarize(findings) {
  const relevant = findings.filter((f) => f.level === 'error' || f.level === 'warn');
  if (!relevant.length) return null;
  const project = env('GOOGLE_CLOUD_PROJECT');
  if (!project) return null;
  const ai = new GoogleGenAI({ vertexai: true, project, location: env('GOOGLE_CLOUD_LOCATION', 'asia-southeast1') });
  const model = env('GEMINI_MODEL', 'gemini-3.5-flash');
  const res = await withRetry(() => ai.models.generateContent({
    model,
    contents: JSON.stringify(compact(relevant)),
    config: {
      systemInstruction: SYSTEM,
      temperature: 0.2,
      maxOutputTokens: 400,
      // token "suy nghĩ" tính vào maxOutputTokens và làm cụt câu trả lời; tóm tắt ngắn không cần thinking
      ...(model.includes('flash') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      abortSignal: AbortSignal.timeout(30_000),
    },
  }));
  // Không gửi câu dở dang vào nhóm.
  if (res.candidates?.[0]?.finishReason !== 'STOP') return null;
  const text = toPlain(res.text);
  return text || null;
}
