// Chạy luật trên một khoảng ngày cũ để soát báo sai / bỏ sót (không gọi AI, không gửi Zalo).
// Dữ liệu portal được cache ở .cache/ nên mỗi ngày chỉ tải một lần.
// Dùng:  node --env-file=.env scripts/backtest.js --from=2026-08-01 --to=2026-10-30 [--full]
//   --full  in nguyên văn tin nhắn của từng ngày
import fs from 'node:fs';
import path from 'node:path';
import { PortalClient } from '../src/portalClient.js';
import { runCheck, loadDayWith } from '../src/run.js';
import { requireEnv } from '../src/config.js';
import { addDays, endOfCheckDay } from '../src/time.js';

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const from = opt('from');
const to = opt('to');
if (!from || !to) throw new Error('Cần --from=YYYY-MM-DD --to=YYYY-MM-DD');
const full = args.includes('--full');

const CACHE = path.resolve('.cache');
fs.mkdirSync(path.join(CACHE, 'flows'), { recursive: true });
fs.mkdirSync(path.join(CACHE, 'details'), { recursive: true });

const client = new PortalClient();
await client.login(requireEnv('PORTAL_USER'), requireEnv('PORTAL_PASS'));
const fetchDay = loadDayWith(client);

async function cached(file, load) {
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = await load();
  fs.writeFileSync(file, JSON.stringify(data));
  return data;
}
const loadDay = (date) => cached(path.join(CACHE, 'flows', `${date}.json`), () => fetchDay(date));
const getDetails = (kind, jobId, flowId) => cached(path.join(CACHE, 'details', `${kind}-${jobId}-${flowId}.json`), () =>
  (kind === 'error' ? client.getErrorDetails(jobId, flowId) : client.getWarningDetails(jobId, flowId)));

const statusCount = { ok: 0, warn: 0, error: 0 };
const typeCount = {};
for (let date = from; date <= to; date = addDays(date, 1)) {
  const { report, findings } = await runCheck({ date, now: endOfCheckDay(date), loadDay, getDetails, useAi: false });
  statusCount[report.status] += 1;
  for (const f of findings) typeCount[`${f.level}:${f.type}`] = (typeCount[`${f.level}:${f.type}`] || 0) + 1;
  if (full) {
    console.log(`\n────────── ${date}\n${report.text}`);
  } else {
    const [header] = report.text.split('\n');
    const items = report.text.split('\n').filter((l) => /^\d+\) |^• /.test(l));
    console.log(header);
    for (const l of items) console.log(`      ${l.slice(0, 150)}`);
  }
}

console.log('\n== Trạng thái tin theo ngày:', JSON.stringify(statusCount));
console.log('== Số lần mỗi loại phát hiện:');
for (const [k, v] of Object.entries(typeCount).sort((a, b) => b[1] - a[1])) console.log(`${String(v).padStart(4)}  ${k}`);
