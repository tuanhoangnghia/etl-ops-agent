import { env } from '../config.js';

const NEUTRAL = 'anh/chị';
const BY_GENDER = { 0: 'anh', 1: 'chị' }; // Gender của zca-js: 0 = nam, 1 = nữ (người dùng tự khai trên Zalo)

// BOT_ADDRESS="uid1:anh,uid2:chị" — chỉ định tay, ưu tiên hơn hồ sơ Zalo
export function addressOverrides(raw = env('BOT_ADDRESS', '')) {
  const out = new Map();
  for (const part of raw.split(',')) {
    const [uid, term] = part.split(':').map((s) => s?.trim());
    if (uid && term) out.set(uid, term);
  }
  return out;
}

/** Cách gọi một người: chỉ định tay > giới tính trên hồ sơ Zalo > trung tính. Không bao giờ đoán theo tên. */
export function addressOf(uid, { overrides = new Map(), genders = new Map() } = {}) {
  const id = String(uid);
  if (overrides.has(id)) return { term: overrides.get(id), source: 'chỉ định' };
  const term = BY_GENDER[genders.get(id)];
  return term ? { term, source: 'hồ sơ Zalo' } : { term: NEUTRAL, source: 'chưa rõ' };
}

/** Danh sách người trong cuộc trò chuyện kèm cách gọi, đưa vào lời nhắc. */
export function peopleLines(people, opts) {
  const seen = new Map();
  for (const p of people) if (p.uid && !p.self && !seen.has(p.uid)) seen.set(p.uid, p.name);
  return [...seen].map(([uid, name]) => {
    const a = addressOf(uid, opts);
    return `- ${name}: gọi là "${a.term}"${a.source === 'chưa rõ' ? ' (chưa rõ giới tính, có thể gọi tên)' : ''}`;
  });
}
