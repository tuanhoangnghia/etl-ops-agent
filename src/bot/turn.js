// Chuẩn bị một lượt trả lời: ghép ngữ cảnh và chọn luật gọi công cụ. Dùng chung cho bot thật (main.js),
// script hỏi thử (scripts/bot-ask.js) và bộ eval (evals/run.js), để ba nơi luôn đưa cho model cùng một thứ.
import { buildPrompt, route, isBackfillFollowUp, recentReminder } from './agent.js';
import { recentWindow } from './memory.js';
import { splitQuestion } from './triggers.js';
import { peopleLines } from './people.js';
import { draftText } from './tools/meeting.js';

/**
 * rec: tin cần trả lời (bản ghi nhật ký); question: nội dung đã bỏ phần tag bot ('' nếu tin chỉ có "@bot");
 * history: tin trong 48 giờ trước đó (không gồm rec); conv: { key, label, direct, memoryKeys }.
 * Trả về { incoming, prompt, rule, calling }.
 */
export function prepareTurn({ rec, question = rec.text, history, nowMs, today, conv, archive, profiles, pending = null, peopleOpts = {} }) {
  // mấy tin người đó vừa gõ ngay trước khi tag bot: là câu hỏi (tin chỉ có "@bot") hoặc ngữ cảnh gần nhất
  // ("t2 họp nhé" rồi "@bot đặt lịch giúp em"); thiếu nó Gemini từng chép chủ đề của cuộc họp cũ đã hủy
  const lead = splitQuestion(rec, history);
  const incoming = { ...rec, text: question || lead || rec.text, lead: question ? lead : '' };
  const { messages, lines } = recentWindow(history, nowMs);
  const people = peopleLines([rec, ...messages], peopleOpts);
  const memory = profiles.promptLines([rec, ...messages].filter((m) => !m.self).map((m) => m.uid), { viewer: rec.uid, direct: !!conv.direct });
  const index = archive.index(conv.memoryKeys, today);
  const prompt = buildPrompt({ conversationLabel: conv.label, transcript: lines, incoming, index, people, memory, pending: pending && draftText(pending) });
  const backfillFollowUp = isBackfillFollowUp(incoming.text, { quotedText: rec.quote?.text, reminderText: recentReminder(history, nowMs)?.text });
  const { rule, calling } = route(incoming.text, { pendingMeeting: !!pending, backfillFollowUp });
  return { incoming, prompt, rule, calling };
}
