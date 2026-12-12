#!/usr/bin/env bash
# Triển khai TRỢ LÝ ETL (bot Zalo nghe/trả lời tin nhắn) lên một VM GCE. Chạy lại để cập nhật code.
# Bot cũng tự gửi báo cáo hằng ngày (REPORT_TIME). Cloud Run Job etl-monitor vẫn triển khai bằng deploy/deploy.sh
# nhưng KHÔNG đặt lịch, để tài khoản Zalo phụ chỉ đăng nhập ở một nơi.
# Lưu ý: mỗi lần chạy script, các biến dưới đây ghi đè cấu hình trên VM — nhớ truyền lại nếu đã đặt.
#
# Dùng:  bash deploy/bot-vm.sh
#   PROJECT, ZONE, VM, MACHINE, BUCKET: ghi đè nếu cần
#   BOT_GROUP_IDS="id1,id2": nhóm bot được trả lời (mặc định = secret ZALO_GROUP_ID)
#   BOT_ADDRESS="uid1:anh,uid2:chị": chỉ định cách xưng hô (mặc định lấy giới tính trên hồ sơ Zalo)
#   REPORT_TIME="13:30": giờ bot gửi báo cáo hằng ngày (giờ VN), "off" để tắt
#   BACKFILL_TIME="09:00": giờ gửi tin nhắc chạy bù (thứ Hai–thứ Sáu, chỉ khi có việc), "off" để tắt
#   ZALO_MENTIONS="uid1:Tên A,uid2:Tên B": người được tag khi báo cáo có lỗi 🔴 (chỉ thứ Hai–thứ Sáu)
#   BOT_HOURS="08:00-18:00": giờ bot trả lời/gọi Gemini (giờ VN), "off" = trực cả ngày
#   BOT_ADMIN_UIDS="uid1,uid2": người nhận cảnh báo giám sát + tổng kết tuần qua Zalo riêng (rỗng = tắt)
#   Cảnh báo bot chết/mất Zalo qua email: chạy riêng deploy/monitoring.sh (một lần)
set -euo pipefail

PROJECT="${PROJECT:?Đặt PROJECT=<gcp-project-id>}"
ZONE="${ZONE:-asia-southeast1-b}"
VM="${VM:-etl-bot}"
MACHINE="${MACHINE:-e2-small}"
BUCKET="${BUCKET:-gs://${PROJECT}-etl-bot}"
BOT_GROUP_IDS="${BOT_GROUP_IDS:-}"
BOT_ADDRESS="${BOT_ADDRESS:-}"
REPORT_TIME="${REPORT_TIME:-13:30}"
BACKFILL_TIME="${BACKFILL_TIME:-09:00}"
ZALO_MENTIONS="${ZALO_MENTIONS:-}"
BOT_HOURS="${BOT_HOURS:-08:00-18:00}"
BOT_ADMIN_UIDS="${BOT_ADMIN_UIDS:-}"

cd "$(dirname "$0")/.."

gcloud services enable compute.googleapis.com storage.googleapis.com monitoring.googleapis.com --project "$PROJECT"

if ! gcloud storage buckets describe "$BUCKET" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets create "$BUCKET" --project "$PROJECT" --location asia-southeast1 --uniform-bucket-level-access
fi

# Gói code (không gồm node_modules, cache, credentials, test) đưa lên GCS; VM tự lấy về khi khởi động.
TMP="$(mktemp -d)"
tar czf "$TMP/bot.tgz" package.json package-lock.json src scripts/trace-stats.js deploy/etl-bot.service deploy/etl-bot-backup.service deploy/etl-bot-backup.timer deploy/bot-secrets.sh
gcloud storage cp "$TMP/bot.tgz" "$BUCKET/bot.tgz" --project "$PROJECT"
rm -rf "$TMP"

# ^;^ đổi dấu phân cách metadata sang ";" vì BOT_GROUP_IDS có thể chứa dấu phẩy
META="^;^bundle=$BUCKET/bot.tgz;bot-group-ids=$BOT_GROUP_IDS;bot-address=$BOT_ADDRESS;report-time=$REPORT_TIME;backfill-time=$BACKFILL_TIME;zalo-mentions=$ZALO_MENTIONS;bot-hours=$BOT_HOURS;bot-admin-uids=$BOT_ADMIN_UIDS;backup=$BUCKET/data"

if gcloud compute instances describe "$VM" --zone "$ZONE" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud compute instances add-metadata "$VM" --zone "$ZONE" --project "$PROJECT" \
    --metadata-from-file startup-script=deploy/bot-startup.sh --metadata "$META"
  # khởi động lại để startup script lấy code mới (tắt êm: systemd dừng bot trước, nhật ký không hỏng)
  gcloud compute instances stop "$VM" --zone "$ZONE" --project "$PROJECT"
  gcloud compute instances start "$VM" --zone "$ZONE" --project "$PROJECT"
else
  # IP cố định để Zalo luôn thấy cùng một địa chỉ (tạo một lần, giữ cả khi VM tắt)
  if ! gcloud compute addresses describe etl-bot-ip --region asia-southeast1 --project "$PROJECT" >/dev/null 2>&1; then
    gcloud compute addresses create etl-bot-ip --region asia-southeast1 --project "$PROJECT"
  fi
  # SA mặc định của Compute (đã có quyền đọc secret + Vertex AI); không mở cổng nào ngoài SSH mặc định
  gcloud compute instances create "$VM" --zone "$ZONE" --project "$PROJECT" \
    --machine-type "$MACHINE" --image-family debian-12 --image-project debian-cloud \
    --boot-disk-size 10GB --scopes cloud-platform --address etl-bot-ip \
    --metadata-from-file startup-script=deploy/bot-startup.sh --metadata "$META"
fi

cat <<EOF

Đã triển khai. VM cần ~2-3 phút lần đầu để cài Node và chạy bot.
Xem log (không cần SSH):  gcloud compute instances get-serial-port-output $VM --zone $ZONE --project $PROJECT | grep etl-bot | tail -50
Xem log trực tiếp (SSH):   gcloud compute ssh $VM --zone $ZONE --project $PROJECT -- sudo journalctl -u etl-bot -f
Tạm tắt bot (ngừng tính tiền máy): gcloud compute instances stop $VM --zone $ZONE --project $PROJECT
EOF
