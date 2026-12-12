# Hướng dẫn vận hành chi tiết (tiếng Việt)

> Tài liệu nội bộ gốc của dự án, đã ẩn danh. Xem tổng quan bằng tiếng Anh ở [README](../README.md).

## ETL monitor — tự kiểm tra Monitor ETL và báo vào nhóm Zalo

Thay cho việc mở trang quản trị portal → Monitor ETL, bấm 13 tab rồi tự soạn tin.
Job đăng nhập portal, đọc dữ liệu các luồng ETL trong ngày, so với 14 ngày gần nhất, rồi gửi báo cáo vào nhóm Zalo lúc 21:00 mỗi ngày.

## Cách hoạt động
- Gọi thẳng API JSON mà trang web dùng (không mô phỏng trình duyệt). Lấy từng ngày một vì API cắt cứng ở 500 dòng.
- `FLOW_START_TIME` của portal là **giờ Việt Nam bị gắn nhãn `Z` nhầm**; mọi phép so sánh giờ đi qua `src/time.js`.
- Kiểm tra theo **24 giờ tính ngược từ lúc chạy** (`src/window.js`), không theo ngày lịch: luồng dời lịch qua nửa đêm
  (00:00 ↔ 23:59) không bị báo sai, và lượt 23:59 được kiểm tra ở lần chạy tối hôm sau.
- **Luật cố định quyết định có lỗi hay không** (`src/checks.js`), so với 14 ngày trước. Gemini chỉ viết 1-2 câu "Gợi ý"
  khi có lỗi/cần xem, và không thể thêm/bớt lỗi.

| Mức | Luật |
|---|---|
| 🔴 LỖI | Trạng thái khác `Success`/`Processing` (vd `Warrning`, rỗng), kèm nội dung Error details |
| 🔴 LỖI | `Processing` quá `max(60 phút, 3× thời lượng trung vị)`, hoặc đã có lỗi ORA (UI không hiện nút Error details cho Processing) |
| 🔴 LỖI | Luồng chạy đều mà trong ngày không có lượt Success nào (các lượt đều nạp dữ liệu T-1, nên có 1 lượt Success là đủ); tab không chạy; cả hệ thống không chạy (gộp 1 dòng) |
| 🟡 CẦN XEM | Cảnh báo dữ liệu có **mẫu thông điệp mới**, hoặc số cảnh báo tăng vọt (> 3× thường lệ) |
| 🟡 CẦN XEM | Nguồn ≠ đích ở luồng thường bằng nhau; đích 0 bản ghi hoặc ngoài khoảng min–max lịch sử |
| ℹ️ | Cảnh báo dữ liệu quen thuộc (`Type … and code … invalid`, `NUMBER - … invalid number format`): chỉ đếm, không tính là cảnh báo |

Tin Zalo: dòng đầu in đậm và có màu (✅ xanh / 🟡 cam / 🔴 đỏ). Ngày có lỗi 🔴 được đánh dấu "Quan trọng" và, **từ thứ Hai đến thứ Sáu**, tag những người trong `ZALO_MENTIONS` (cuối tuần vẫn báo nhưng không tag; ngày lễ chưa tính).
Lỗi còn từ những ngày trước có thêm dòng `⏰ Chưa khắc phục từ 14/11 (ngày thứ 3)`: bot chạy lại luật trên cửa sổ 24h của từng ngày trước (dữ liệu đã tải, không gọi thêm portal) để tìm ngày lỗi bắt đầu (`markErrorSince` trong `src/checks.js`). Cùng luồng lỗi ở bất kỳ dạng nào (kẹt → không chạy) hoặc cả tab không chạy được tính là cùng sự cố. Lỗi đã khắc phục thì tự biến mất khỏi phần lỗi hôm sau, nên lỗi cuối tuần mà sang thứ Hai vẫn còn sẽ được tag kèm ngày bắt đầu.

**Chạy bù** (`src/backfill.js`): ngày một luồng (có mặt ≥ 60% số ngày lịch sử) **không có lượt Success nào** là "ngày hổng" (có 1 lượt Success là đủ, vì các lượt trong ngày đều nạp dữ liệu T-1). Báo cáo ngày vẫn báo lỗi hôm đó như thường; khi luồng đã chạy lại, bot gửi **tin riêng `🔴 NHẮC CHẠY BÙ ETL`** (dòng đầu đỏ, đánh dấu Quan trọng, tag `ZALO_MENTIONS`) lúc `BACKFILL_TIME` (mặc định 09:00) **thứ Hai–thứ Sáu**, chỉ khi có việc. Tên ngày tính theo khung 24h của `REPORT_TIME` để khớp báo cáo ngày. Bot nhắc mỗi sáng cho tới khi:
- **tự nhận ra**: sau ngày hổng có lượt Success **ngoài giờ lịch** (lệch mọi khung giờ thường lệ > 60 phút, vd FIN thường 01:59, chạy bù theo lô buổi chiều) hoặc **mô tả job lạ** (vd "Job đồng bộ lại dữ liệu employee 17/08"). Portal không ghi lượt nào nạp ngày nào, nên đây là suy ra; báo một lần `🔁✅ Đã thấy chạy bù …` trong tin sáng hôm sau (chỉ có dòng này thì là tin xanh, không tag);
- **người xác nhận**: trả lời tin nhắc chạy bù hoặc tag bot, vd "FIN 14/11 đã chạy bù" / "không cần chạy bù" → công cụ `confirm_backfill`, lưu ở `BOT_DATA_DIR/backfill-acks.json` (ai, lúc nào). Hỏi "còn gì chưa chạy bù" → `list_backfill`;
- hoặc quá 14 ngày (cửa sổ lịch sử): lần nhắc cuối có ghi "(lần nhắc cuối cho dd/mm)".
Lỗi còn đang diễn ra thì chỉ nằm ở báo cáo ngày (`⏰ Chưa khắc phục từ …`), chưa vào tin nhắc chạy bù. Cloud Run Job không có sổ xác nhận nên chỉ dùng phần tự nhận ra.
Ngưỡng chỉnh trong `src/config.js`. `ERROR_KEY` (có thể là mã khách hàng) không đưa vào tin nhắn và không gửi cho AI.

## Chạy thử trên máy
```bash
npm install
cp .env.example .env     # điền PORTAL_PASS; hoặc đặt biến môi trường trực tiếp
npm test                 # test cho các luật và định dạng tin
node src/main.js --dry-run --no-ai                 # in báo cáo hôm nay, không gửi
node src/main.js --dry-run --no-ai --date=2026-09-11   # back-test một ngày cũ
```
Cờ: `--date=YYYY-MM-DD` (mặc định hôm nay giờ VN), `--dry-run` (không gửi Zalo), `--no-ai` (bỏ Gemini), `--test-zalo` (chỉ gửi một tin kiểm tra kết nối, dùng để thử Zalo).
Node không tự đọc `.env`; dùng `node --env-file=.env src/main.js ...`.

Back-test nhiều ngày (cache ở `.cache/`, mỗi ngày chỉ tải một lần): `node --env-file=.env scripts/backtest.js --from=2026-08-01 --to=2026-10-30 [--full]`.

## Zalo (một lần)
1. `node scripts/zalo-login.js` → mở `zalo-qr.png`, quét bằng **tài khoản Zalo phụ** (đã nằm trong nhóm báo cáo).
2. Script ghi `zalo-creds.json` và in danh sách nhóm kèm `groupId`.
3. `zalo-creds.json` → secret `ZALO_CREDS`; `groupId` → secret `ZALO_GROUP_ID`.

> `zca-js` là thư viện **không chính thức**: trái điều khoản Zalo, tài khoản phụ có thể bị khoá, và Zalo có thể chặn đăng nhập từ IP GCP.
> Session hết hạn thì job lỗi → chạy lại bước 1 và cập nhật secret. Nếu bị chặn IP: chạy riêng job này trên máy bạn bằng Task Scheduler.

## Triển khai GCP
`PROJECT_ID=<project> ./deploy/deploy.sh` (xem chú thích trong script để tạo 4 secret). Tạo Cloud Run Job, Cloud Scheduler 21:00 `Asia/Ho_Chi_Minh`, Gemini qua Vertex AI.
Chạy thử: `gcloud run jobs execute etl-monitor --region asia-southeast1 --wait`.

## Trợ lý ETL trên Zalo (thử nghiệm)
Một tiến trình chạy 24/7 trên VM `etl-bot` (`src/bot/`, IP cố định `etl-bot-ip`), nghe tin nhắn bằng tài khoản Zalo phụ **và tự gửi báo cáo hằng ngày** lúc `REPORT_TIME` (mặc định 21:00, gửi bù trong 2 giờ nếu lỡ, lỗi portal thì thử lại mỗi 5 phút rồi báo lỗi ngắn vào nhóm). Cloud Run Job `etl-monitor` vẫn giữ để chạy tay/`--dry-run` hoặc dự phòng khi tắt bot, nhưng **không đặt lịch**: tài khoản Zalo phụ chỉ nên đăng nhập ở một nơi.

Đổi cấu hình bot (truyền lại đủ các biến mỗi lần): `REPORT_TIME=13:30 ZALO_MENTIONS="uid:Tên" BOT_ADDRESS="uid:chị" bash deploy/bot-vm.sh`.
- **Giờ trực:** chỉ trả lời và gọi Gemini trong `BOT_HOURS` (mặc định `08:00-18:00` giờ VN, `off` = cả ngày) để đỡ tốn token. Ngoài giờ bot vẫn ghi nhật ký, ai hỏi thì nhận một tin báo "chỉ trực từ 8:00 đến 18:00" (mỗi cuộc trò chuyện một lần mỗi đêm, không gọi Gemini); việc tóm tắt nhật ký/ghi sổ tay hôm qua dời sang sau 8:00. Báo cáo hằng ngày vẫn gửi đúng `REPORT_TIME`.
- **Khi nào trả lời:** được tag trong nhóm được phép (`BOT_GROUP_IDS`, mặc định = `ZALO_GROUP_ID`), có người trích tin của bot, hoặc nhắn riêng. Chỉ thành viên nhóm báo cáo được hỏi; người lạ thì bot im lặng.
- **Báo cáo theo yêu cầu:** "check 9/9" gửi đúng mẫu báo cáo ngày; "check từ 1/9 đến 15/9" gửi bảng mỗi ngày một dòng (tối đa 31 ngày).
- **Trợ lý:** Gemini 3.5 Flash có 19 công cụ chỉ đọc portal (từng lượt chạy, Error/ETL Details, tìm lỗi theo khoảng ngày, so sánh ngày, mức bình thường của luồng, giải thích luật) và nhật ký hội thoại. Không bao giờ đưa ERROR_KEY ra.
- **Trí nhớ:** nhớ nguyên văn 48 giờ gần nhất; nhật ký 30 ngày (tóm tắt mỗi ngày + nguyên văn) phải lục bằng công cụ; quá 30 ngày thì quên. Bot ghi lại lúc mình có mặt để biết "hôm đó em không có mặt". Nhắn "quên đi" để xóa trí nhớ cuộc trò chuyện.

**Captcha hóa đơn điện tử (thử nghiệm):** nhắn "lấy captcha" thì bot mở `hoadondientu.gdt.gov.vn` bằng Chromium headless (Playwright), bấm "Đăng nhập", chụp ảnh captcha và gửi vào chat kèm một dòng chú thích bên dưới (`src/bot/gdt.js`, công cụ `get_gdt_captcha`). Bot **không đọc/giải** captcha; phiên trình duyệt giữ mở 3 phút để bước nhập mã làm tiếp. Cần `npx playwright install chromium` ở nơi chạy bot (VM chưa cài). Thử không cần Zalo: `node scripts/gdt-captcha.js out.png` (`GDT_HEADLESS=0` để xem trình duyệt; `GDT_BROWSER_PATH` trỏ tới Chrome/Edge có sẵn).

Hỏi thử trên máy, không gửi Zalo (dùng dữ liệu đã cache ở `.cache/`):
```
node scripts/bot-ask.js --now=2026-10-30T22:00 "check ngày 9/9" "SALES hôm đó lỗi gì, hết chưa?"
```
Triển khai/cập nhật VM: `bash deploy/bot-vm.sh`. Xem log: `gcloud compute ssh etl-bot --zone asia-southeast1-b -- sudo journalctl -u etl-bot -f`. Tắt: `gcloud compute instances stop etl-bot --zone asia-southeast1-b`.

**Chỉ một nơi được giữ kết nối nghe của tài khoản Zalo phụ:** không chạy bot ở máy khác cùng lúc với VM, và không mở Zalo Web bằng tài khoản phụ. Nếu phiên Zalo hết hạn, bot dừng hẳn (mã thoát 3, không thử lại); quét QR lại bằng `node scripts/zalo-login.js`, rồi chạy `gcloud secrets versions add ZALO_CREDS --data-file=zalo-creds.json` và khởi động lại VM.

## Đo chất lượng, theo dõi và sao lưu
- **Eval** (`evals/`): `node --env-file=.env evals/run.js --runs=3` chạy 17 tình huống với Gemini thật trên dữ liệu tổng hợp (không đụng portal/Zalo, không tạo lịch thật). Mỗi tình huống chấm hành vi: gọi đúng công cụ, không gửi báo cáo khi chỉ hỏi có/không, đặt họp phải qua bản nháp, không lộ `ERROR_KEY`... In tỉ lệ đạt, số tình huống đạt ở mọi lượt (độ ổn định), độ trễ và token trung bình; chi tiết kèm trace ở `evals/results/`. Chạy trước mỗi lần đổi prompt, đổi luật định tuyến hay đổi model; `--min=0.9` để chặn khi tỉ lệ đạt dưới 90%. Câu trả lời bằng chữ (14/17 tình huống) còn được một **giám khảo LLM** (`evals/judge.js`, mặc định Gemini 3.1 Pro ở region global, đổi bằng `EVAL_JUDGE_MODEL`/`EVAL_JUDGE_LOCATION`) chấm độ đúng 1–5 so với đáp án tham chiếu trong `evals/cases.js` và liệt kê khẳng định vô căn cứ so với dữ liệu công cụ; đạt khi đúng ≥ 4 và không có khẳng định vô căn cứ. Đổi giám khảo hay đáp án tham chiếu thì chạy `--calibrate` (10 câu trả lời đã gán nhãn, phải khớp 10/10). `--no-judge` để chỉ chấm bằng luật.
- **Trace**: mỗi lượt trả lời ghi một dòng vào `BOT_DATA_DIR/traces/YYYY-MM-DD.jsonl` (luật định tuyến, từng lần gọi Gemini với độ trễ/token/số lần thử lại, từng công cụ với thời gian/lỗi, hàng rào nào đã can thiệp, kết cục). Giữ 30 ngày. Xem tổng hợp: `sudo -u etlbot node /opt/etl-bot/scripts/trace-stats.js --dir=/var/lib/etl-bot --days=7`.
- **Gọi Gemini chịu lỗi**: lỗi 429/5xx/mạng được thử lại tối đa 3 lần (chờ tăng dần, có jitter); hết thời gian chờ thì không thử lại.
- **Bản nháp họp** lưu ở `BOT_DATA_DIR/meeting-drafts.json`: bot khởi động lại giữa lúc soạn nháp và lúc người ta "ok" vẫn đặt được.
- **Sao lưu trí nhớ**: timer `etl-bot-backup.timer` chép `/var/lib/etl-bot` lên `gs://<bucket>/data` mỗi giờ (chỉ chép thêm, không xóa bên GCS). VM mới có đĩa trống thì startup script tự khôi phục từ đó trước khi bật bot.
- **Giám sát**: (1) bot gửi heartbeat + trạng thái kết nối Zalo lên Cloud Monitoring mỗi phút; hai chính sách cảnh báo gửi **email** khi mất heartbeat 10 phút (bot chết, VM tắt, đăng nhập Zalo hỏng) hoặc Zalo mất kết nối 15 phút — tạo một lần bằng `PROJECT=<project> ALERT_EMAIL=<email> bash deploy/monitoring.sh` (chạy lại được). (2) Mỗi 15 phút bot đọc trace và **nhắn Zalo riêng** cho `BOT_ADMIN_UIDS` khi: ≥20% lượt trong 1 giờ lỗi Gemini, p95 độ trễ 1 giờ > 30s, ≥10% lượt trong 24 giờ hỏng (fallback/hết bước/lỗi), hoặc token 24 giờ > max(2× trung bình 7 ngày, 500k); nhắc lại mỗi 6 giờ nếu còn, báo "đã ổn lại" khi hết. Sáng thứ Hai 08:30 gửi tổng kết 7 ngày. Tắt heartbeat khi chạy ở máy cá nhân: `BOT_HEARTBEAT=off`.
