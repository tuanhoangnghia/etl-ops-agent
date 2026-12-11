#!/bin/bash
# systemd chạy file này bằng root trước khi bật bot: lấy secrets từ Secret Manager ra thư mục
# chỉ user etlbot đọc được (/run nằm trên RAM, mất khi tắt máy). Bot đọc qua SECRETS_DIR.
set -euo pipefail
PROJECT="$(curl -sf -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/project/project-id)"
DIR=/run/etl-bot/secrets
mkdir -p "$DIR"
chmod 700 "$DIR"
for name in PORTAL_USER PORTAL_PASS ZALO_CREDS ZALO_GROUP_ID; do
  gcloud secrets versions access latest --secret="$name" --project="$PROJECT" > "$DIR/$name"
done
# tùy chọn: chưa tạo secret thì bot chạy không có tính năng đó
for name in GOOGLE_CALENDAR_CREDS; do
  gcloud secrets versions access latest --secret="$name" --project="$PROJECT" > "$DIR/$name" 2>/dev/null || rm -f "$DIR/$name"
done
chmod 600 "$DIR"/*
chown -R etlbot:etlbot "$DIR"
