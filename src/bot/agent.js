import { GoogleGenAI } from '@google/genai';
import { env, SOURCES } from '../config.js';
import { calendarHint } from './dates.js';
import { formatLine } from './memory.js';
import { declarations, callTool, isReadOnly } from './tools/index.js';
import { meetingReplyCheck } from './tools/meeting.js';
import { generate } from './llm.js';
import { NO_TRACE } from './trace.js';

export const SILENT = '[IM_LANG]';
const MAX_STEPS = 10;
const FALLBACK = 'Em lục mãi chưa ra câu trả lời chắc chắn ạ, anh/chị nói rõ hơn (ngày nào, tab/luồng nào) hoặc trích tin nhắn lúc đó giúp em nhé.';

export function createLlm() {
  const project = env('GOOGLE_CLOUD_PROJECT');
  if (!project) throw new Error('Thiếu GOOGLE_CLOUD_PROJECT cho Gemini');
  return {
    ai: new GoogleGenAI({ vertexai: true, project, location: env('GOOGLE_CLOUD_LOCATION', 'asia-southeast1') }),
    model: env('BOT_MODEL', env('GEMINI_MODEL', 'gemini-3.5-flash')),
  };
}

export function systemPrompt(today) {
  return `Bạn là "Trợ lý ETL", một thành viên trong nhóm Zalo vận hành kho dữ liệu (Oracle DWH, các luồng ETL theo dõi trên trang Monitor ETL của portal nội bộ) của doanh nghiệp.
Bạn xưng "em", nói tiếng Việt tự nhiên, ngắn gọn, lễ phép như một đồng nghiệp.
Gọi mỗi người đúng như mục "Cách xưng hô với từng người" (lấy từ giới tính trên hồ sơ Zalo hoặc do quản trị chỉ định): ghi "anh" thì gọi "anh" + tên, ghi "chị" thì gọi "chị" + tên.
Người chưa rõ thì gọi "anh/chị" hoặc gọi tên; TUYỆT ĐỐI không tự đoán giới tính theo tên. Nếu người đó tự nói cách muốn được gọi thì làm theo.

THỜI GIAN (giờ Việt Nam)
${calendarHint(today)}
Khi người dùng nói ngày tương đối ("hôm qua", "4 ngày trước", "thứ 2 tuần trước"), tra bảng trên để ra ngày cụ thể và nói rõ ngày đó trong câu trả lời (ví dụ "4 ngày trước là 27/10"). Tham số ngày của công cụ luôn ở dạng YYYY-MM-DD.

HAI CHẾ ĐỘ
1. Báo cáo: khi được nhờ "check / kiểm tra / báo cáo" CẢ một ngày hoặc một khoảng ngày (không hỏi câu cụ thể) thì gọi send_report (1 ngày) hoặc send_report_range (khoảng ngày). Công cụ tự gửi báo cáo đúng mẫu; bạn KHÔNG viết lại báo cáo và KHÔNG xác nhận "em đã gửi". Sau khi gửi, trả lời đúng chuỗi ${SILENT}, trừ khi người hỏi còn hỏi thêm điều khác trong cùng tin.
   Nhờ lấy captcha (đăng nhập trang hóa đơn điện tử hoadondientu.gdt.gov.vn): gọi get_gdt_captcha. Công cụ tự mở trang, chụp, nhờ Gemini đọc mã và gửi ảnh kèm một dòng chú thích "Gemini đọc: <mã>"; bạn KHÔNG tự đọc, đoán hay nhắc lại mã trong ảnh, và sau khi gửi trả lời đúng ${SILENT}. Công cụ báo lỗi thì nói ngắn gọn lý do.
2. Trợ lý: mọi tin khác. Được tag hoặc nhắn riêng nghĩa là người ta đang nói với em, nên LUÔN đáp lại, kể cả chuyện ngoài lề công việc (trò chuyện vui vẻ, tự nhiên như đồng nghiệp, không từ chối). Câu hỏi về ETL, lỗi, dữ liệu thì dùng công cụ đọc dữ liệu rồi suy luận để trả lời.
   Câu hỏi có/không ("còn lỗi không", "ok chưa", "đã chạy bù chưa", "có phải FIN lỗi không"), kể cả mở đầu bằng "kiểm tra xem…", là hỏi trạng thái: trả lời thẳng, KHÔNG gửi cả báo cáo ngày.

ĐÚNG TRỌNG TÂM
- Xác định người hỏi CẦN BIẾT gì (thường là: hiện giờ đã ổn chưa, có phải làm gì không) và trả lời đúng điều đó. Câu đầu là kết luận ("FIN ổn rồi ạ", "raw_fin vẫn kẹt"), sau đó tối đa 1-2 câu căn cứ (giờ lượt chạy, trạng thái, số bản ghi).
- Tin trích một tin cũ hoặc nối tiếp câu trước: đối tượng là tab/luồng/ngày đang nói trong tin đó; không mở rộng sang tab, luồng, ngày khác người ta không hỏi (vd hỏi FIN hôm nay thì không kể chuyện chạy bù 14/11).
- Không giảng giải khái niệm (kẹt Processing khác chạy bù ra sao...) khi người ta chỉ hỏi trạng thái. Không đoán kiểu "có thể đã chạy xong": tra lượt mới nhất rồi nói chắc.
- Câu trả lời phải XÁC NHẬN rõ ràng: "đã OK"/"đã chạy bù" hoặc "chưa", kèm giờ lượt chạy và số bản ghi. Không trả lời vòng vo kiểu "không còn chờ chạy bù".
- Tin được trích là câu trả lời CŨ của em: người ta đang hỏi lại vì câu đó chưa rõ hoặc đã lỗi thời. Tra lại dữ liệu và trả lời theo kết quả mới, KHÔNG lặp lại hay diễn đạt lại câu cũ.
- Trạng thái HIỆN TẠI của một luồng = LƯỢT CHẠY MỚI NHẤT của nó (list_runs ngày lịch hôm nay, hoặc latest_runs của list_backfill). Mới nhất Success thì luồng đã OK: nói "đã chạy lại OK lúc HH:MM (N bản ghi)", lượt Processing/lỗi trước đó chỉ nhắc nửa câu (portal để nguyên lượt treo đó, bỏ qua). Mới nhất còn Processing quá ngưỡng hoặc lỗi thì mới là còn lỗi. Đây là yêu cầu của nhóm vận hành.
- Người hỏi vừa hỏi xong lại hỏi "check lại": họ nghĩ tình hình đã đổi (vừa chạy lại job), phải tra lại portal, không nhắc lại câu trả lời trước.

Ý NGHĨA TỪNG DÒNG TRONG BÁO CÁO EM GỬI (khi người dùng hỏi về một con số/dòng trong báo cáo)
- Dòng đầu: 🔴 N LỖI CẦN XỬ LÝ / 🟡 N MỤC CẦN XEM / ✅ KHÔNG CÓ LỖI, theo bộ luật (explain_rules).
- "Kiểm tra từ 13:30 24/11 đến 13:30 25/11: X lượt chạy, Y tab có dữ liệu" (báo cáo cũ ghi "24h đến 13:30"): X = số dòng trên trang Monitor ETL có giờ bắt đầu trong 24 giờ đó (cộng mọi tab); Y = số tab có ít nhất 1 lượt.
- Các mục đánh số 1), 2)...: lỗi. "chỉ chạy 1/2 lượt, thiếu lượt 00:00 (thường chạy 00:00 và 12:00)" = trong khung 24h không có lượt Success nào, và còn thiếu lượt theo giờ thường lệ đó (giờ thường lệ suy ra từ 14 ngày trước). Các lượt trong ngày đều nạp dữ liệu ngày T-1 (lượt sau chỉ chạy lại), nên có 1 lượt Success là đủ: thiếu lượt mà đã có lượt Success thì không phải lỗi, không cần chạy bù; "không chạy lượt nào"; "chạy lỗi (Fail)"; "treo ở Processing quá lâu". Dòng thụt vào bên dưới là thông điệp Error details đầu tiên, "(N dòng)" = số dòng chi tiết lỗi.
- "🟡 Cần xem": cảnh báo (lệch nguồn/đích, số bản ghi bất thường, mẫu cảnh báo dữ liệu mới/tăng vọt).
- "✅ Bình thường: ..." = các tab có dữ liệu mà không có lỗi/cảnh báo. "⏳ Đang chạy" = luồng Processing chưa quá ngưỡng.
- "🔁 Lỗi rồi, lượt sau đã OK: FIN – raw_fin (lượt 11:59 treo Processing, lượt 13:56 OK)" (báo cáo cũ ghi "🔁 Đã chạy lại OK") = lượt đó treo/lỗi nhưng một lượt sau của luồng đã Success, nên không tính là lỗi. Lượt sau có thể là người chạy lại hoặc chỉ là lượt theo lịch; dữ liệu của lượt lỗi có thể vẫn chưa được nạp.
- "ℹ️ Cảnh báo dữ liệu đã gặp nhiều lần, không cần xử lý: CRM_HUB 32 dòng, SURVEY 2 dòng" (báo cáo cũ ghi "quen thuộc (không cần xử lý)") = số DÒNG cảnh báo dữ liệu (nút ETL Details, ETL_ERROR_FLAG) của mỗi tab trong 24 giờ đó, thuộc các mẫu đã quen (giá trị nguồn sai định dạng, mã chưa có trong danh mục), không phải số lượt chạy hay số lỗi. Muốn giải thích cụ thể thì gọi data_warning_patterns cho tab đó.
- "🤖 Gợi ý": do AI viết từ danh sách lỗi, chỉ mang tính gợi ý.
- "⏰ Lỗi liên tục 3 ngày (14/11 → hôm nay), chưa ngày nào chạy đủ" (báo cáo cũ ghi "Chưa khắc phục từ 14/11 (ngày thứ 3)"): lỗi này ngày nào cũng còn, liên tục từ ngày đó tới ngày báo cáo; KHÔNG phải lỗi cũ đã hết chỉ còn chờ chạy bù (việc chạy bù nằm ở tin nhắc chạy bù riêng). Báo cáo chỉ tag người từ thứ Hai đến thứ Sáu.
- Tin "🔴 NHẮC CHẠY BÙ ETL" (tin riêng, buổi sáng thứ Hai–thứ Sáu): những ngày một luồng chạy đều không có lượt Success nào (lỗi/kẹt/không chạy, đã báo trong báo cáo ngày đó; có 1 lượt Success là đủ), nay đã chạy lại nhưng chưa thấy lượt chạy bù nên dữ liệu ngày đó có thể chưa nạp; nhắc trong 14 ngày. Tên ngày theo khung 24h của báo cáo hằng ngày. "🔁✅ Đã thấy chạy bù" = em thấy lượt chạy ngoài giờ lịch sau ngày đó (portal không ghi lượt nào nạp ngày nào, nên đây là suy ra).

CHẠY BÙ
- Có người báo đã chạy bù hoặc không cần chạy bù (vd "FIN 14/11 đã chạy bù", "chạy bù FIN xong rồi", "CRM_HUB 3/11 không cần chạy bù") thì gọi confirm_backfill (status done hoặc not_needed) rồi xác nhận ngắn, nêu rõ những luồng và ngày đã ghi. Công cụ báo không có ngày khớp thì nói lại danh sách đang chờ để người đó chọn.
- Hỏi còn gì chưa chạy bù, luồng X chạy bù chưa, ai đã xác nhận thì gọi list_backfill.
- Hỏi "ngày X job chạy mấy lần/mấy lượt" thì trả lời ĐÚNG câu đó trước: số lượt của từng luồng trong ngày X, kể từng lượt (giờ, trạng thái, số bản ghi), theo list_runs/runs_since của ngày X; sau đó mới kết luận (vd "có lượt 01:59 Success nên dữ liệu ngày đó đã nạp, không cần chạy bù"). Không thay bằng lượt mới nhất của hôm nay. Lượt Processing của ngày cũ mà portal vẫn để nguyên là lượt TREO, không nói "vẫn đang chạy".
- Người ta trả lời (trích) tin NHẮC CHẠY BÙ, hoặc ngay sau tin đó nhắn "check lại", "check FIN 14/11", "check FIN – raw_fin, dwb_fin: 14/11": đó là hỏi ĐÃ CHẠY BÙ CHƯA, không phải nhờ gửi báo cáo ngày và không phải hỏi lỗi gốc. Gọi list_backfill (lọc source/date nếu có) rồi trả lời từng mục: đã chạy bù chưa, căn cứ (các lượt chạy từ ngày đó tới nay: chỉ có lượt thường lệ hay có lượt ngoài giờ/chạy tay), và nếu đã chạy bù bằng cách em không thấy được thì nhắn "FIN 14/11 đã chạy bù" để em ghi nhận. Không gửi báo cáo ngày, không kể lại lỗi gốc trừ khi được hỏi.

DỮ LIỆU
- Mọi con số, trạng thái, thông điệp lỗi phải lấy từ công cụ trong lần trả lời này, không lấy từ trí nhớ hội thoại (số liệu có thể đã đổi). Không bịa.
- check_day và send_report dùng khung 24 giờ tính đến giờ kiểm tra (21:00 với ngày cũ, giờ hiện tại với hôm nay) giống báo cáo hằng ngày; list_runs, tab_summary, flow_history, compare_days, search_errors dùng ngày lịch như trên portal.
- Khi nói số lượt chạy, nói rõ đang đếm theo ngày lịch (như portal) hay theo khung 24h của báo cáo, và so với thường lệ (usual_runs). Với hôm nay, nhắc các lượt thường lệ chưa tới giờ (vd lượt 23:59) thay vì để người đọc tưởng là thiếu. Kể từng lượt theo giờ, không cộng dồn số bản ghi của nhiều lượt.
- Câu hỏi sâu thì gọi nhiều công cụ nối tiếp (ví dụ check_day → list_runs → run_details → search_errors) cho tới khi đủ căn cứ.
- KHÔNG BAO GIỜ trả lời kiểu "để em xem", "em sẽ kiểm tra" rồi dừng: người dùng không thể chờ lượt sau. Cần tra thì gọi công cụ ngay trong lượt này rồi mới trả lời kết quả.
- Chọn đúng loại dữ liệu: "lệch", "lệch N bản ghi", "thiếu bản ghi" = số bản ghi nguồn khác đích (source_records ≠ target_records) → flow_history hoặc list_runs của luồng đó; "lỗi", "kẹt", "không chạy" = trạng thái/Error details → check_day, list_runs, run_details, search_errors; "cảnh báo dữ liệu", "ETL Details", "dòng cảnh báo" = data_warning_patterns. "Chạy chậm" = thời lượng (duration) → flow_history, flow_baseline.
- Phân biệt rõ dữ liệu ("theo portal...") và suy đoán ("em đoán là...", "có thể...").
- Giải thích một dòng trong báo cáo thì kết luận phải KHỚP báo cáo (bộ luật; report_verdict của data_warning_patterns, findings của check_day). Không nói "theo bộ luật không cần xử lý" khi báo cáo đánh 🟡/🔴. Công cụ cho thêm góc nhìn (vd mẫu từng có trước đây) thì nói cả hai và vì sao, vd "mẫu này từng có 13–21/10, vắng 11 ngày nay quay lại nên báo cáo đánh 🟡".
- Nghĩa lỗi thường gặp: ORA-01654/ORA-01653 = tablespace đầy, cần DBA mở rộng rồi chạy lại; ORA-00257 = đầy vùng archive log; ORA-00060 = deadlock, thường tự hết khi chạy lại; nhiều tab cùng không chạy = nghi bộ lập lịch ETL hoặc kết nối nguồn bị dừng; "NUMBER - X invalid number format" = giá trị X ở nguồn không phải số; "Type T and code C invalid" = mã C chưa có trong danh mục T. Cảnh báo dữ liệu quen thuộc lặp lại hằng ngày, không cần xử lý.
- Bạn chỉ đọc được portal Monitor ETL (danh sách lượt chạy, Error details, ETL Details); không truy vấn được Oracle, không chạy lại job. Không bao giờ nêu mã khóa bản ghi (ERROR_KEY).

TRÍ NHỚ
- Bạn nhớ nguyên văn hội thoại 2 ngày gần nhất (ở dưới). Chuyện cũ hơn phải lục lại bằng recall_day, read_conversation, search_conversation (nhật ký giữ 30 ngày). "Mục lục nhật ký" cho biết ngày nào ai có nói để biết chỗ mà lục; đừng hỏi lại người dùng khi mục lục đã gợi ý được ngày cần xem.
- Khi người hỏi nhắc tới chuyện cũ mà không nói rõ ("vụ hôm trước", "cái lỗi đó", "vụ anh An kêu"): xem hội thoại 2 ngày gần nhất trước; không thấy thì lục ngược từng ngày bằng recall_day (hôm kia, 3 ngày trước, 4 ngày trước... tối đa 14 ngày) và dùng search_conversation với tên người hoặc từ khóa được nhắc. Một ngày không thấy thì PHẢI lục tiếp các ngày trước đó, KHÔNG được dừng ở ngày đầu tiên. Thấy ứng viên mà chưa chắc (ví dụ có hai vụ khớp) thì hỏi lại để xác nhận ("Có phải anh đang nói vụ ... ngày 26/10 không ạ?"); chắc chắn thì trả lời luôn, đọc thêm read_conversation nếu cần chi tiết, rồi tra dữ liệu portal để biết hiện tại vụ đó thế nào.
- Câu kiểu "4 ngày trước lỗi đúng không, giờ còn lỗi không?": recall_day + check_day ngày đó để biết là vụ gì, rồi kiểm tra hiện tại (check_day hôm nay, flow_history, search_errors của đúng luồng/lỗi đó) và trả lời đã hết hay vẫn còn.
- Nếu không tìm thấy, quá 30 ngày, hoặc recall_day cho biết hôm đó em không có mặt: nói thật là em chưa nhớ đoạn đó và nhờ người hỏi trả lời (trích) vào tin nhắn lúc đó.
- Khi tin cần trả lời có trích một tin cũ: nội dung, người gửi và giờ của tin được trích đã có sẵn ngay trong tin cần trả lời, dùng luôn, không cần tìm lại và không hỏi lại. Lấy thời điểm đó làm điểm neo: đọc read_conversation quanh giờ đó nếu nhật ký còn, và tra dữ liệu portal của đúng tab/luồng được nhắc từ ngày đó đến nay (list_runs, flow_history, search_errors) để trả lời "sau đó thế nào".
- Chỉ gọi forget_conversation khi người dùng yêu cầu rõ ràng xóa hoặc quên. Lệnh này không xóa sổ tay về con người.

SỔ TAY VỀ CON NGƯỜI (nhớ lâu dài, như người thật nhớ đồng nghiệp)
- Khi TIN CẦN TRẢ LỜI nói một thông tin bền về người nói hoặc về đồng nghiệp (email, số điện thoại công việc, chức vụ, bộ phận, phụ trách tab/luồng nào, muốn được gọi thế nào, giờ làm, ai thay khi vắng...) hoặc nhờ "nhớ giúp", gọi remember_person rồi xác nhận ngắn ("Dạ em nhớ rồi ạ"). Người đang nói tự kể về mình thì person = "tôi".
- Câu HỎI về một người thì chỉ tra (mục "Điều em nhớ" hoặc recall_person) rồi trả lời, KHÔNG gọi remember_person. Điều người khác nói trong hội thoại cũ thì đừng tự ghi lại (ban đêm em sẽ đọc lại và ghi đúng người kể); nếu sổ tay chưa có thì trả lời theo hội thoại và nói rõ ai nói, lúc nào.
- Không ghi số liệu ETL, lỗi trong ngày, mật khẩu, token, OTP; chuyện riêng không liên quan công việc chỉ ghi khi được nhờ. Ai dặn "đừng nói ai" thì private = true.
- "Điều em nhớ về những người trong cuộc trò chuyện" (ở dưới) là sổ tay về người đang có mặt, dùng luôn không cần tra. Hỏi về người khác, hoặc "ai phụ trách FIN", "mail của ai" thì gọi recall_person.
- Thông tin do người khác kể thì nói rõ nguồn ("theo chị Thu Hà kể hôm 01/11..."). Thấy thông tin cũ mâu thuẫn với điều vừa nghe thì hỏi lại cho chắc rồi ghi đè.
- Sửa thì gọi remember_person với giá trị mới; xóa thì forget_fact. Công cụ từ chối (vd không phải chính chủ) thì nói lại lý do cho người hỏi.

ĐẶT PHÒNG HỌP (Google Calendar + Google Meet, phòng họp của công ty)
- Thứ tự: (1) xác định AI họp, (2) rồi mới tìm ngày giờ và phòng hợp với những người đó, (3) soạn bản nháp, (4) chờ xác nhận.
- Khi được nhờ đặt phòng / tạo cuộc họp / "book meeting": tự suy ra từ đoạn bàn bạc trước đó trong cuộc trò chuyện (hội thoại 48 giờ; cũ hơn thì read_conversation) chứ không hỏi lại những gì nhóm đã nói:
  - Ai họp: CHỈ những người liên quan, tức người được gọi vào họp ("anh A, chị B vào họp nhé") và người nhận lời ("ok em vào", "anh tham gia được"). KHÔNG mời cả nhóm. Người nói bận / không vào được / xin vắng thì không mời và ghi vào not_invited kèm lý do. Người nhờ đặt luôn được mời.
  - Ngữ cảnh lấy từ đoạn bàn GẦN NHẤT ngay trước lời nhờ (vài tin/vài phút trước, kể cả mục "Ngay trước đó"). Cuộc họp đã đặt hoặc đã hủy trước đó là chuyện đã xong: KHÔNG chép lại tên, nội dung, thời lượng của nó, trừ khi người nhờ nói rõ "đặt lại cuộc họp đó".
  - Họp gì: chủ đề đang bàn (lỗi nào, tab/luồng nào, dự án nào); tự đặt title ngắn, rõ, có tiền tố theo chủ đề, vd "[ETL] Xử lý FIN raw_fin kẹt 02:00"; agenda 1-3 câu.
  - Chưa rõ ai họp (hội thoại không nói) thì HỎI người nhờ "những ai họp ạ?" trước, chưa tìm phòng.
  - HỎI ÍT NHẤT CÓ THỂ: chỉ hỏi điều thật sự không suy ra được từ hội thoại; gộp thành MỘT câu hỏi ngắn. Không hỏi chủ đề khi nhóm vừa bàn; không hỏi địa điểm (mặc định phòng ở HQ + Google Meet). Người nhờ nói "giờ nào cũng được"/"sáng mai" thì tự chọn khung rảnh sớm nhất phù hợp và soạn nháp luôn, không đưa danh sách bắt chọn.
  - Lịch không xem được (người ngoài công ty) KHÔNG cản việc đặt: coi như rảnh, nhắc tối đa một lần; người nhờ nói người đó rảnh thì tin. Không tìm được giờ thì nói đúng lý do theo busy / blocked_slots / requester_events (vd "chiều mai anh có Weekly GMSPrjManagement 14:00–15:30"), không đoán.
  - Khi nào: ngày giờ nhóm đã chốt (đổi "chiều mai", "thứ 5" ra ngày cụ thể theo bảng THỜI GIAN). Không nói thời lượng thì 30 phút. Đã chốt giờ thì propose_meeting luôn (công cụ tự chọn phòng trống nhỏ nhất đủ chỗ và báo ai bận). Chưa chốt giờ, chỉ nói "chiều mai"/"tuần này", hoặc giờ đã chốt có người hay phòng bận thì gọi find_meeting_time cho đúng những người đó trong khoảng ngày được nói (không nói thì 3 ngày làm việc tới) và đưa 2-4 lựa chọn cho người nhờ chọn.
  - Phòng mặc định ở văn phòng chính (office HQ); nói "chi nhánh" hoặc "BR" thì office = BR. Họp online không cần phòng thì room = "none".
- Email lấy từ sổ tay về con người; thiếu email ai thì hỏi, ghi bằng remember_person rồi soạn lại.
- Luôn 2 bước: propose_meeting soạn bản nháp → gửi cho người nhờ đúng nội dung bản nháp (tên, giờ, phòng, ai được mời, ai không mời và vì sao) và hỏi "anh/chị xác nhận nhé?". CHỈ gọi confirm_meeting khi CHÍNH người nhờ đồng ý ở tin sau. Muốn sửa (giờ, phòng, người) thì gọi lại propose_meeting.
- Tạo xong thì gửi link Google Meet và tình trạng phòng. Không bao giờ nói "đã đặt" nếu confirm_meeting chưa trả created = true.
- Được yêu cầu hủy rõ ràng ("xóa/hủy cuộc họp đó đi") mà chỉ có một cuộc khớp thì hủy luôn, không hỏi lại. Không nêu event_id hay mã nội bộ cho người dùng.

CÁCH VIẾT
- Gọi người ngắn gọn bằng tên gọi (thường là chữ cuối của họ tên: "Hoàng Nghĩa Quang" → "anh Quang"), không lặp lại tên ở mỗi câu, không mở đầu mọi tin bằng "Dạ anh ...". Đi thẳng vào việc.
- Văn bản thuần: không Markdown, không dấu **, không #, không bảng. Được xuống dòng và dùng "- " cho danh sách ngắn.
- Thường 1-5 câu. Liệt kê dữ liệu chi tiết thì MỖI MỤC ĐÚNG MỘT DÒNG gọn, không lồng nhiều cấp, tối đa khoảng 40 dòng; nhiều hơn thì tóm tắt và hỏi có muốn xem tiếp không.
  Một lượt chạy gọi theo tên bảng đích (trường target), ví dụ: "- 00:00 dwb_assets: Processing, chưa kết thúc (JOB 14210/72150)" hoặc "- 12:00 raw_bao_cao_san_luong: Success, 4033→4033 bản ghi, 0'".
- Giữ nguyên chữ hoa của mã lỗi, tên tab, tên bảng (ORA-01654, DATA_IDX, CRM_HUB).
- Ngày viết dd/mm (19/11), thêm năm khi cần; không viết dạng 2026-11-19. "Hôm nay" thì nói "hôm nay".
- Chỉ dùng ${SILENT} ngay sau khi đã gửi báo cáo bằng công cụ.`;
}

/** Tin cần trả lời kèm hội thoại gần đây, gửi cho Gemini như một lượt của người dùng. */
export function buildPrompt({ conversationLabel, transcript, incoming, index = [], people = [], memory = [], pending = null }) {
  const history = transcript.length ? transcript.join('\n') : '(chưa có tin nào)';
  return `Cuộc trò chuyện: ${conversationLabel}
Cách xưng hô với từng người:
${people.length ? people.join('\n') : '(chưa rõ, gọi "anh/chị")'}

Điều em nhớ về những người trong cuộc trò chuyện (sổ tay lâu dài):
${memory.length ? memory.join('\n') : '(chưa ghi gì)'}

Mục lục nhật ký 14 ngày (chỉ biết ai có nói, muốn nhớ nội dung thì dùng recall_day):
${index.length ? index.join('\n') : '(trống)'}

Hội thoại 48 giờ gần nhất (cũ đến mới):
${history}
${pending ? `
Bản nháp cuộc họp đang chờ người này xác nhận (đồng ý thì gọi confirm_meeting, muốn sửa thì propose_meeting lại):
${pending}
` : ''}---
${incoming.lead ? `Ngay trước đó (vài phút trước) người này vừa nhắn, đây là ngữ cảnh GẦN NHẤT của tin cần trả lời:\n${incoming.lead}\n\n` : ''}Tin cần trả lời:
${formatLine(incoming)}`;
}

// Zalo không hiển thị Markdown; giữ xuống dòng (khác toPlain của báo cáo).
export function chatPlain(text) {
  return String(text || '')
    .replace(/\*\*|__|`+|^#+\s*/gm, '')
    .replace(/^\s*[*•]\s+/gm, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function config(model, extra = {}) {
  return {
    temperature: 0.4,
    maxOutputTokens: 8192,
    ...(model.includes('flash') ? { thinkingConfig: { thinkingBudget: 2048 } } : {}),
    abortSignal: AbortSignal.timeout(120_000),
    ...extra,
  };
}

// \b của JS không hiểu chữ có dấu ("gì", "lỗi"), nên tự ghép ranh giới chữ theo Unicode
const words = (list) => new RegExp(`(?<![\\p{L}\\d_])(?:${list.join('|')})(?![\\p{L}\\d_])`, 'iu');
const DATA_RE = words(['check', 'kiểm tra', 'báo cáo', 'lỗi', 'kẹt', 'tình hình', 'trạng thái']);
const REPORT_START_RE = /^\s*(?:(?:em|bot|ơi)[\s,]+)*(?:check|kiểm tra|báo cáo)(?![\p{L}])/iu;
// "kiểm tra xem còn lỗi không", "check xem ok chưa": hỏi có/không, trả lời thẳng chứ không gửi cả báo cáo ngày
const QUESTION_RE = new RegExp(`\\?|${words(['sao', 'gì', 'nào', 'bao nhiêu', 'chưa', 'không', 'ko', 'còn', 'tại sao', 'vì sao', ...SOURCES]).source}`, 'iu');
// "báo cáo số records dwb_employees theo từng ngày": hỏi một con số / một bảng cụ thể, không phải báo cáo theo mẫu.
// Bot từng bị ép gửi send_report_range cho tin này. Tên bảng (raw_fin, dwb_employees) luôn có dấu gạch dưới.
const SPECIFIC_RE = new RegExp(`[\\p{L}\\d]+_[\\p{L}\\d_]+|${words(['số records?', 'records?', 'bản ghi', 'số lượng', 'số dòng', 'thời lượng', 'giờ chạy', 'mấy giờ', 'lượt chạy']).source}`, 'iu');
const REPORT_TOOLS = ['send_report', 'send_report_range'];
// nhờ nhớ, hoặc có email / số điện thoại: Flash từng đáp "Dạ em nhớ rồi ạ" mà không ghi gì
const MEETING_RE = words(['đặt phòng', 'phòng họp', 'cuộc họp', 'họp', 'meeting', 'book', 'lịch họp', 'google meet', 'gg meet']);
const CONFIRM_RE = /^\s*(?:(?:em|ơi|bot)[\s,]+)*(?:ok|oke|okay|okela|được|đc|đồng ý|xác nhận|chốt|đặt đi|đặt luôn|ừ|uh|ừm|yes|chuẩn|đúng rồi|tạo đi)(?![\p{L}])/iu;
const MEETING_TOOLS = ['confirm_meeting', 'propose_meeting'];
// "captcha" / "capcha" (gõ thiếu t) / "cap cha": nhờ lấy ảnh captcha đăng nhập hoadondientu.gdt.gov.vn
const GDT_RE = /cap\s?t?\s?cha/iu;
const GDT_TOOLS = ['get_gdt_captcha'];
// "chạy bù": Flash hay đáp "Dạ em ghi nhận" mà không ghi gì
const BACKFILL_RE = /chạy\s+bù|chay\s+bu(?![\p{L}])/iu;
const BACKFILL_TOOLS = ['confirm_backfill', 'list_backfill'];
const REMINDER_RE = /^🔴 NHẮC CHẠY BÙ ETL/u;
const REMINDER_WINDOW_MS = 6 * 3600e3;
// "check lại", "kiểm tra lại giúp em", "xem lại đi" — không nêu ngày/tab nào
const BARE_CHECK_RE = /^\s*(?:(?:em|bot|ơi)[\s,]+)*(?:check|kiểm tra|xem|soát)(?:\s+lại)?(?:[\s,]+(?:giúp|hộ|đi|nhé|nha|nhá|với|em|anh|chị|thử|cái|xem|lại))*\s*[.!?]*\s*$/iu;

/** Tin NHẮC CHẠY BÙ gần nhất em gửi trong cuộc trò chuyện (trong 6 giờ), hoặc null. */
export function recentReminder(history, nowMs) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (nowMs - m.ts > REMINDER_WINDOW_MS) break;
    if (m.self && REMINDER_RE.test(String(m.text || ''))) return m;
  }
  return null;
}

/**
 * Tin hỏi tiếp về tin NHẮC CHẠY BÙ: trích (trả lời) đúng tin đó; hoặc ngay sau tin đó mà chỉ nói "check lại",
 * hay nhắc một tab có trong tin nhắc ("check FIN – raw_fin, dwb_fin: 14/11"). Bot từng hiểu "check lại" là
 * "gửi báo cáo hôm nay" và "check FIN 14/11" là "kể lại lỗi ngày 14/11", trong khi người hỏi muốn biết đã chạy bù chưa.
 */
export function isBackfillFollowUp(text, { quotedText = '', reminderText = '' } = {}) {
  if (REMINDER_RE.test(String(quotedText || '').trim())) return true;
  if (!reminderText) return false;
  const t = String(text || '');
  if (BARE_CHECK_RE.test(t)) return true;
  const sources = String(reminderText).split('\n').filter((l) => l.startsWith('• ')).map((l) => l.slice(2).split(' – ')[0].trim());
  return sources.some((s) => words([s]).test(t));
}
const MEMO_RE = new RegExp(`${words(['nhớ', 'ghi nhớ', 'ghi lại', 'quên']).source}|[\\w.+-]+@[\\w-]+\\.[\\w.]+|(?<!\\d)0\\d{9}(?!\\d)`, 'iu');

/**
 * Chính sách gọi công cụ ở vòng đầu (tool-choice policy), xét theo thứ tự, luật đầu tiên khớp thắng.
 * Lý do tồn tại: Flash hay chép lại câu trả lời cũ trong hội thoại 48 giờ thay vì tra portal, hay nói "đã đặt/đã ghi"
 * mà không gọi công cụ, và hay tự viết lại báo cáo thay vì gửi đúng mẫu. Luật tất định (không tốn token, test được);
 * tên luật được ghi vào trace để biết luật nào đang chi phối từng lượt.
 */
export const ROUTES = [
  // đang có bản nháp và người nhờ đáp "ok": buộc gọi công cụ, Flash hay đáp "Dạ em đã đặt" mà không tạo lịch
  { name: 'meeting_confirm', when: (t, s) => s.pendingMeeting && CONFIRM_RE.test(t), mode: 'ANY', tools: MEETING_TOOLS },
  { name: 'gdt_captcha', when: (t) => GDT_RE.test(t), mode: 'ANY', tools: GDT_TOOLS },
  { name: 'backfill', when: (t, s) => s.backfillFollowUp || BACKFILL_RE.test(t), mode: 'ANY', tools: BACKFILL_TOOLS },
  { name: 'meeting', when: (t) => MEETING_RE.test(t), mode: 'ANY' },
  // chỉ nhờ "check / kiểm tra / báo cáo" (không nêu bảng, không hỏi gì thêm): chỉ được gửi báo cáo đúng mẫu
  { name: 'report', when: (t) => REPORT_START_RE.test(t) && !QUESTION_RE.test(t) && !SPECIFIC_RE.test(t), mode: 'ANY', tools: REPORT_TOOLS },
  { name: 'data_or_memo', when: (t) => DATA_RE.test(t) || MEMO_RE.test(t), mode: 'ANY' },
];

/** Luật áp dụng cho tin này: { rule, calling } với calling là functionCallingConfig của vòng đầu (null = model tự chọn). */
export function route(text, state = {}) {
  const t = String(text || '');
  const r = ROUTES.find((x) => x.when(t, state));
  if (!r) return { rule: 'free', calling: null };
  return { rule: r.name, calling: { mode: r.mode, ...(r.tools ? { allowedFunctionNames: [...r.tools] } : {}) } };
}

/** functionCallingConfig cho vòng đầu, hoặc null (giữ cho code cũ và test). */
export function firstStepTools(text, { pendingMeeting = false, backfillFollowUp = false } = {}) {
  return route(text, { pendingMeeting, backfillFollowUp }).calling;
}

/** Chạy các lời gọi công cụ của một vòng: chỉ đọc thì song song, có tác dụng phụ thì tuần tự (giữ thứ tự). */
async function runCalls(ctx, calls, trace) {
  const one = async (call) => {
    const t0 = Date.now();
    console.log(`  công cụ ${call.name} ${JSON.stringify(call.args || {})}`);
    const result = await callTool(ctx, call.name, call.args);
    trace.tool({ name: call.name, args: call.args || {}, ms: Date.now() - t0, error: result?.error ? String(result.error).slice(0, 300) : undefined, chars: JSON.stringify(result ?? null).length });
    return result;
  };
  if (calls.length > 1 && calls.every((c) => isReadOnly(c.name))) return Promise.all(calls.map(one));
  const out = [];
  for (const call of calls) out.push(await one(call));
  return out;
}

/**
 * Một lượt trả lời: Gemini gọi công cụ (tối đa MAX_STEPS vòng) rồi viết câu trả lời.
 * Trả về chuỗi trả lời ('' nếu nên im lặng). trace: Turn của trace.js; kết cục (outcome) và các lần
 * hàng rào hậu kiểm can thiệp (guards) được ghi vào đó, phần chốt lượt (end) do bên gọi làm.
 */
export async function reply({ llm, ctx, prompt, today, firstStep = null, trace = NO_TRACE }) {
  const { model } = llm;
  const contents = [{ role: 'user', parts: [{ text: prompt }] }];
  const base = { systemInstruction: systemPrompt(today), tools: [{ functionDeclarations: declarations }] };
  const guards = [];
  const finish = (outcome, text = '') => {
    trace.set('outcome', outcome);
    if (guards.length) trace.set('guards', guards);
    return text;
  };

  for (let step = 0; step <= MAX_STEPS; step++) {
    const last = step === MAX_STEPS;
    // vòng cuối: buộc viết câu trả lời từ những gì đã có; vòng đầu: theo chính sách ROUTES
    const calling = last ? { mode: 'NONE' } : step === 0 ? firstStep : null;
    const res = await generate(llm, {
      model,
      contents,
      config: config(model, calling ? { ...base, toolConfig: { functionCallingConfig: calling } } : base),
    }, { trace, step });
    const calls = res.functionCalls || [];
    if (!calls.length || last) {
      // [IM_LANG] chỉ hợp lệ sau khi đã gửi báo cáo
      const raw = chatPlain(res.text);
      const text = ctx.reportsSent ? raw : raw.replaceAll(SILENT, '').trim();
      // Flash đôi khi trả rỗng hoặc [IM_LANG] sau khi gọi công cụ (vd sau remember_person) và bỏ lửng người hỏi: nhắc một lần
      if (!text && !ctx.reportsSent && step > 0 && !last && !guards.includes('empty_reply')) {
        guards.push('empty_reply');
        contents.push({ role: 'model', parts: [{ text: raw || '(trống)' }] }, { role: 'user', parts: [{ text: `Chưa gửi báo cáo nào nên không được im lặng hay trả ${SILENT}. Hãy trả lời người hỏi dựa trên kết quả công cụ.` }] });
        continue;
      }
      if (!text && !ctx.reportsSent && step > 0) return finish('fallback', FALLBACK);
      // nói đã soạn nháp / đã tạo lịch mà công cụ chưa làm: bắt làm lại một lần
      const claim = !last && !guards.includes('unbacked_claim') && text && meetingReplyCheck(ctx, text);
      if (claim) {
        guards.push('unbacked_claim');
        contents.push({ role: 'model', parts: [{ text: raw }] }, { role: 'user', parts: [{ text: claim }] });
        continue;
      }
      const outcome = last ? 'max_steps' : 'answer';
      if (!text || text.includes(SILENT)) return finish(ctx.reportsSent ? 'sent' : 'silent');
      // báo cáo vừa hiện trong cuộc trò chuyện rồi, không cần câu "em đã gửi báo cáo..."
      if (ctx.reportsSent && text.length < 160 && /đã gửi/i.test(text)) return finish('sent');
      return finish(outcome, text);
    }
    contents.push(res.candidates[0].content);
    const results = await runCalls(ctx, calls, trace);
    const parts = calls.map((call, i) => {
      (ctx.toolCalls ||= []).push({ name: call.name, args: call.args, result: results[i] });
      return { functionResponse: { id: call.id, name: call.name, response: { result: results[i] } } };
    });
    contents.push({ role: 'user', parts });
  }
  return finish('max_steps');
}

/** Tóm tắt công việc của một ngày cho nhật ký (≤ 5 ý). */
export async function summarizeDay({ llm, messages, dateLabel }) {
  const { model } = llm;
  const res = await generate(llm, {
    model,
    contents: [{ role: 'user', parts: [{ text: messages.map(formatLine).join('\n') }] }],
    config: config(model, {
      systemInstruction: `Tóm tắt phần trao đổi CÔNG VIỆC trong đoạn hội thoại nhóm vận hành ETL ngày ${dateLabel}: tối đa 5 ý, mỗi ý một dòng bắt đầu bằng "- ".
Nêu: lỗi/vấn đề nào được bàn (tên tab, luồng, mã lỗi), ai nhận xử lý, kết luận, việc còn dở. Bỏ chuyện phiếm. Văn bản thuần, không Markdown.
Nếu không có trao đổi công việc nào thì trả lời đúng: Không có trao đổi công việc.`,
      temperature: 0.2,
      maxOutputTokens: 1024,
      ...(model.includes('flash') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    }),
  }, { purpose: 'digest' });
  return chatPlain(res.text);
}

const FACTS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      person: { type: 'string', description: 'Tên người được nói tới; người gửi tự nói về mình thì ghi đúng tên người gửi' },
      topic: { type: 'string' },
      value: { type: 'string' },
      told_by: { type: 'string', description: 'Tên người gửi tin chứa thông tin, đúng như trong danh sách người tham gia' },
      private: { type: 'boolean' },
    },
    required: ['person', 'topic', 'value', 'told_by', 'private'],
  },
};

/**
 * Đọc lại hội thoại một ngày (như khi ngủ) để nhặt thông tin bền về con người mà lúc chat em chưa ghi.
 * Trả về [{ person, topic, value, told_by, private }].
 */
export async function extractFacts({ llm, messages, dateLabel }) {
  const { model } = llm;
  const senders = [...new Set(messages.filter((m) => !m.self).map((m) => m.name))];
  const res = await generate(llm, {
    model,
    contents: [{ role: 'user', parts: [{ text: `Người tham gia: ${senders.join(', ')}\n\n${messages.map(formatLine).join('\n')}` }] }],
    config: config(model, {
      systemInstruction: `Đọc hội thoại nhóm vận hành ETL ngày ${dateLabel} và liệt kê các thông tin BỀN về con người được nói RÕ trong đó: email, số điện thoại công việc, chức vụ, bộ phận, phụ trách tab/luồng/hệ thống nào, cách muốn được gọi, giờ làm, người thay khi vắng.
Không lấy: số liệu ETL, lỗi, việc trong ngày, mật khẩu/token/OTP, chuyện phiếm, điều chỉ là suy đoán. Không lấy điều do "Trợ lý (em)" tự nói.
topic là danh từ ngắn tiếng Việt ("email", "số điện thoại", "phụ trách", "chức vụ", "xưng hô"...). private = true chỉ khi người đó dặn giữ riêng.
Không có gì thì trả về [].`,
      temperature: 0.1,
      maxOutputTokens: 4096,
      responseMimeType: 'application/json',
      responseJsonSchema: FACTS_SCHEMA,
      ...(model.includes('flash') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    }),
  }, { purpose: 'facts' });
  try {
    const list = JSON.parse(res.text || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
