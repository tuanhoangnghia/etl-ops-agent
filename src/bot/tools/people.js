import { tool } from './common.js';

// Sổ tay lâu dài về từng người (src/bot/profiles.js). Người đang nói = ctx.speaker.
const view = (ctx) => ({ viewer: ctx.speaker?.uid, direct: !!ctx.conv.direct });
const who = (ctx, person) => ctx.profiles.resolve(person, { speaker: ctx.speaker, directory: ctx.directory });
const PERSON = { type: 'string', description: 'Tên người được nói tới (như trong nhóm, vd "Thu Hà", "anh Dũng bên PROC"); "tôi" = người đang nói với em' };
const TOPIC = { type: 'string', description: 'Chủ đề ngắn bằng tiếng Việt, vd "email", "số điện thoại", "chức vụ", "bộ phận", "phụ trách", "xưng hô", "giờ làm", "người thay khi vắng"' };

function unresolved(r) {
  if (r.ambiguous) return { error: `Có nhiều người khớp tên này: ${r.ambiguous.join(', ')}. Hỏi lại người dùng là ai.` };
  return r.error ? { error: r.error } : null;
}

export const rememberPerson = tool(
  'remember_person',
  'Ghi vào sổ tay lâu dài (không bị quên sau 30 ngày) một thông tin BỀN về một người: email, số điện thoại công việc, chức vụ, bộ phận, phụ trách tab/luồng/hệ thống nào, cách muốn được gọi, giờ làm, người thay khi vắng... '
    + 'Gọi khi có người tự nói về mình, kể về đồng nghiệp, hoặc nhờ "nhớ giúp". Cùng chủ đề thì giá trị mới thay giá trị cũ; nhiều giá trị thì gộp vào một (vd phụ trách "FIN, SURVEY"). '
    + 'KHÔNG ghi số liệu ETL, lỗi trong ngày, mật khẩu/token/OTP. private=true khi người đó dặn giữ riêng.',
  { person: PERSON, topic: TOPIC, value: { type: 'string', description: 'Nội dung, ghi gọn' }, private: { type: 'boolean', description: 'true nếu người đó dặn đừng nói với ai' } },
  ['person', 'topic', 'value'],
  async (ctx, { person, topic, value, private: priv }) => {
    const subject = who(ctx, person);
    const bad = unresolved(subject);
    if (bad) return bad;
    return ctx.profiles.remember(subject, { topic, value, private: priv, by: ctx.speaker, conv: ctx.conv.key });
  },
);

export const recallPerson = tool(
  'recall_person',
  'Tra sổ tay lâu dài về con người: mọi điều em nhớ về một người (person), hoặc tìm theo nội dung (query, vd "FIN" để biết ai phụ trách FIN, "email" để liệt kê email). '
    + 'Dùng khi được hỏi về người không có trong mục "Điều em nhớ", hoặc "em nhớ gì về anh". Mỗi điều kèm ai kể và ngày ghi.',
  { person: PERSON, query: { type: 'string', description: 'Từ khóa tìm trong mọi hồ sơ' } },
  [],
  async (ctx, { person, query }) => {
    if (!person && !query) return { error: 'Cần person hoặc query' };
    const out = {};
    if (person) {
      const subject = who(ctx, person);
      const bad = unresolved(subject);
      if (bad) return bad;
      out.profile = ctx.profiles.about(subject.id, view(ctx)) || { person: subject.name, facts: [], note: 'Em chưa ghi gì về người này' };
    }
    if (query) out.matches = ctx.profiles.search(query, view(ctx));
    return out;
  },
);

export const forgetFact = tool(
  'forget_fact',
  'Xóa khỏi sổ tay một điều (topic) về một người, hoặc mọi điều về người đó (bỏ trống topic, chỉ chính chủ). Chỉ chính chủ hoặc người đã kể mới xóa được. CHỈ dùng khi được yêu cầu rõ ràng.',
  { person: PERSON, topic: TOPIC },
  ['person'],
  async (ctx, { person, topic }) => {
    const subject = who(ctx, person);
    const bad = unresolved(subject);
    if (bad) return bad;
    return ctx.profiles.forget(subject, { topic, by: ctx.speaker });
  },
);
