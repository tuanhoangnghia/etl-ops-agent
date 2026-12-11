// Chạy MỘT LẦN trên máy bạn: đăng nhập Google bằng tài khoản có lịch dùng để đặt phòng họp, lưu refresh token
// cho bot (cách B: bot đặt lịch bằng chính tài khoản này, đọc/ghi được lịch của tài khoản này).
// Dùng:  node scripts/google-login.js <client_secret_xxx.json>
//   client_secret_xxx.json: OAuth client loại "Desktop app" tạo ở Google Cloud Console > APIs & Services > Credentials.
// Kết quả: google-calendar-creds.json (BÍ MẬT, không commit) -> đưa vào secret GOOGLE_CALENDAR_CREDS.
import fs from 'node:fs';
import http from 'node:http';
import { exec } from 'node:child_process';
import { SCOPES } from '../src/bot/calendar.js';

const file = process.argv[2];
if (!file) {
  console.error('Thiếu đường dẫn file OAuth client (client_secret_xxx.json)');
  process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const { client_id: clientId, client_secret: clientSecret } = raw.installed || raw.web || raw;

const server = http.createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const redirect = `http://127.0.0.1:${server.address().port}`;
const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
})}`;
console.log(`Mở trình duyệt và đăng nhập (nếu không tự mở, dán link này):\n${url}\n`);
exec(process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`);

const code = await new Promise((resolve, reject) => {
  server.on('request', (req, res) => {
    const q = new URL(req.url, redirect).searchParams;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(q.get('code') ? 'Xong, quay lại cửa sổ dòng lệnh.' : `Lỗi: ${q.get('error')}`);
    if (q.get('code')) resolve(q.get('code'));
    else if (q.get('error')) reject(new Error(q.get('error')));
  });
});
server.close();

const res = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
});
const tok = await res.json();
if (!tok.refresh_token) {
  console.error('Google không trả refresh token:', tok.error || tok);
  process.exit(1);
}
const account = JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64url').toString()).email;
fs.writeFileSync('google-calendar-creds.json', JSON.stringify({ client_id: clientId, client_secret: clientSecret, refresh_token: tok.refresh_token, account }));
console.log(`Đã lưu google-calendar-creds.json cho ${account} (BÍ MẬT, không commit). Đưa lên Secret Manager:
  gcloud secrets create GOOGLE_CALENDAR_CREDS --data-file=google-calendar-creds.json --project=<PROJECT_ID>
  (đã có secret thì: gcloud secrets versions add GOOGLE_CALENDAR_CREDS --data-file=google-calendar-creds.json --project=<PROJECT_ID>)
rồi xóa file này khỏi máy.`);
