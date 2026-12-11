import fs from 'node:fs';
import path from 'node:path';
import { vnDateString } from '../time.js';

// Báo cáo hằng ngày do bot gửi (thay cho lịch chạy Cloud Run Job), dùng chung phiên Zalo đang mở
// để tài khoản phụ chỉ đăng nhập ở một nơi. Lỡ giờ (bot đang khởi động lại) thì vẫn gửi bù trong 2 giờ.
const LATE_WINDOW_MIN = 120;
const RETRY_MIN = 5;

/** REPORT_TIME="21:00" -> phút trong ngày; "off"/rỗng -> null (tắt). */
export function parseReportTime(s) {
  const m = String(s ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const min = Number(m[1]) * 60 + Number(m[2]);
  return min < 24 * 60 ? min : null;
}

/** Ngày cần gửi báo cáo lúc này (YYYY-MM-DD), hoặc null nếu chưa tới giờ / đã gửi / quá hạn gửi bù. */
export function dueReport({ nowMs, reportMin, lastSent, lastTry, retryMin = RETRY_MIN }) {
  if (reportMin === null) return null;
  const today = vnDateString(new Date(nowMs));
  if (lastSent === today) return null;
  const vn = new Date(nowMs + 7 * 3600 * 1000);
  const nowMin = vn.getUTCHours() * 60 + vn.getUTCMinutes();
  if (nowMin < reportMin || nowMin > reportMin + LATE_WINDOW_MIN) return null;
  if (lastTry && nowMs - lastTry < retryMin * 60000) return null;
  return today;
}

/**
 * Chạy nền: mỗi 30 giây xem đã tới giờ chưa; gửi xong ghi lại ngày đã gửi trên đĩa để
 * khởi động lại không gửi trùng. Lỗi thì thử lại sau 5 phút; hết hạn gửi bù thì báo lỗi ngắn vào nhóm.
 */
export function scheduleDailyReport({
  dataDir, reportTime, run, notifyFailure, log, now = () => Date.now(),
  label = 'báo cáo hằng ngày', stateFile = 'daily-report.json', skipDate = () => false,
}) {
  const reportMin = parseReportTime(reportTime);
  if (reportMin === null) {
    log(`Bot không gửi ${label} (giờ gửi tắt)`);
    return () => {};
  }
  const file = path.join(dataDir, stateFile);
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  };
  let lastTry = null;
  let lastError = null;
  let busy = false;

  async function tick() {
    if (busy) return;
    const state = read();
    const date = dueReport({ nowMs: now(), reportMin, lastSent: state.lastSent, lastTry });
    if (!date) {
      // quá hạn gửi bù mà vẫn lỗi: báo một lần cho nhóm biết tối nay không có báo cáo
      if (lastError && state.lastSent !== lastError.date && state.failNotified !== lastError.date) {
        const vn = new Date(now() + 7 * 3600 * 1000);
        if (vn.getUTCHours() * 60 + vn.getUTCMinutes() > reportMin + LATE_WINDOW_MIN) {
          await notifyFailure(lastError).catch((e) => log('Không báo được lỗi báo cáo:', e.message));
          fs.writeFileSync(file, JSON.stringify({ ...state, failNotified: lastError.date }));
          lastError = null;
        }
      }
      return;
    }
    if (skipDate(date)) return;
    busy = true;
    lastTry = now();
    try {
      log(`Gửi ${label} ${date}`);
      await run(date, { previousSent: state.lastSent || null });
      fs.writeFileSync(file, JSON.stringify({ ...read(), lastSent: date }));
      lastError = null;
    } catch (err) {
      lastError = { date, message: err.message };
      log(`${label} ${date} lỗi, thử lại sau ${RETRY_MIN} phút:`, err.message);
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => tick().catch((e) => log('Lỗi lịch báo cáo:', e.message)), 30_000);
  log(`Bot sẽ gửi ${label} lúc ${reportTime} (giờ VN)`);
  return () => clearInterval(timer);
}
