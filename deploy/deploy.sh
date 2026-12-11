#!/usr/bin/env bash
# Triển khai Cloud Run Job + Cloud Scheduler (chạy 21:00 giờ VN mỗi ngày).
# Dùng:  PROJECT_ID=my-project ./deploy/deploy.sh
# Yêu cầu: đã `gcloud auth login`; đã tạo 4 secret (xem bước 2 bên dưới).
set -euo pipefail

: "${PROJECT_ID:?Đặt PROJECT_ID}"
REGION="${REGION:-asia-southeast1}"
JOB=etl-monitor
SA="etl-monitor-sa@${PROJECT_ID}.iam.gserviceaccount.com"
gcloud config set project "$PROJECT_ID"

# 1. Bật API
gcloud services enable run.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com   aiplatform.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com

# Danh tính chạy job. Mặc định dùng service account compute của project (đã có Editor + secretAccessor).
# Muốn least-privilege: nhờ admin tạo SA riêng và gán roles/secretmanager.secretAccessor + roles/aiplatform.user,
# rồi đặt RUN_SA=<email> khi chạy script.
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
SA="${RUN_SA:-${PROJECT_NUMBER}-compute@developer.gserviceaccount.com}"

# 2. Secrets: tạo một lần, giá trị đọc từ stdin để không lộ trong lịch sử lệnh. Ví dụ:
#    printf '%s' '<portal-user>'            | gcloud secrets create PORTAL_USER --data-file=-
#    read -rs P && printf '%s' "$P"         | gcloud secrets create PORTAL_PASS --data-file=-
#    gcloud secrets create ZALO_CREDS --data-file=zalo-creds.json
#    printf '%s' '<groupId>'                | gcloud secrets create ZALO_GROUP_ID --data-file=-
#  Đổi giá trị về sau: gcloud secrets versions add TÊN --data-file=-
#  Nếu dùng RUN_SA riêng, cần cấp secretAccessor trên từng secret cho SA đó.
SECRETS="PORTAL_USER=PORTAL_USER:latest,PORTAL_PASS=PORTAL_PASS:latest"
if gcloud secrets describe ZALO_CREDS >/dev/null 2>&1 && gcloud secrets describe ZALO_GROUP_ID >/dev/null 2>&1; then
  SECRETS="$SECRETS,ZALO_CREDS=ZALO_CREDS:latest,ZALO_GROUP_ID=ZALO_GROUP_ID:latest"
else
  echo "Chưa có secret ZALO_CREDS/ZALO_GROUP_ID: job sẽ chỉ chạy được với --dry-run, và Scheduler sẽ KHÔNG được tạo."
  NO_SCHEDULE=1
fi

# 3. Build + deploy Job
gcloud run jobs deploy "$JOB" --source . --region "$REGION" --service-account "$SA" \
  --set-secrets "$SECRETS" \
  --set-env-vars "GOOGLE_CLOUD_PROJECT=${PROJECT_ID},GOOGLE_CLOUD_LOCATION=${REGION},GEMINI_MODEL=${GEMINI_MODEL:-gemini-3.5-flash}" \
  --task-timeout 15m --max-retries 1

# 4. Lịch chạy 21:00 hằng ngày giờ Việt Nam (chỉ khi đã có Zalo)
if [ "${NO_SCHEDULE:-0}" = 1 ]; then echo "Bỏ qua Scheduler."; exit 0; fi
URI="https://${REGION}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${PROJECT_ID}/jobs/${JOB}:run"
gcloud scheduler jobs create http etl-monitor-daily --location "$REGION" \
  --schedule "0 21 * * *" --time-zone "Asia/Ho_Chi_Minh" --http-method POST --uri "$URI" \
  --oauth-service-account-email "$SA" 2>/dev/null \
|| gcloud scheduler jobs update http etl-monitor-daily --location "$REGION" \
  --schedule "0 21 * * *" --time-zone "Asia/Ho_Chi_Minh" --http-method POST --uri "$URI" \
  --oauth-service-account-email "$SA"

echo "Xong. Chạy thử không gửi Zalo:  gcloud run jobs execute $JOB --region $REGION --args=src/main.js,--dry-run --wait"
echo "Cảnh báo khi job thất bại: tạo alert trên Cloud Monitoring với metric run.googleapis.com/job/completed_task_attempt_count (result=failed) -> email."
