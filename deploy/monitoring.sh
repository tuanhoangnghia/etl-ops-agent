#!/usr/bin/env bash
# Cảnh báo "bot còn sống không" bằng Cloud Monitoring, gửi EMAIL. Phải đặt ngoài VM vì bot chết thì không tự báo được.
# Bot gửi heartbeat mỗi phút (src/bot/health.js); script này tạo:
#   1) kênh email nhận cảnh báo
#   2) chính sách "mất heartbeat": không có heartbeat 10 phút (bot crash, VM tắt, đăng nhập Zalo hỏng nên bot dừng hẳn)
#   3) chính sách "mất kết nối Zalo": bot vẫn chạy nhưng listener Zalo ngắt quá 15 phút (bị đá phiên, mạng...)
# Chạy SAU khi bot đã chạy ít nhất vài phút (metric phải tồn tại trước). Chạy lại được: chính sách có sẵn thì cập nhật.
#
# Dùng:  PROJECT=my-project ALERT_EMAIL=oncall@example.com bash deploy/monitoring.sh
#   PROJECT (bắt buộc), ZONE: như deploy/bot-vm.sh
set -euo pipefail

PROJECT="${PROJECT:?Đặt PROJECT=<gcp-project-id>}"
ALERT_EMAIL="${ALERT_EMAIL:?Đặt ALERT_EMAIL=<email nhận cảnh báo>}"
ZONE="${ZONE:-asia-southeast1-b}"
API="https://monitoring.googleapis.com/v3/projects/$PROJECT"
TOKEN="$(gcloud auth print-access-token)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cd "$(dirname "$0")/.."
gcloud services enable monitoring.googleapis.com --project "$PROJECT"

# Kênh email: tìm theo địa chỉ, chưa có thì tạo.
CHANNEL="$(curl -sf -H "Authorization: Bearer $TOKEN" "$API/notificationChannels?pageSize=500" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=(JSON.parse(s||"{}").notificationChannels||[]).find(x=>x.type==="email"&&x.labels?.email_address===process.argv[1]);process.stdout.write(c?c.name:"")})' "$ALERT_EMAIL")"
if [ -z "$CHANNEL" ]; then
  CHANNEL="$(curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$API/notificationChannels" \
    -d "{\"type\":\"email\",\"displayName\":\"ETL bot – $ALERT_EMAIL\",\"labels\":{\"email_address\":\"$ALERT_EMAIL\"}}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).name))')"
  echo "Đã tạo kênh email $ALERT_EMAIL"
fi

LOGS="gcloud compute ssh etl-bot --zone $ZONE --project $PROJECT -- sudo journalctl -u etl-bot -n 100"

cat > "$TMP/heartbeat.json" <<EOF
{
  "displayName": "ETL bot – mất heartbeat",
  "combiner": "OR",
  "conditions": [{
    "displayName": "Không có heartbeat trong 10 phút",
    "conditionAbsent": {
      "filter": "metric.type=\"custom.googleapis.com/etl_bot/heartbeat\" AND resource.type=\"global\"",
      "aggregations": [{ "alignmentPeriod": "300s", "perSeriesAligner": "ALIGN_COUNT" }],
      "duration": "600s",
      "trigger": { "count": 1 }
    }
  }],
  "notificationChannels": ["$CHANNEL"],
  "alertStrategy": { "autoClose": "1800s" },
  "documentation": {
    "mimeType": "text/markdown",
    "content": "Bot Zalo ETL không gửi heartbeat 10 phút: bot đã dừng, VM tắt hoặc đăng nhập Zalo hỏng (bot thoát mã 3, systemd không tự chạy lại).\n\nKiểm tra: \`$LOGS\`\n\nVM tắt: \`gcloud compute instances start etl-bot --zone $ZONE --project $PROJECT\`. Lỗi đăng nhập Zalo: cập nhật secret phiên Zalo rồi chạy lại deploy/bot-vm.sh."
  }
}
EOF

cat > "$TMP/zalo.json" <<EOF
{
  "displayName": "ETL bot – mất kết nối Zalo",
  "combiner": "OR",
  "conditions": [{
    "displayName": "Listener Zalo ngắt hơn 15 phút",
    "conditionThreshold": {
      "filter": "metric.type=\"custom.googleapis.com/etl_bot/zalo_connected\" AND resource.type=\"global\"",
      "aggregations": [{ "alignmentPeriod": "60s", "perSeriesAligner": "ALIGN_MAX" }],
      "comparison": "COMPARISON_LT",
      "thresholdValue": 1,
      "duration": "900s",
      "trigger": { "count": 1 }
    }
  }],
  "notificationChannels": ["$CHANNEL"],
  "alertStrategy": { "autoClose": "1800s" },
  "documentation": {
    "mimeType": "text/markdown",
    "content": "Bot vẫn chạy nhưng không nhận được tin Zalo hơn 15 phút. Hay gặp nhất: tài khoản Zalo phụ đang được mở ở Zalo Web/máy khác và đá phiên của bot ra (bot tự thử lại mỗi 5 phút).\n\nKiểm tra: \`$LOGS\` (tìm 'listener ngắt kết nối'). Đóng Zalo Web của tài khoản phụ; nếu vẫn không lên thì chạy lại deploy/bot-vm.sh."
  }
}
EOF

for f in heartbeat zalo; do
  NAME="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).displayName)' "$TMP/$f.json")"
  EXISTING="$(gcloud monitoring policies list --project "$PROJECT" --filter="displayName=\"$NAME\"" --format='value(name)' | head -1)"
  if [ -n "$EXISTING" ]; then
    gcloud monitoring policies update "$EXISTING" --project "$PROJECT" --policy-from-file="$TMP/$f.json" >/dev/null
    echo "Đã cập nhật chính sách: $NAME"
  else
    gcloud monitoring policies create --project "$PROJECT" --policy-from-file="$TMP/$f.json" >/dev/null
    echo "Đã tạo chính sách: $NAME"
  fi
done

cat <<EOF

Xong. Email cảnh báo gửi tới $ALERT_EMAIL.
Xem/tắt tạm: https://console.cloud.google.com/monitoring/alerting?project=$PROJECT
Thử: tắt VM (gcloud compute instances stop etl-bot ...) thì ~10-15 phút sau sẽ có email.
EOF
