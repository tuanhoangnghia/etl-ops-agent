import { ThreadType } from 'zca-js';

// Nội dung chữ của một tin Zalo; tin không phải chữ được ghi lại dạng nhãn ngắn để vẫn giữ mạch hội thoại.
export function textOf(data) {
  const c = data?.content;
  if (typeof c === 'string') return c;
  const type = String(data?.msgType || '');
  const title = c && typeof c === 'object' ? String(c.title || c.description || '').trim() : '';
  if (type.includes('photo')) return title ? `[ảnh] ${title}` : '[ảnh]';
  if (type.includes('sticker')) return '[sticker]';
  if (type.includes('video')) return '[video]';
  if (type.includes('voice')) return '[tin thoại]';
  if (type.includes('file')) return `[tệp${title ? ` ${title}` : ''}]`;
  if (type.includes('link') || type.includes('recommended')) return `[liên kết${title ? ` ${title}` : ''}${c?.href ? ` ${c.href}` : ''}]`;
  return `[${type || 'tin không phải chữ'}]${title ? ` ${title}` : ''}`;
}

// Bỏ phần "@Tên bot" ra khỏi câu hỏi; vị trí mention là chỉ số chuỗi JS.
export function stripMentions(text, mentions = [], uid) {
  const own = (mentions || []).filter((m) => String(m.uid) === String(uid)).sort((a, b) => b.pos - a.pos);
  let out = text;
  for (const m of own) out = out.slice(0, m.pos) + out.slice(m.pos + m.len);
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Người dùng hay gõ câu hỏi trước rồi gửi riêng một tin chỉ có "@bot": ghép các tin liền trước của chính người đó
 * (trong windowMs, sau câu trả lời gần nhất của bot) làm câu hỏi. history: tin cũ đến mới, không gồm rec.
 */
export function splitQuestion(rec, history, windowMs = 180_000) {
  const parts = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.ts > rec.ts) continue;
    if (m.self || rec.ts - m.ts > windowMs) break;
    if (m.uid === rec.uid) parts.unshift(m.text);
  }
  return parts.join('\n');
}

/**
 * Có nên trả lời tin này không.
 *   nhóm: chỉ nhóm được phép, khi bot được tag hoặc có người trả lời (trích) tin của bot
 *   nhắn riêng: chỉ thành viên nhóm báo cáo
 * Trả về { record, reply, reason }: record = có lưu vào nhật ký không.
 */
export function shouldReply({ message, selfId, allowedGroups, members }) {
  const data = message.data || {};
  if (message.type === ThreadType.Group) {
    if (!allowedGroups.has(String(message.threadId))) return { record: false, reply: false, reason: 'group-not-allowed' };
    if (message.isSelf) return { record: true, reply: false, reason: 'self' };
    const tagged = (data.mentions || []).some((m) => String(m.uid) === String(selfId));
    const repliedToBot = data.quote && String(data.quote.ownerId) === String(selfId);
    if (tagged || repliedToBot) return { record: true, reply: true, reason: tagged ? 'tagged' : 'quoted-bot' };
    return { record: true, reply: false, reason: 'listen-only' };
  }
  if (message.isSelf) return { record: true, reply: false, reason: 'self' };
  if (!members.has(String(data.uidFrom))) return { record: false, reply: false, reason: 'stranger' };
  return { record: true, reply: true, reason: 'direct' };
}

/**
 * BOT_HOURS="08:00-18:00" (giờ VN) -> { start, end } tính bằng phút trong ngày; "off"/"24h"/rỗng/sai -> null (trực cả ngày).
 * Ngoài giờ bot không gọi Gemini (đỡ tốn token) nhưng vẫn ghi nhật ký.
 */
export function parseBotHours(s) {
  const m = String(s ?? '').trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (start >= end || end > 24 * 60) return null;
  return { start, end };
}

/** Lúc nowMs có nằm trong giờ trực không (hours = null: luôn trực). */
export function isWorkingTime(hours, nowMs = Date.now()) {
  if (!hours) return true;
  const vn = new Date(nowMs + 7 * 3600 * 1000);
  const min = vn.getUTCHours() * 60 + vn.getUTCMinutes();
  return min >= hours.start && min < hours.end;
}

/** Mốc (ms) giờ trực tiếp theo, để mỗi cuộc trò chuyện chỉ nhận một tin "ngoài giờ" cho mỗi đêm. */
export function nextOpening(hours, nowMs = Date.now()) {
  const vn = new Date(nowMs + 7 * 3600 * 1000);
  const dayStartVn = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()) - 7 * 3600 * 1000;
  const today = dayStartVn + hours.start * 60000;
  return nowMs < today ? today : today + 24 * 3600 * 1000;
}

export const hhmm = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

const REPORT_RE = /^(🔴|🟡|✅|📋) (?:MONITOR ETL|NHẮC CHẠY BÙ ETL|CHẠY BÙ ETL)/u;

/** Tin Zalo -> bản ghi nhật ký. names: Map uid -> tên hiển thị (dự phòng khi tin không kèm tên). */
export function toRecord(message, names = new Map()) {
  const d = message.data || {};
  const text = textOf(d);
  const q = d.quote;
  return {
    id: String(d.msgId || ''),
    ts: Number(d.ts) || Date.now(),
    uid: String(d.uidFrom || ''),
    name: d.dName || names.get(String(d.uidFrom)) || String(d.uidFrom || ''),
    text,
    ...(message.isSelf ? { self: true, kind: REPORT_RE.test(text) ? 'report' : undefined } : {}),
    ...(q ? {
      quote: {
        uid: String(q.ownerId || ''),
        name: q.fromD || names.get(String(q.ownerId)) || '',
        text: String(q.msg || ''),
        ts: Number(q.ts) || null,
      },
    } : {}),
  };
}

export const conversationKey =(message) => `${message.type === ThreadType.Group ? 'g' : 'u'}_${message.threadId}`;
