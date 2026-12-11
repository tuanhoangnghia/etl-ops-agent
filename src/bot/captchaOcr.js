// Nhờ Gemini (đa phương thức) đọc mã trong ảnh captcha của hoadondientu.gdt.gov.vn.
// Kết quả chỉ để HIỆN cho người đối chiếu với mắt thường; chưa tự điền vào trang.
import { env } from '../config.js';
import { generate } from './llm.js';

const PROMPT = `Ảnh này là captcha ở hộp thoại đăng nhập của một trang web: một dãy chữ cái và chữ số bị nhiễu (đường kẻ, chấm, méo).
Đọc đúng từng ký tự theo thứ tự từ trái sang phải. Phân biệt chữ hoa/chữ thường như trong ảnh.
Chỉ trả về đúng dãy ký tự, không có khoảng trắng, dấu nháy, giải thích hay định dạng nào khác.
Nếu không đọc được thì trả về đúng một dấu ?.`;

/** Giữ lại chữ và số; chỉ dấu ? (hoặc rỗng) nghĩa là Gemini không đọc được. */
export function cleanCode(text) {
  const s = String(text || '').replace(/[^A-Za-z0-9]/g, '');
  return s || null;
}

/**
 * Gemini đọc captcha từ ảnh PNG. Trả về { code, model, ms }; code = null nếu không đọc được.
 * Ném lỗi khi gọi Gemini lỗi (gọi bên ngoài tự xử lý).
 */
export async function readCaptcha({ llm, png }) {
  const model = env('GDT_CAPTCHA_MODEL', llm.model);
  const t0 = Date.now();
  const res = await generate(llm, {
    model,
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }, { text: PROMPT }] }],
    config: {
      temperature: 0,
      maxOutputTokens: 1024,
      // "suy nghĩ" tính vào maxOutputTokens; chừa ít ngân sách cho Flash soát lại các ký tự dễ nhầm (O/0, l/1...)
      ...(model.includes('flash') ? { thinkingConfig: { thinkingBudget: 512 } } : {}),
      abortSignal: AbortSignal.timeout(30_000),
    },
  }, { purpose: 'captcha' });
  return { code: cleanCode(res.text), model, ms: Date.now() - t0 };
}
