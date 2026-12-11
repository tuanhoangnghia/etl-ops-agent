export const SOURCES = [
  'PLANNING', 'REVENUE', 'SURVEY', 'CRM_HUB', 'MARKETING', 'PROC', 'ASSET',
  'FIN', 'TIMESHEET', 'HRM', 'BOOKING', 'SALES', 'DATAHUB',
];

export const THRESHOLDS = {
  historyDays: 14,
  // một luồng/tab được coi là "chạy đều" nếu xuất hiện trong >= tỉ lệ này số ngày lịch sử
  regularShare: 0.8,
  // luồng/tab đã chạy đều ít nhất chừng này ngày rồi ngừng hẳn vẫn coi là "chạy đều" (để vẫn báo "không chạy")
  minRegularDaysBeforeStop: 3,
  minProcessingMinutes: 60,
  processingDurationFactor: 3,
  volumeLowRatio: 0.3,
  volumeHighRatio: 3,
  // chỉ xét bất thường khối lượng khi giá trị lớn nhất lịch sử đủ lớn, tránh nhiễu ở bảng nhỏ
  volumeMinMax: 20,
  // cảnh báo dữ liệu: số ngày có cờ gần nhất dùng làm "quen thuộc", và ngưỡng tăng vọt
  dataHistoryDays: 7,
  dataSpikeFactor: 3,
  dataSpikeMin: 50,
  // luồng lịch sử lệch source/target quá tỉ lệ này thì coi là "luôn lệch", bỏ qua
  mismatchAlwaysShare: 0.2,
  // chạy bù: luồng có mặt >= tỉ lệ này số ngày lịch sử thì ngày không có lượt Success nào được coi là "ngày hổng"
  // (thấp hơn regularShare vì chính các đợt ngừng dài làm luồng mất tính "chạy đều")
  backfillShare: 0.6,
  // lượt chạy lệch mọi khung giờ thường lệ quá số phút này (hoặc mô tả job lạ) = chạy tay / chạy bù
  offScheduleMinutes: 60,
  // khung giờ (30 phút) xuất hiện ở >= tỉ lệ này số ngày thì là giờ chạy thường lệ; mô tả job chiếm >= tỉ lệ này số lượt là thường lệ
  scheduleSlotShare: 0.3,
  usualJobDescShare: 0.2,
  // API portal cắt cứng ở số dòng này
  apiRowCap: 500,
};

export function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

export function requireEnv(name) {
  const v = env(name);
  if (!v) throw new Error(`Thiếu biến môi trường ${name}`);
  return v;
}

export const PORTAL_URL = env('PORTAL_URL', 'https://portal.example.com');

// Đường dẫn API của portal; {date}, {source}, {jobId}, {flowId} được thay khi gọi.
export const PORTAL_PATHS = {
  flows: env('PORTAL_FLOWS_PATH', '/api/etl/flows/{date}/{source}'),
  errors: env('PORTAL_ERRORS_PATH', '/api/etl/runs/{jobId}/{flowId}/errors'),
  warnings: env('PORTAL_WARNINGS_PATH', '/api/etl/runs/{jobId}/{flowId}/warnings'),
};
