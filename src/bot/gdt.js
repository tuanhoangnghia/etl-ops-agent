// Lấy ảnh captcha ở hộp thoại "Đăng nhập" của hoadondientu.gdt.gov.vn bằng trình duyệt headless (Playwright).
// Chỉ MỞ TRANG và CHỤP ẢNH captcha (việc đọc mã do captchaOcr.js làm, chỉ để hiện cho người đối chiếu). Phiên trình duyệt được giữ mở
// (captcha gắn với phiên) trong IDLE_MS để bước nhập mã làm tiếp, quá hạn thì tự đóng.
import { chromium } from 'playwright';
import { env } from '../config.js';

const GDT_URL = env('GDT_URL', 'https://hoadondientu.gdt.gov.vn/');
const IDLE_MS = 3 * 60 * 1000;
const STEP_TIMEOUT = 20_000;

/** Kích thước ảnh PNG từ khối IHDR (Zalo cần width/height khi gửi ảnh từ bộ nhớ). */
export function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('Không phải ảnh PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export function createGdt({ idleMs = IDLE_MS, launch } = {}) {
  let browser = null;
  let session = null; // { page, openedAt }
  let timer = null;
  let busy = Promise.resolve();

  async function close() {
    clearTimeout(timer);
    session = null;
    const b = browser;
    browser = null;
    if (b) await b.close().catch(() => {});
  }

  const start = launch || (() => chromium.launch({
    headless: env('GDT_HEADLESS', '1') !== '0',
    executablePath: env('GDT_BROWSER_PATH') || undefined,
  }));

  async function openLogin() {
    browser = await start();
    // deviceScaleFactor 3: ảnh captcha 200x40 chụp ra 600x120 cho dễ đọc; viewport rộng để menu "Đăng nhập" không bị gập
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 3, locale: 'vi-VN' });
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT);
    await page.goto(GDT_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    // thông báo "Giả mạo ứng dụng ngành Thuế" hiện mỗi lần vào trang: đóng nếu có
    await page.getByRole('button', { name: 'Close' }).click({ timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => ![...document.querySelectorAll('.ant-modal-wrap')].some((e) => getComputedStyle(e).display !== 'none'));
    await page.locator('header div').filter({ hasText: /^Đăng nhập$/ }).click();
    const img = page.locator('.ant-modal-wrap img[alt="captcha"]');
    await img.waitFor({ state: 'visible' });
    await page.waitForFunction((el) => el.complete && el.naturalWidth > 0, await img.elementHandle());
    return { page, img };
  }

  /**
   * Mở trang, bấm "Đăng nhập", chụp ảnh captcha. Gọi lại thì làm phiên mới (captcha mới).
   * Trả về { png: Buffer, width, height }.
   */
  function loginCaptcha() {
    const run = async () => {
      await close();
      try {
        const { page, img } = await openLogin();
        const png = await img.screenshot({ type: 'png' });
        session = { page, openedAt: Date.now() };
        timer = setTimeout(close, idleMs);
        timer.unref?.();
        return { png, ...pngSize(png) };
      } catch (err) {
        await close();
        throw err;
      }
    };
    busy = busy.then(run, run); // mỗi lúc chỉ một phiên trình duyệt
    return busy;
  }

  return { loginCaptcha, close, session: () => session };
}
