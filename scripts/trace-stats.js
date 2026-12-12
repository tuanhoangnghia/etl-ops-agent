// Thống kê trace của bot: số lượt, kết cục, độ trễ p50/p95, token, công cụ hay dùng/hay lỗi, luật định tuyến.
// Dùng:  node scripts/trace-stats.js [--dir=/var/lib/etl-bot] [--days=7] [--json]
//   Trên VM: gcloud compute ssh etl-bot -- sudo -u etlbot node /opt/etl-bot/scripts/trace-stats.js --dir=/var/lib/etl-bot
import path from 'node:path';
import { Tracer, summarize, formatSummary } from '../src/bot/trace.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const days = Number(opt('days', 7));
const dir = path.resolve(opt('dir', process.env.BOT_DATA_DIR || 'data'));
const s = summarize(new Tracer(dir).read(days));

console.log(args.includes('--json') ? JSON.stringify(s, null, 2) : formatSummary(s, `Trace ${days} ngày gần nhất (${dir})`));
