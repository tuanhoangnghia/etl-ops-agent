// Thử lấy captcha đăng nhập hoadondientu.gdt.gov.vn trên máy, KHÔNG gửi Zalo: lưu ảnh ra file.
// Dùng:  node scripts/gdt-captcha.js [out.png]      (GDT_HEADLESS=0 để xem trình duyệt chạy)
import fs from 'node:fs';
import { createGdt } from '../src/bot/gdt.js';
import { createLlm } from '../src/bot/agent.js';
import { readCaptcha } from '../src/bot/captchaOcr.js';

const out = process.argv[2] || 'gdt-captcha.png';
const gdt = createGdt();
const t0 = Date.now();
try {
  const shot = await gdt.loginCaptcha();
  fs.writeFileSync(out, shot.png);
  console.log(`Đã lưu ${out} (${shot.width}x${shot.height}, ${shot.png.length} byte, ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  // có GOOGLE_CLOUD_PROJECT thì cho Gemini đọc thử, in ra để so với ảnh vừa lưu
  if (process.env.GOOGLE_CLOUD_PROJECT) {
    const read = await readCaptcha({ llm: createLlm(), png: shot.png });
    console.log(`Gemini đọc: ${read.code ?? '(không đọc được)'}  [${read.model}, ${read.ms}ms]`);
  }
} catch (err) {
  console.error('Không lấy được captcha:', err.message);
  process.exitCode = 1;
} finally {
  await gdt.close();
}
