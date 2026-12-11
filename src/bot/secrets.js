import fs from 'node:fs';
import path from 'node:path';

// Trên VM, systemd lấy secrets từ Secret Manager ra thư mục chỉ bot đọc được: mỗi file một biến (tên file = tên biến).
export function loadSecretsDir(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^[A-Z0-9_]+$/.test(name) || process.env[name]) continue;
    process.env[name] = fs.readFileSync(path.join(dir, name), 'utf8').trim();
  }
}
