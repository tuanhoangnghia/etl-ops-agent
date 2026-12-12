import { THRESHOLDS, SOURCES } from '../../config.js';
import { addDays } from '../../time.js';
import { tool, P, matchSource, runKey, flowName } from './common.js';

const T = THRESHOLDS;

export const RULES = `Bộ luật kiểm tra (quyết định lỗi/không lỗi, không dùng AI). Khung kiểm tra: 24 giờ tính đến giờ kiểm tra (21:00).
Mức "bình thường" lấy từ ${T.historyDays} ngày trước đó; luồng/tab "chạy đều" = có mặt ≥ ${T.regularShare * 100}% số ngày, hoặc đã chạy đều (≥ ${T.regularShare * 100}% số ngày, ít nhất ${T.minRegularDaysBeforeStop} ngày) rồi mới ngừng; luồng đang ngừng được so với số lượt lúc còn chạy, nên ngừng lâu vẫn bị báo "không chạy" cho tới khi ra khỏi ${T.historyDays} ngày.
🔴 LỖI:
- Toàn hệ thống / tab không có lượt chạy nào trong khi thường ngày có.
- Luồng chạy đều mà trong khung 24h không có lượt Success nào (không chạy, hoặc các lượt đều lỗi/kẹt). Các lượt trong ngày đều nạp dữ liệu ngày T-1 (lượt sau chỉ chạy lại), nên có 1 lượt Success là đủ, thiếu các lượt còn lại không tính là lỗi.
- Chạy bù: ngày một luồng chạy đều không có lượt Success nào là ngày cần chạy bù; có 1 lượt Success là đủ.
- Kẹt Processing: chạy quá max(${T.minProcessingMinutes} phút, ${T.processingDurationFactor} × thời lượng trung vị), trong đó thời lượng trung vị là median (giá trị ở giữa, KHÔNG phải trung bình) thời lượng các lượt Success của luồng trong ${T.historyDays} ngày trước; hoặc đang Processing mà đã có lỗi trong Error details (portal không hiện nút này cho Processing).
- Trạng thái khác Success/Processing (ví dụ Warrning, rỗng) — kèm Error details.
🟡 CẦN XEM:
- Nguồn ≠ đích ở luồng mà lịch sử gần như luôn bằng nhau (lệch ≤ ${T.mismatchAlwaysShare * 100}% số lượt); luồng vốn hay lệch thì bỏ qua.
- Số bản ghi đích = 0 khi thường > 0, hoặc < ${T.volumeLowRatio} × min / > ${T.volumeHighRatio} × max của lịch sử (chỉ xét luồng có max ≥ ${T.volumeMinMax}).
- Cảnh báo dữ liệu (ETL Details), so MẪU thông điệp với lịch sử ${T.historyDays} ngày của cả tab: mẫu chưa từng có ("kiểu mới"), mẫu vắng hơn ${T.dataHistoryDays} ngày rồi quay lại ("xuất hiện lại sau N ngày vắng"), hoặc số dòng tăng vọt > max(${T.dataSpikeMin}, ${T.dataSpikeFactor} × trung vị).
ℹ️ CHỈ GHI CHÚ: cảnh báo dữ liệu theo mẫu quen thuộc (lặp lại hằng ngày), luồng đang Processing chưa quá ngưỡng.
Tab REVENUE và MARKETING chưa từng có dữ liệu nên không bị tính là thiếu.`;

export const explainRules = tool(
  'explain_rules',
  'Mô tả bộ luật kiểm tra và các ngưỡng đang dùng. Dùng khi được hỏi vì sao một thứ bị/không bị tính là lỗi.',
  {},
  [],
  async () => ({ rules: RULES }),
);

export const listFlows = tool(
  'list_flows',
  'Danh mục các luồng của từng tab (theo 7 ngày gần nhất): tên tích hợp, nguồn, bảng đích, số ngày có chạy, số lượt trung bình/ngày.',
  { source: P.source },
  [],
  async (ctx, { source }) => {
    const today = ctx.data.today();
    const seen = new Map();
    for (let i = 0; i < 7; i++) {
      const d = addDays(today, -i);
      const perDay = new Set();
      for (const f of (await ctx.data.loadDay(d)).filter((x) => matchSource(x, source))) {
        const k = runKey(f);
        const s = seen.get(k) || { tab: f.SRC, integration: f.INTEGRATION_NAME, source: f.SOURCE_DATA, target: flowName(f), days: 0, runs: 0 };
        s.runs += 1;
        if (!perDay.has(k)) {
          s.days += 1;
          perDay.add(k);
        }
        seen.set(k, s);
      }
    }
    const flows = [...seen.values()].map((s) => ({ ...s, runs_per_day: Math.round((s.runs / Math.max(1, s.days)) * 10) / 10 }))
      .sort((a, b) => a.tab.localeCompare(b.tab) || a.target.localeCompare(b.target));
    return { tabs: source ? [String(source).toUpperCase()] : SOURCES, flows };
  },
);
