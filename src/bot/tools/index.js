import { fit } from './common.js';
import { checkDay, tabSummary, rangeStats } from './overview.js';
import { listRuns, getRun } from './runs.js';
import { runDetails, searchErrors, dataWarningPatterns } from './errors.js';
import { flowHistory, compareDays, flowBaseline } from './compare.js';
import { explainRules, listFlows } from './explain.js';
import { recallDay, readConversation, searchConversation, forgetConversation } from './memory.js';
import { rememberPerson, recallPerson, forgetFact } from './people.js';
import { checkMeetingSlot, findMeetingTime, proposeMeeting, confirmMeeting, cancelMeeting } from './meeting.js';
import { sendReport, sendReportRange } from './report.js';
import { getGdtCaptcha } from './gdt.js';
import { listBackfill, confirmBackfill } from './backfill.js';

export const TOOLS = [
  sendReport, sendReportRange,
  listBackfill, confirmBackfill,
  getGdtCaptcha,
  checkDay, tabSummary, rangeStats,
  listRuns, getRun,
  runDetails, searchErrors, dataWarningPatterns,
  flowHistory, compareDays, flowBaseline,
  explainRules, listFlows,
  recallDay, readConversation, searchConversation, forgetConversation,
  rememberPerson, recallPerson, forgetFact,
  checkMeetingSlot, findMeetingTime, proposeMeeting, confirmMeeting, cancelMeeting,
];

const byName = new Map(TOOLS.map((t) => [t.declaration.name, t]));

export const declarations = TOOLS.map((t) => t.declaration);

/**
 * Công cụ có tác dụng phụ (gửi tin, ghi sổ, tạo/hủy lịch, mở trình duyệt). Các công cụ còn lại chỉ đọc nên
 * được chạy song song khi model gọi nhiều công cụ trong cùng một vòng; có công cụ nào dưới đây thì chạy tuần tự.
 */
export const SIDE_EFFECT_TOOLS = new Set([
  'send_report', 'send_report_range', 'confirm_backfill', 'get_gdt_captcha',
  'forget_conversation', 'remember_person', 'forget_fact',
  'propose_meeting', 'confirm_meeting', 'cancel_meeting',
]);

export const isReadOnly = (name) => byName.has(name) && !SIDE_EFFECT_TOOLS.has(name);

/** Chạy một lời gọi công cụ của Gemini; lỗi được trả lại cho Gemini thay vì làm hỏng cả câu trả lời. */
export async function callTool(ctx, name, args = {}) {
  const t = byName.get(name);
  if (!t) return { error: `Không có công cụ ${name}` };
  try {
    return fit(await t.run(ctx, args || {}));
  } catch (err) {
    console.error(`Công cụ ${name} lỗi: ${err.message}`);
    return { error: err.message };
  }
}
