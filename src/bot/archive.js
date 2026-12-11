import fs from 'node:fs';
import path from 'node:path';
import { addDays, vnDateString } from '../time.js';
import { vnDateOf, vnStamp } from './dates.js';

const DAY_MS = 24 * 3600 * 1000;
const formatDmyShort = (date) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;

// so khớp không phân biệt hoa/thường và dấu tiếng Việt
export const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

const safe = (key) => String(key).replace(/[^\w-]/g, '_');

/**
 * Nhật ký hội thoại trên đĩa, giữ retentionDays ngày rồi tự quên:
 *   threads/<key>/<YYYY-MM-DD>.jsonl        tin nhắn của ngày (giờ VN)
 *   threads/<key>/<YYYY-MM-DD>.digest.json  tóm tắt công việc của ngày
 *   presence.json                           các khoảng thời gian bot đang kết nối (để biết "hôm đó em không có mặt")
 * Mỗi tin: { id, ts, uid, name, text, quote?: { uid, name, text, ts }, self?, kind?: 'report' }
 */
export class Archive {
  constructor(dir, { retentionDays = 30, now = () => Date.now() } = {}) {
    this.dir = dir;
    this.retentionDays = retentionDays;
    this.now = now;
    this.ids = new Map(); // "<key>/<date>" -> Set(id) để không ghi trùng khi nạp lại lịch sử
    this.current = null;
    fs.mkdirSync(path.join(dir, 'threads'), { recursive: true });
  }

  threadDir(key) {
    return path.join(this.dir, 'threads', safe(key));
  }

  dayFile(key, date) {
    return path.join(this.threadDir(key), `${date}.jsonl`);
  }

  idsFor(key, date) {
    const k = `${key}/${date}`;
    if (!this.ids.has(k)) this.ids.set(k, new Set(this.readDay(key, date).map((m) => m.id).filter(Boolean)));
    return this.ids.get(k);
  }

  /** Ghi một tin; trả về false nếu tin đã có (cùng id). */
  append(key, msg) {
    const date = vnDateOf(msg.ts);
    const id = msg.id ? String(msg.id) : '';
    if (id) {
      const seen = this.idsFor(key, date);
      if (seen.has(id)) return false;
      seen.add(id);
    }
    fs.mkdirSync(this.threadDir(key), { recursive: true });
    fs.appendFileSync(this.dayFile(key, date), `${JSON.stringify({ ...msg, id })}\n`);
    return true;
  }

  readDay(key, date) {
    const file = this.dayFile(key, date);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return []; // dòng ghi dở khi máy tắt đột ngột
      }
    }).sort((a, b) => a.ts - b.ts);
  }

  /** Các tin từ mốc sinceMs đến nay. */
  recent(key, sinceMs) {
    const out = [];
    const today = vnDateOf(this.now());
    for (let d = vnDateOf(sinceMs); d <= today; d = addDays(d, 1)) out.push(...this.readDay(key, d));
    return out.filter((m) => m.ts >= sinceMs);
  }

  days(key) {
    const dir = this.threadDir(key);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, 10)).sort();
  }

  keys() {
    return fs.readdirSync(path.join(this.dir, 'threads'));
  }

  getDigest(key, date) {
    const file = path.join(this.threadDir(key), `${date}.digest.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  }

  setDigest(key, date, text) {
    fs.mkdirSync(this.threadDir(key), { recursive: true });
    const digest = { date, text, createdAt: this.now() };
    fs.writeFileSync(path.join(this.threadDir(key), `${date}.digest.json`), JSON.stringify(digest));
    return digest;
  }

  /** Tìm trong nhật ký: tin chứa MỌI từ của câu tìm (không cần đúng thứ tự), mỗi ngày tối đa perDay tin. */
  search(key, text, from, to, perDay = 10) {
    const words = fold(text).split(/\s+/).filter(Boolean);
    const out = [];
    for (const date of this.days(key).filter((d) => d >= from && d <= to)) {
      const hits = this.readDay(key, date).filter((m) => {
        const hay = fold(`${m.name} ${m.text} ${m.quote?.text || ''}`);
        return words.every((w) => hay.includes(w));
      });
      if (hits.length) {
        out.push({
          date,
          count: hits.length,
          matches: hits.slice(0, perDay).map((m) => ({ time: vnStamp(m.ts), name: m.self ? 'Trợ lý (em)' : m.name, text: m.text.slice(0, 300) })),
        });
      }
    }
    return out;
  }

  /**
   * Mục lục trí nhớ: những ngày gần đây có ai nói chuyện (không có nội dung), như người nhớ mang máng
   * "hôm 26 anh An có kêu gì đó" để biết chỗ mà lục lại bằng recall_day.
   */
  index(scopes, today, days = 14) {
    const lines = [];
    for (let i = 0; i < days; i++) {
      const date = addDays(today, -i);
      const parts = [];
      for (const { key, label } of scopes) {
        const msgs = this.readDay(key, date);
        const people = [...new Set(msgs.filter((m) => !m.self).map((m) => m.name))];
        const reports = msgs.filter((m) => m.kind === 'report').length;
        if (!people.length && !reports) continue;
        parts.push(`${scopes.length > 1 ? `${label}: ` : ''}${people.length ? `${people.join(', ')} (${msgs.length - reports} tin)` : 'không ai nói gì'}${reports ? `, em gửi ${reports} báo cáo` : ''}`);
      }
      const absent = this.coverage(date).share < 0.5 ? ' [em vắng mặt phần lớn ngày này]' : '';
      if (parts.length || absent) lines.push(`${formatDmyShort(date)}: ${parts.join('; ') || 'không có tin'}${absent}`);
    }
    return lines;
  }

  forget(key) {
    fs.rmSync(this.threadDir(key), { recursive: true, force: true });
    for (const k of this.ids.keys()) if (k.startsWith(`${key}/`)) this.ids.delete(k);
  }

  // ---- thời gian có mặt ----
  presencePath() {
    return path.join(this.dir, 'presence.json');
  }

  presence() {
    try {
      return JSON.parse(fs.readFileSync(this.presencePath(), 'utf8'));
    } catch {
      return [];
    }
  }

  savePresence(list) {
    fs.writeFileSync(this.presencePath(), JSON.stringify(list));
  }

  online() {
    const list = this.presence();
    const t = this.now();
    this.current = { from: t, to: t };
    list.push(this.current);
    this.savePresence(list);
  }

  // gọi định kỳ khi đang kết nối: nếu tiến trình chết đột ngột, khoảng có mặt dừng ở nhịp cuối
  heartbeat() {
    if (!this.current) return;
    const list = this.presence();
    const last = list.findLast((p) => p.from === this.current.from);
    if (last) last.to = this.now();
    this.savePresence(list);
  }

  offline() {
    this.heartbeat();
    this.current = null;
  }

  /** Bot đã có mặt bao lâu trong một ngày (giờ VN). */
  coverage(date) {
    const start = Date.parse(`${date}T00:00:00+07:00`);
    const end = Math.min(start + DAY_MS, this.now());
    if (end <= start) return { minutes: 0, share: 0, intervals: [] };
    const parts = [];
    for (const p of this.presence()) {
      const a = Math.max(p.from, start);
      const b = Math.min(p.to, end);
      if (b > a) parts.push([a, b]);
    }
    const ms = parts.reduce((n, [a, b]) => n + (b - a), 0);
    return {
      minutes: Math.round(ms / 60000),
      share: Math.round((ms / (end - start)) * 100) / 100,
      intervals: parts.map(([a, b]) => `${vnStamp(a).slice(6)}–${vnStamp(b).slice(6)}`),
    };
  }

  /** Quên những gì cũ hơn retentionDays ngày. */
  prune() {
    const cutoff = addDays(vnDateString(new Date(this.now())), -this.retentionDays);
    for (const key of this.keys()) {
      const dir = path.join(this.dir, 'threads', key);
      for (const f of fs.readdirSync(dir)) if (f.slice(0, 10) < cutoff) fs.rmSync(path.join(dir, f), { force: true });
    }
    const cutMs = Date.parse(`${cutoff}T00:00:00+07:00`);
    this.savePresence(this.presence().filter((p) => p.to >= cutMs));
    this.ids.clear();
  }

  isForgotten(date) {
    return date < addDays(vnDateString(new Date(this.now())), -this.retentionDays);
  }
}
