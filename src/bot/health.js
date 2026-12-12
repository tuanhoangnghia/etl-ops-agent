// Heartbeat gửi lên Google Cloud Monitoring (custom metric) mỗi phút, để "người canh" nằm NGOÀI VM:
// bot chết, VM tắt hay phiên Zalo hết hạn (bot dừng hẳn) thì heartbeat mất và chính sách cảnh báo
// trong Cloud Monitoring gửi email (tạo bằng deploy/monitoring.sh). Chỉ chạy trên GCE: lấy token của
// service account từ metadata server, gọi thẳng REST API, không thêm thư viện.
//   custom.googleapis.com/etl_bot/heartbeat       = 1 mỗi phút bot còn chạy
//   custom.googleapis.com/etl_bot/zalo_connected  = 1/0 theo trạng thái listener Zalo
const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
export const METRICS = { heartbeat: 'custom.googleapis.com/etl_bot/heartbeat', zalo: 'custom.googleapis.com/etl_bot/zalo_connected' };

/** Thân request timeSeries.create cho một lần gửi. */
export function timeSeriesBody(project, { zaloConnected }, nowMs) {
  const point = (v) => [{ interval: { endTime: new Date(nowMs).toISOString() }, value: { int64Value: String(v) } }];
  const resource = { type: 'global', labels: { project_id: project } };
  return {
    timeSeries: [
      { metric: { type: METRICS.heartbeat }, resource, points: point(1) },
      { metric: { type: METRICS.zalo }, resource, points: point(zaloConnected ? 1 : 0) },
    ],
  };
}

/**
 * project: GCP project; state(): { zaloConnected }. Trả về { beat, start, stop }.
 * Lỗi gửi chỉ ghi log (tối đa mỗi giờ một dòng), không bao giờ làm bot dừng.
 */
export function createHeartbeat({ project, state, fetchImpl = fetch, now = () => Date.now(), intervalMs = 60_000, log = console.log }) {
  let token = null;
  let timer = null;
  let lastErrorLog = 0;

  async function accessToken() {
    if (token && now() < token.expiresAt) return token.value;
    const res = await fetchImpl(METADATA, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`metadata server ${res.status}`);
    const j = await res.json();
    token = { value: j.access_token, expiresAt: now() + (Number(j.expires_in) - 60) * 1000 };
    return token.value;
  }

  async function beat() {
    try {
      const res = await fetchImpl(`https://monitoring.googleapis.com/v3/projects/${project}/timeSeries`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(timeSeriesBody(project, state(), now())),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Cloud Monitoring ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return true;
    } catch (err) {
      if (now() - lastErrorLog > 3600e3) {
        lastErrorLog = now();
        log('Không gửi được heartbeat:', err.message);
      }
      if (/40[13]/.test(String(err.message))) token = null;
      return false;
    }
  }

  return {
    beat,
    start() {
      beat();
      timer = setInterval(beat, intervalMs);
    },
    stop() {
      clearInterval(timer);
    },
  };
}
