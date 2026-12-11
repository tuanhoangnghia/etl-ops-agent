import fs from 'node:fs';
import path from 'node:path';
import { formatDmy } from '../time.js';
import { fold } from './archive.js';
import { vnDateOf } from './dates.js';

// "tôi", "mình"... = người đang nói (Gemini đôi khi để trống hoặc ghi "anh" khi người dùng tự xưng anh).
// So nguyên dấu: bỏ dấu thì "Minh" trùng "mình", "Tô" trùng "tớ".
const SELF_WORDS = new Set(['', 'tôi', 'mình', 'tao', 'tớ', 'me', 'self', 'anh', 'chị', 'em', 'người đang nói']);
const HONORIFIC_RE = /^(?:anh|chị|em|bạn|cô|chú|bác|ông|bà|sếp|a|c|e)\s+/iu;
// không bao giờ ghi bí mật vào sổ, kể cả khi được nhờ
const SECRET_RE = /mat khau|password|passwd|(^|\W)pass(\W|$)|token|otp|ma khoa|error_key|secret|api.?key/;
const MAX_VALUE = 300;
const MAX_FACTS = 40;

const words = (s) => fold(s).split(/[^a-z0-9@._-]+/).filter(Boolean);
const bareName = (s) => String(s || '').trim().replace(HONORIFIC_RE, '').trim();

/** 2 = trùng hẳn tên, 1 = mọi chữ của câu hỏi đều có trong tên ("Thu Hà" ~ "Nguyễn Thu Hà"), 0 = không khớp. */
function nameScore(name, q) {
  if (!name || !q) return 0;
  if (fold(name).trim() === q) return 2;
  const w = words(name);
  return q.split(' ').every((x) => w.includes(x)) ? 1 : 0;
}

/**
 * Sổ tay lâu dài về từng người (không bị xóa theo mốc 30 ngày như nhật ký), lưu ở people.json:
 *   people[id] = { id, uid?, name, aliases, facts: [{ topic, value, private, by: { uid, name }, conv, ts, source }] }
 *   id = uid Zalo; người ngoài nhóm (vd "anh Dũng bên PROC") thì id = "n:<tên không dấu>".
 * Mỗi chủ đề (email, số điện thoại, phụ trách...) chỉ giữ giá trị mới nhất, kèm ai kể và lúc nào.
 * consolidated["<key>/<ngày>"] đánh dấu ngày đã được đọc lại ban đêm.
 */
export class Profiles {
  constructor(dir, { now = () => Date.now() } = {}) {
    this.file = path.join(dir, 'people.json');
    this.now = now;
    fs.mkdirSync(dir, { recursive: true });
    this.db = this.read();
  }

  read() {
    try {
      return { people: {}, consolidated: {}, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } catch {
      return { people: {}, consolidated: {} };
    }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 1));
    fs.renameSync(tmp, this.file);
  }

  /**
   * Tên người -> { id, uid, name } hoặc { ambiguous: [...] } / { error }.
   * directory: Map uid -> tên hiển thị của thành viên nhóm. Không khớp ai thì là người mới (ngoài nhóm).
   */
  resolve(person, { speaker, directory = new Map() } = {}) {
    const raw = String(person ?? '').trim();
    const q = fold(raw).replace(/\s+/g, ' ');
    if (SELF_WORDS.has(raw.normalize('NFC').toLowerCase().replace(/\s+/g, ' '))) {
      return speaker?.uid ? { id: String(speaker.uid), uid: String(speaker.uid), name: speaker.name } : { error: 'Không rõ ai đang nói' };
    }
    const entries = new Map();
    const add = (id, uid, name, names) => entries.set(id, { id, uid, name, names: [...(entries.get(id)?.names || []), ...names] });
    for (const [uid, name] of directory) add(String(uid), String(uid), name, [name, String(uid)]);
    if (speaker?.uid) add(String(speaker.uid), String(speaker.uid), speaker.name, [speaker.name, String(speaker.uid)]);
    for (const p of Object.values(this.db.people)) add(p.id, p.uid || null, entries.get(p.id)?.name || p.name, [p.name, ...(p.aliases || [])]);

    const bare = fold(bareName(raw)).replace(/\s+/g, ' ');
    let best = 0;
    let found = [];
    for (const e of entries.values()) {
      const s = Math.max(...e.names.map((n) => Math.max(nameScore(n, q), nameScore(n, bare))));
      if (s > best) [best, found] = [s, [e]];
      else if (s && s === best) found.push(e);
    }
    // thành viên nhóm trùng tên với hồ sơ người ngoài nhóm: chọn thành viên
    if (found.length > 1 && found.some((e) => e.uid)) found = found.filter((e) => e.uid);
    if (found.length === 1) return { id: found[0].id, uid: found[0].uid, name: found[0].name };
    if (found.length > 1) return { ambiguous: found.map((e) => e.name) };
    if (!bare) return { error: 'Thiếu tên người' };
    return { id: `n:${bare}`, uid: null, name: bareName(raw), isNew: true };
  }

  get(id) {
    return this.db.people[id] || null;
  }

  /**
   * Ghi một điều về người subject. Cùng chủ đề thì giá trị mới thay giá trị cũ, trừ khi:
   *   - điều cũ do chính chủ nói mà người kể lần này là người khác (chính chủ mới sửa được);
   *   - olderThan: chỉ đè điều được ghi trước mốc này (đọc lại ban đêm không đè điều vừa ghi khi đang chat).
   */
  remember(subject, { topic, value, private: priv = false, by, conv, ts = this.now(), source = 'chat', olderThan = Infinity }) {
    const t = String(topic || '').trim();
    const v = String(value || '').trim();
    if (!t || !v) return { error: 'Thiếu chủ đề hoặc nội dung' };
    if (SECRET_RE.test(fold(`${t} ${v}`))) return { error: 'Không ghi mật khẩu, token, OTP hay mã khóa vào sổ' };
    if (v.length > MAX_VALUE) return { error: `Nội dung quá dài (tối đa ${MAX_VALUE} ký tự), hãy ghi gọn lại` };

    const p = this.db.people[subject.id] || { id: subject.id, uid: subject.uid || null, name: subject.name, aliases: [], facts: [] };
    if (subject.name && subject.name !== p.name && !subject.isNew) {
      if (!p.aliases.includes(p.name)) p.aliases.push(p.name); // đổi tên Zalo: vẫn tìm được theo tên cũ
      p.name = subject.name;
    }
    const old = p.facts.find((f) => fold(f.topic) === fold(t));
    // nhắc lại điều đã biết: giữ nguyên người kể và ngày ghi đầu tiên
    if (old && fold(old.value) === fold(v)) return { already: true, person: p.name, topic: old.topic, value: old.value };
    if (old) {
      const ownWord = p.uid && old.by?.uid === p.uid;
      if (ownWord && String(by?.uid) !== p.uid) {
        return { error: `${p.name} tự nói ${old.topic} là "${old.value}"; chỉ ${p.name} mới sửa được`, kept: old.value };
      }
      if (old.ts >= olderThan) return { skipped: true, kept: old.value };
      p.facts = p.facts.filter((f) => f !== old);
    }
    p.facts.push({ topic: old?.topic || t, value: v, private: !!priv, by: { uid: by?.uid ? String(by.uid) : null, name: by?.name || null }, conv: conv || null, ts, source });
    if (p.facts.length > MAX_FACTS) p.facts.sort((a, b) => a.ts - b.ts).splice(0, p.facts.length - MAX_FACTS);
    this.db.people[p.id] = p;
    this.save();
    return { saved: true, person: p.name, topic: t, value: v, replaced: old?.value };
  }

  /** Xóa một chủ đề (chính chủ hoặc người đã kể) hoặc mọi điều về người đó (chỉ chính chủ). */
  forget(subject, { topic, by }) {
    const p = this.db.people[subject.id];
    if (!p) return { error: `Em chưa nhớ gì về ${subject.name}` };
    const self = p.uid && String(by?.uid) === p.uid;
    if (!topic) {
      if (!self) return { error: `Chỉ ${p.name} mới xóa được toàn bộ những gì em nhớ về ${p.name}` };
      delete this.db.people[p.id];
      this.save();
      return { forgot: 'all', person: p.name };
    }
    const f = p.facts.find((x) => fold(x.topic) === fold(topic));
    if (!f) return { error: `Em không nhớ "${topic}" của ${p.name}`, topics: p.facts.map((x) => x.topic) };
    if (!self && f.by?.uid !== String(by?.uid)) return { error: `Chỉ ${p.name} hoặc ${f.by?.name || 'người đã kể'} mới xóa được điều này` };
    p.facts = p.facts.filter((x) => x !== f);
    this.save();
    return { forgot: f.topic, person: p.name };
  }

  /** Riêng tư: chỉ đem ra khi chính chủ (hoặc người đã kể) hỏi trong tin nhắn riêng. */
  visibleFacts(p, { viewer, direct } = {}) {
    const v = viewer ? String(viewer) : null;
    return p.facts.filter((f) => !f.private || (direct && v && (v === p.uid || v === f.by?.uid)));
  }

  factText(p, f) {
    const who = p.uid && f.by?.uid === p.uid ? 'tự nói' : `theo ${f.by?.name || 'ai đó'}`;
    return `${f.topic}: ${f.value} (${who}, ${formatDmy(vnDateOf(f.ts))}${f.private ? ', riêng tư' : ''})`;
  }

  /** Dòng "Điều em nhớ" cho những người đang có mặt trong cuộc trò chuyện. */
  promptLines(uids, view) {
    const lines = [];
    for (const uid of new Set(uids.map(String))) {
      const p = this.db.people[uid];
      const facts = p ? this.visibleFacts(p, view) : [];
      if (facts.length) lines.push(`- ${p.name}: ${facts.map((f) => this.factText(p, f)).join('; ')}`);
    }
    return lines;
  }

  /** Mọi điều về một người, dạng gọn cho công cụ. */
  about(id, view) {
    const p = this.db.people[id];
    if (!p) return null;
    const facts = this.visibleFacts(p, view);
    return { person: p.name, in_group: !!p.uid, facts: facts.map((f) => this.factText(p, f)), hidden_private: p.facts.length - facts.length };
  }

  /** Tìm theo nội dung, vd "FIN" -> ai phụ trách FIN; "gmail" -> email của ai. */
  search(query, view, limit = 20) {
    const ws = words(query);
    const out = [];
    for (const p of Object.values(this.db.people)) {
      const facts = this.visibleFacts(p, view).filter((f) => {
        const hay = words(`${p.name} ${(p.aliases || []).join(' ')} ${f.topic} ${f.value}`);
        return ws.every((w) => hay.some((h) => h.includes(w)));
      });
      if (facts.length) out.push({ person: p.name, facts: facts.map((f) => this.factText(p, f)) });
    }
    return out.slice(0, limit);
  }

  isConsolidated(key, date) {
    return !!this.db.consolidated[`${key}/${date}`];
  }

  markConsolidated(key, date) {
    this.db.consolidated[`${key}/${date}`] = this.now();
    // nhật ký chỉ giữ 30 ngày nên vài trăm mốc gần nhất là đủ để không đọc lại
    const keep = Object.entries(this.db.consolidated).sort((a, b) => b[1] - a[1]).slice(0, 500);
    this.db.consolidated = Object.fromEntries(keep);
    this.save();
  }

  /**
   * Gộp những điều Gemini nhặt được khi đọc lại hội thoại một ngày (xem extractFacts).
   * participants: Map tên -> uid của người gửi tin hôm đó; người kể phải là một trong số họ.
   */
  absorb(facts, { participants, directory = new Map(), conv, dayStart, ts }) {
    const results = [];
    directory = new Map([...directory, ...[...participants].map(([name, uid]) => [uid, name])]);
    for (const f of facts) {
      const tellerUid = participants.get(f.told_by);
      if (!tellerUid) {
        results.push({ ...f, result: 'bỏ qua: không rõ người kể' });
        continue;
      }
      const subject = this.resolve(f.person, { speaker: { uid: tellerUid, name: f.told_by }, directory });
      if (!subject.id) {
        results.push({ ...f, result: `bỏ qua: ${subject.error || `trùng tên ${subject.ambiguous.join(', ')}`}` });
        continue;
      }
      const r = this.remember(subject, {
        topic: f.topic, value: f.value, private: f.private, by: { uid: tellerUid, name: f.told_by }, conv, ts, source: 'đọc lại', olderThan: dayStart,
      });
      results.push({ ...f, result: r.saved ? 'đã ghi' : r.already ? 'đã biết' : r.skipped ? 'giữ điều đã ghi khi chat' : `bỏ qua: ${r.error}` });
    }
    return results;
  }
}
