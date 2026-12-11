// Bản nháp cuộc họp chờ xác nhận, lưu ra đĩa để bot khởi động lại (deploy, VM restart) không làm mất bản nháp
// người ta sắp bấm "ok". Dùng như một Map: get/set/delete; mỗi lần set/delete ghi lại cả file (ít bản nháp).
import fs from 'node:fs';
import path from 'node:path';

const KEEP_MS = 24 * 3600e3; // bản nháp chỉ có hiệu lực 30 phút (DRAFT_TTL_MS); giữ 1 ngày rồi bỏ khi nạp lại

export class DraftStore extends Map {
  constructor(file, { now = () => Date.now() } = {}) {
    super();
    this.file = file;
    this.now = now;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) {
        if (now() - (v?.createdAt || 0) < KEEP_MS) super.set(k, v);
      }
    } catch { /* chưa có file hoặc file hỏng: bắt đầu rỗng */ }
  }

  set(key, value) {
    super.set(key, value);
    this.save();
    return this;
  }

  delete(key) {
    const had = super.delete(key);
    if (had) this.save();
    return had;
  }

  save() {
    // ghi file tạm rồi đổi tên: máy tắt giữa chừng không để lại file JSON dở
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this)));
    fs.renameSync(tmp, this.file);
  }
}
