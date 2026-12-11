import { tool } from './common.js';

const SENT_NOTE = 'Ảnh captcha kèm dòng chú thích (có mã do Gemini đọc) đã hiện trong cuộc trò chuyện. Trả lời đúng [IM_LANG], trừ khi người hỏi còn hỏi thêm điều khác.';

/** Một dòng dưới ảnh: mã Gemini đọc được, để người đối chiếu với mắt thường. */
export function captionFor(read) {
  if (read?.code) return `Gemini đọc: ${read.code}`;
  return read?.error ? `Gemini không đọc được captcha (${read.error}).` : 'Gemini không đọc được mã trong ảnh.';
}

export const getGdtCaptcha = tool(
  'get_gdt_captcha',
  'Lấy ảnh CAPTCHA ở hộp thoại Đăng nhập của trang hóa đơn điện tử hoadondientu.gdt.gov.vn: mở trang, bấm "Đăng nhập", chụp ảnh captcha, nhờ Gemini đọc mã rồi GỬI ẢNH kèm một dòng chú thích "Gemini đọc: <mã>" vào cuộc trò chuyện. Dùng khi được nhờ "lấy captcha", "cho xem captcha", "captcha hóa đơn điện tử". Công cụ tự đọc và tự gửi; em không tự đọc hay đoán mã trong ảnh.',
  {},
  [],
  async (ctx) => {
    if (!ctx.gdt || !ctx.sendImage) return { sent: false, error: 'Tính năng lấy captcha chưa bật ở bot này.' };
    let shot;
    try {
      shot = await ctx.gdt.loginCaptcha();
    } catch (err) {
      return { sent: false, error: `Không lấy được captcha từ trang hóa đơn điện tử: ${String(err.message).split('\n')[0].slice(0, 200)}` };
    }
    let read = null;
    try {
      read = ctx.readCaptcha ? await ctx.readCaptcha(shot.png) : null;
    } catch (err) {
      console.log('  Gemini đọc captcha lỗi:', String(err.message).split('\n')[0].slice(0, 200));
      read = { error: 'lỗi khi gọi Gemini' };
    }
    if (read?.code) console.log(`  Gemini đọc captcha: ${read.code} (${read.model}, ${read.ms}ms)`);
    await ctx.sendImage(shot, captionFor(read));
    ctx.reportsSent = (ctx.reportsSent || 0) + 1;
    return { sent: true, note: SENT_NOTE };
  },
);
