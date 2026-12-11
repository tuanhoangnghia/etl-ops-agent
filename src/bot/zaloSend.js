import { Urgency } from 'zca-js';

const MAX_LEN = 2500;

/** Cắt tin dài theo dòng (Zalo giới hạn độ dài một tin). */
export function splitText(text, max = MAX_LEN) {
  if (text.length <= max) return [text];
  const out = [];
  let cur = '';
  for (const line of text.split('\n')) {
    const piece = line.length > max ? line.match(new RegExp(`[\\s\\S]{1,${max}}`, 'g')) : [line];
    for (const p of piece) {
      if (cur && cur.length + 1 + p.length > max) {
        out.push(cur);
        cur = p;
      } else {
        cur = cur ? `${cur}\n${p}` : p;
      }
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Gửi tin bằng phiên Zalo đang mở của bot và ghi tin đã gửi vào nhật ký.
 * payload: chuỗi, hoặc { text, styles, mentions, important } như renderReport().
 */
export function createSender({ api, archive, self }) {
  const send = async function send(conv, payload, { quote, kind } = {}) {
    const r = typeof payload === 'string' ? { text: payload } : payload;
    const chunks = splitText(r.text);
    let offset = 0;
    for (const [i, chunk] of chunks.entries()) {
      const end = offset + chunk.length;
      // định dạng/tag chỉ giữ ở đoạn chứa chúng, dời vị trí về đầu đoạn
      const styles = (r.styles || []).filter((s) => s.start >= offset && s.start + s.len <= end).map((s) => ({ ...s, start: s.start - offset }));
      const mentions = (r.mentions || []).filter((m) => m.pos >= offset && m.pos + m.len <= end).map((m) => ({ ...m, pos: m.pos - offset }));
      const res = await api.sendMessage({
        msg: chunk,
        styles: styles.length ? styles : undefined,
        mentions: mentions.length ? mentions : undefined,
        urgency: r.important && i === 0 ? Urgency.Important : Urgency.Default,
        quote: i === 0 ? quote : undefined,
      }, conv.threadId, conv.type);
      archive.append(conv.key, {
        id: res?.message?.msgId ? String(res.message.msgId) : '',
        ts: Date.now(),
        uid: self.id,
        name: self.name,
        self: true,
        kind,
        text: chunk,
      });
      offset = end + 1; // ký tự xuống dòng giữa hai đoạn
    }
  };

  /** Gửi một ảnh PNG từ bộ nhớ; caption hiện ngay dưới ảnh. shot = { png: Buffer, width, height }. */
  send.image = async function sendImage(conv, { png, width, height }, caption = '', { kind } = {}) {
    const res = await api.sendMessage({
      msg: caption,
      attachments: { data: png, filename: 'captcha.png', metadata: { totalSize: png.length, width, height } },
    }, conv.threadId, conv.type);
    archive.append(conv.key, {
      id: res?.attachment?.[0]?.msgId ? String(res.attachment[0].msgId) : '',
      ts: Date.now(),
      uid: self.id,
      name: self.name,
      self: true,
      kind,
      text: `[ảnh] ${caption}`.trim(),
    });
  };

  return send;
}
