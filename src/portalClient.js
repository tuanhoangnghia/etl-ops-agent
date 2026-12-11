import { PORTAL_URL, PORTAL_PATHS, THRESHOLDS } from './config.js';

const fill = (template, vars) => template.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k]));

const CHALLENGE_RE = /document\.cookie\s*=\s*"(D1N=[0-9a-fA-F]+)/;

export class PortalClient {
  constructor({ baseUrl = PORTAL_URL, fetchImpl = fetch } = {}) {
    this.baseUrl = baseUrl;
    this.fetch = fetchImpl;
    this.cookie = '';
    this.token = '';
  }

  // Portal trả một trang JS đặt cookie D1N trước khi cho vào; đọc cookie đó rồi gọi lại.
  async request(path, { method = 'GET', body, auth = true, relogged = false } = {}, attempt = 0) {
    const headers = { 'User-Agent': 'Mozilla/5.0 etl-monitor' };
    const sentToken = this.token;
    if (this.cookie) headers.Cookie = this.cookie;
    if (auth && sentToken) headers.Authorization = `Bearer ${sentToken}`;
    if (body) headers['Content-Type'] = 'application/json';

    const res = await this.fetch(this.baseUrl + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();

    const challenge = text.match(CHALLENGE_RE);
    if (challenge && text.length < 1000) {
      if (attempt >= 2) throw new Error('Không vượt được trang kiểm tra cookie của portal');
      this.cookie = challenge[1];
      return this.request(path, { method, body, auth, relogged }, attempt + 1);
    }
    // token hết hạn khi chạy lâu (bot): đăng nhập lại một lần rồi gọi lại.
    // Portal trả 403 {"message":"Invalid or expired token"} chứ không phải 401.
    const expired = res.status === 401 || (res.status === 403 && /token/i.test(text));
    if (expired && auth && this.credentials && !relogged) {
      // các tab tải song song: chỉ một request đăng nhập lại, các request khác dùng token mới
      if (this.token === sentToken) {
        this.relogin ??= this.login(...this.credentials).finally(() => { this.relogin = null; });
        await this.relogin;
      }
      return this.request(path, { method, body, auth, relogged: true });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 200)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Phản hồi không phải JSON từ ${path}: ${text.slice(0, 200)}`);
    }
  }

  async withRetry(fn, tries = 3) {
    let lastErr;
    for (let i = 0; i < tries; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      }
    }
    throw lastErr;
  }

  async login(username, password) {
    const data = await this.withRetry(() =>
      this.request('/api/auth/login', { method: 'POST', body: { username, password }, auth: false }));
    if (!data.token) throw new Error('Đăng nhập portal thất bại: không có token');
    this.token = data.token;
    this.credentials = [username, password];
  }

  // Luôn hỏi từng ngày một vì API cắt cứng ở 500 dòng.
  async getFlows(date, source) {
    const rows = await this.withRetry(() =>
      this.request(fill(PORTAL_PATHS.flows, { date, source })));
    if (rows.length >= THRESHOLDS.apiRowCap) {
      throw new Error(`API trả ${rows.length} dòng cho ${source} ${date} (chạm giới hạn ${THRESHOLDS.apiRowCap}), dữ liệu có thể bị cắt`);
    }
    return rows.map((r) => ({ ...r, SRC: source }));
  }

  getErrorDetails(jobId, flowId) {
    return this.withRetry(() => this.request(fill(PORTAL_PATHS.errors, { jobId, flowId })));
  }

  getWarningDetails(jobId, flowId) {
    return this.withRetry(() => this.request(fill(PORTAL_PATHS.warnings, { jobId, flowId })));
  }
}
