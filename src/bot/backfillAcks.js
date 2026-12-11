import fs from 'node:fs';
import path from 'node:path';
import { ackKey } from '../backfill.js';

const KEEP_DAYS = 60;

/**
 * Sổ xác nhận chạy bù do người trong nhóm báo cho bot ("FIN 14/11 đã chạy bù" / "không cần chạy bù").
 * Lưu ở BOT_DATA_DIR/backfill-acks.json: { "SRC|luồng|YYYY-MM-DD": { status, by, at, note } }.
 * version tăng mỗi lần ghi để cache báo cáo trong bot biết mà tính lại.
 */
export class BackfillAcks {
  constructor(dir, { now = () => Date.now() } = {}) {
    this.file = path.join(dir, 'backfill-acks.json');
    this.now = now;
    this.version = 0;
  }

  all() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  /** items: [{ src, flow, day }]; status: 'done' | 'not_needed'. */
  add(items, { status, by, note }) {
    const acks = this.all();
    const cutoff = new Date(this.now() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
    for (const k of Object.keys(acks)) if (k.slice(-10) < cutoff) delete acks[k];
    for (const { src, flow, day } of items) {
      acks[ackKey(src, flow, day)] = { status, by: by?.name || by?.uid || null, uid: by?.uid || null, at: this.now(), ...(note ? { note } : {}) };
    }
    fs.writeFileSync(this.file, JSON.stringify(acks, null, 1));
    this.version += 1;
    return items.length;
  }
}
