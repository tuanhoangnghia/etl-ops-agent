// Thống kê trace của bot: số lượt, kết cục, độ trễ p50/p95, token, công cụ hay dùng/hay lỗi, luật định tuyến.
// Dùng:  node scripts/trace-stats.js [--dir=/var/lib/etl-bot] [--days=7] [--json]
//   Trên VM: gcloud compute ssh etl-bot -- sudo -u etlbot node /opt/etl-bot/scripts/trace-stats.js --dir=/var/lib/etl-bot
import path from 'node:path';
import { Tracer, summarize } from '../src/bot/trace.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const days = Number(opt('days', 7));
const dir = path.resolve(opt('dir', process.env.BOT_DATA_DIR || 'data'));
const s = summarize(new Tracer(dir).read(days));

if (args.includes('--json')) {
  console.log(JSON.stringify(s, null, 2));
} else {
  const top = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || '-';
  console.log(`Trace ${days} ngày gần nhất (${dir})
Lượt trả lời:     ${s.turns}  (${top(s.outcomes)})
Độ trễ:           p50 ${(s.latency_ms.p50 / 1000).toFixed(1)}s · p95 ${(s.latency_ms.p95 / 1000).toFixed(1)}s · max ${(s.latency_ms.max / 1000).toFixed(1)}s
Token:            ${s.tokens.total} tổng · ${s.tokens.per_turn}/lượt · ${s.steps_per_turn} lần gọi model/lượt
Gemini:           ${s.llm_retries} lần thử lại · ${s.llm_errors} lượt có lỗi
Luật định tuyến:  ${top(s.routes)}
Công cụ:          ${top(s.tool_calls)}
Công cụ lỗi:      ${top(s.tool_errors)}`);
}
