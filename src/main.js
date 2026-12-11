import { PortalClient } from './portalClient.js';
import { runCheck, loadDayWith, detailsWith } from './run.js';
import { sendToGroup, mentionPeople } from './zalo.js';
import { requireEnv } from './config.js';
import { vnDateString, endOfCheckDay, formatDmy } from './time.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];

async function main() {
  if (flag('test-zalo')) {
    await sendToGroup('[MONITOR ETL] Tin thử kiểm tra kết nối. Có thể bỏ qua.');
    console.log('Đã gửi tin thử vào nhóm Zalo.');
    return;
  }
  const today = vnDateString();
  const date = opt('date') || today;
  // ngày cũ (back-test): coi như kiểm tra lúc 21:00 của ngày đó
  const now = date === today ? Date.now() : endOfCheckDay(date);

  const client = new PortalClient();
  await client.login(requireEnv('PORTAL_USER'), requireEnv('PORTAL_PASS'));

  const { report } = await runCheck({
    date, now,
    loadDay: loadDayWith(client),
    getDetails: detailsWith(client),
    useAi: !flag('no-ai'),
    mentionPeople: mentionPeople(),
  });
  // ngày cũ: ghi chú ở cuối (không làm lệch vị trí định dạng/tag) để không ai tưởng là sự cố hôm nay
  if (date !== today) report.text += `\n\n(Tin mẫu dựng lại từ dữ liệu ngày ${formatDmy(date)}, không phải sự cố hiện tại.)`;
  console.log(report.text);

  if (flag('dry-run')) return;
  await sendToGroup(report);
  console.log('Đã gửi vào nhóm Zalo.');
}

main().catch((err) => {
  console.error('ETL monitor thất bại:', err);
  process.exit(1);
});
