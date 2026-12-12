#!/bin/bash
# Startup script của VM etl-bot (chạy bằng root mỗi lần VM khởi động):
# cài Node 20 nếu chưa có, lấy bản code mới nhất từ GCS, chạy bot bằng systemd.
set -euo pipefail

meta() { curl -sf -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1" || true; }
BUNDLE="$(meta bundle)"

if ! node -v 2>/dev/null | grep -qE '^v(2[0-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

id etlbot >/dev/null 2>&1 || useradd --system --home-dir /var/lib/etl-bot --shell /usr/sbin/nologin etlbot

rm -rf /opt/etl-bot.new
mkdir -p /opt/etl-bot.new
gcloud storage cp "$BUNDLE" /tmp/bot.tgz
tar xzf /tmp/bot.tgz -C /opt/etl-bot.new
(cd /opt/etl-bot.new && npm ci --omit=dev --no-audit --no-fund)
# Chromium headless cho tính năng lấy captcha hóa đơn điện tử (src/bot/gdt.js). Cài ngoài /opt/etl-bot (thư mục
# này bị thay mỗi lần boot) để không tải lại; đã có đúng bản thì bỏ qua. Lỗi ở đây KHÔNG được làm bot không chạy.
export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
(cd /opt/etl-bot.new && node_modules/.bin/playwright install --with-deps chromium) \
  || echo "CẢNH BÁO: không cài được Chromium, bot vẫn chạy nhưng không lấy được captcha hóa đơn điện tử"
rm -rf /opt/etl-bot
mv /opt/etl-bot.new /opt/etl-bot

mkdir -p /etc/etl-bot
echo "BOT_GROUP_IDS=$(meta bot-group-ids)" > /etc/etl-bot/env
echo "BOT_ADDRESS=$(meta bot-address)" >> /etc/etl-bot/env
echo "REPORT_TIME=$(meta report-time)" >> /etc/etl-bot/env
echo "BACKFILL_TIME=$(meta backfill-time)" >> /etc/etl-bot/env
echo "ZALO_MENTIONS=$(meta zalo-mentions)" >> /etc/etl-bot/env
echo "BOT_HOURS=$(meta bot-hours)" >> /etc/etl-bot/env
echo "BOT_ADMIN_UIDS=$(meta bot-admin-uids)" >> /etc/etl-bot/env
echo "PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright" >> /etc/etl-bot/env
BACKUP_URI="$(meta backup)"
echo "BACKUP_URI=$BACKUP_URI" >> /etc/etl-bot/env

# Máy mới (đĩa trống): khôi phục trí nhớ của bot (nhật ký, sổ tay, trace, bản nháp) từ bản sao lưu trên GCS.
mkdir -p /var/lib/etl-bot
if [ -n "$BACKUP_URI" ] && [ -z "$(ls -A /var/lib/etl-bot)" ]; then
  gcloud storage rsync --recursive "$BACKUP_URI" /var/lib/etl-bot \
    || echo "CẢNH BÁO: không khôi phục được trí nhớ từ $BACKUP_URI, bot chạy với trí nhớ trống"
fi
chown -R etlbot:etlbot /var/lib/etl-bot

install -m 644 /opt/etl-bot/deploy/etl-bot.service /etc/systemd/system/etl-bot.service
install -m 644 /opt/etl-bot/deploy/etl-bot-backup.service /etc/systemd/system/etl-bot-backup.service
install -m 644 /opt/etl-bot/deploy/etl-bot-backup.timer /etc/systemd/system/etl-bot-backup.timer
systemctl daemon-reload
# sao lưu trí nhớ lên GCS mỗi giờ (BACKUP_URI rỗng thì service tự bỏ qua)
systemctl enable --now etl-bot-backup.timer
# không để systemd tự bật bot lúc khởi động (sẽ chạy code cũ rồi bị khởi động lại = đăng nhập Zalo 2 lần);
# script này chạy mỗi lần boot và bật bot sau khi đã có code mới
systemctl disable etl-bot >/dev/null 2>&1 || true
systemctl restart etl-bot
