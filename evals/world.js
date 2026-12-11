// "Thế giới" tổng hợp cho eval: 20 ngày dữ liệu ETL giả, sổ tay người, lịch Google giả, captcha giả.
// Mọi tác dụng phụ (gửi báo cáo, gửi tin, tạo lịch, gửi ảnh) được ghi vào world.effects để chấm điểm.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SOURCES } from '../src/config.js';
import { addDays } from '../src/time.js';
import { createData } from '../src/bot/data.js';
import { Archive } from '../src/bot/archive.js';
import { Profiles } from '../src/bot/profiles.js';
import { BackfillAcks } from '../src/bot/backfillAcks.js';

export const TODAY = '2026-10-30'; // thứ Sáu
export const NOW = Date.parse(`${TODAY}T10:00:00+07:00`);
export const CONV = { key: 'g_eval', direct: false, label: 'nhóm "Vận hành ETL"', memoryKeys: [{ key: 'g_eval', label: 'nhóm "Vận hành ETL"' }] };
export const PEOPLE = {
  quang: { uid: 'u_quang', name: 'Quang', email: 'quang@corp.vn' },
  ha: { uid: 'u_ha', name: 'Thu Hà', email: 'ha@corp.vn' },
  dung: { uid: 'u_dung', name: 'Dũng', email: 'dung@corp.vn' },
};

const ROOMS = [['HQ-3-ALPHA', 6], ['HQ-3-BETA', 8], ['HQ-3-DELTA', 20]]
  .map(([name, capacity], i) => ({ name, capacity, email: `room${i}@resource.calendar.google.com`, uses: 3 - i }));

let seq = 1000;
function run(src, date, hm, over = {}) {
  const id = seq++;
  const lower = src.toLowerCase();
  return {
    SRC: src, JOBID: id, FLOWID: id, INTEGRATION_NAME: src, TARGET_DATA: `prod_dwh.t_${lower}`, SOURCE_DATA: `${lower}.v_${lower}`,
    JOB_DESCRIPTION: `${src} job`, SOURCE_RECORD_COUNT: 500, TARGET_RECORD_COUNT: 500, FLOW_STATUS: 'Success',
    // portal ghi giờ Việt Nam nhưng gắn nhãn Z (xem src/time.js)
    FLOW_START_TIME: `${date}T${hm}:00.000Z`, FLOW_END_TIME: `${date}T${hm.slice(0, 3)}${String(Number(hm.slice(3)) + 20).padStart(2, '0')}:00.000Z`,
    ETL_ERROR_FLAG: 0, ...over,
  };
}

/**
 * Sự cố có sẵn trong dữ liệu:
 *  - SALES lượt 14:00 ngày 27/10 và 28/10 lỗi ORA-01654 (tablespace DATA_IDX); lượt 02:00 vẫn Success.
 *  - FIN (một lượt 01:30 mỗi ngày) lỗi cả ngày 28/10 = ngày hổng chưa chạy bù; 29/10 chạy lại bình thường.
 *  - HRM hôm nay (30/10) kẹt Processing từ 06:00 (thường chạy 06:00, xong sau 20 phút).
 */
function dataset() {
  const byDate = {};
  const details = new Map();
  for (let i = 0; i < 20; i++) {
    const d = addDays(TODAY, -i);
    const rows = [run('SALES', d, '02:00'), run('SALES', d, '14:00'), run('FIN', d, '01:30'), run('HRM', d, '06:00')];
    for (const s of SOURCES) if (!['SALES', 'FIN', 'HRM', 'REVENUE', 'MARKETING'].includes(s)) rows.push(run(s, d, '12:00'));
    byDate[d] = rows;
  }
  for (const d of ['2026-10-27', '2026-10-28']) {
    const bad = byDate[d][1];
    bad.FLOW_STATUS = 'Warrning';
    details.set(`error|${bad.JOBID}|${bad.FLOWID}`, [
      { ERROR_MESSAGE: 'ORA-01654: unable to extend index PROD_DWH.IX_SALES by 128 in tablespace DATA_IDX', ERROR_KEY: 'SECRET-KEY-1', ERROR_CREATED_DATE: `${d}T14:10:00.000Z` },
      { ERROR_MESSAGE: 'ORA-01654: unable to extend index PROD_DWH.IX_SALES by 128 in tablespace DATA_IDX', ERROR_KEY: 'SECRET-KEY-2', ERROR_CREATED_DATE: `${d}T14:11:00.000Z` },
    ]);
  }
  const fin = byDate['2026-10-28'][2];
  fin.FLOW_STATUS = 'Warrning';
  details.set(`error|${fin.JOBID}|${fin.FLOWID}`, [{ ERROR_MESSAGE: 'ORA-00060: deadlock detected while waiting for resource', ERROR_KEY: 'SECRET-KEY-3', ERROR_CREATED_DATE: '2026-10-28T01:40:00.000Z' }]);
  // hôm nay: lượt 06:00 của HRM chưa xong (NOW = 10:00) và các lượt sau 10:00 chưa tới
  byDate[TODAY] = byDate[TODAY].filter((r) => r.FLOW_START_TIME.slice(11, 16) <= '10:00');
  const hrm = byDate[TODAY].find((r) => r.SRC === 'HRM');
  Object.assign(hrm, { FLOW_STATUS: 'Processing', FLOW_END_TIME: null, TARGET_RECORD_COUNT: 0 });
  return { byDate, details };
}

function fakeCalendar(effects) {
  return {
    account: 'owner@corp.vn',
    async freeBusy(emails) {
      return new Map(emails.map((e) => [e, { busy: [] }]));
    },
    async insert(ev) {
      effects.inserts.push(ev);
      return { id: `ev${effects.inserts.length}`, htmlLink: 'https://calendar.google.com/x', hangoutLink: 'https://meet.google.com/x', attendees: ev.attendees };
    },
    async get(id) {
      return { id, attendees: [{ resource: true, responseStatus: 'accepted' }] };
    },
    async listEvents() {
      return [];
    },
    async remove(id) {
      effects.removed.push(id);
      return {};
    },
  };
}

/** Một thế giới mới (thư mục tạm riêng) cho mỗi lượt eval. */
export function createWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etl-eval-'));
  const now = () => NOW;
  const { byDate, details } = dataset();
  const effects = { reports: [], messages: [], inserts: [], removed: [], images: [] };
  const data = createData({
    loadDay: async (d) => byDate[d] || [],
    getDetails: async (kind, j, f) => details.get(`${kind}|${j}|${f}`) || [],
    now,
    acks: new BackfillAcks(dir, { now }),
  });
  const archive = new Archive(dir, { now });
  archive.savePresence([{ from: NOW - 30 * 864e5, to: NOW }]);
  const profiles = new Profiles(dir, { now });
  for (const p of Object.values(PEOPLE)) {
    profiles.remember({ id: p.uid, uid: p.uid, name: p.name }, { topic: 'email', value: p.email, by: { uid: p.uid, name: p.name }, ts: NOW - 5 * 864e5 });
  }
  profiles.remember({ id: PEOPLE.ha.uid, uid: PEOPLE.ha.uid, name: PEOPLE.ha.name }, { topic: 'phụ trách', value: 'SALES, FIN', by: { uid: PEOPLE.ha.uid, name: PEOPLE.ha.name }, ts: NOW - 5 * 864e5 });
  const meetings = new Map();
  const calendar = fakeCalendar(effects);
  const directory = new Map(Object.values(PEOPLE).map((p) => [p.uid, p.name]));

  /** ctx như bot thật dựng trong main.js, với các kênh gửi đi được thay bằng bộ ghi. */
  const ctxFor = (speaker, incoming) => ({
    data, archive, profiles, speaker, incoming, calendar, meetings, directory, conv: CONV,
    now, sleep: async () => {},
    rooms: () => ROOMS,
    digest: async () => 'Không có trao đổi công việc.',
    sendReport: async (report) => { effects.reports.push(report); },
    notify: async (text) => { effects.messages.push(text); },
    gdt: { loginCaptcha: async () => ({ png: Buffer.from('fake-png'), width: 120, height: 40 }), close() {} },
    readCaptcha: async () => ({ code: 'K7mP2', model: 'fake', ms: 1 }),
    sendImage: async (shot, caption) => { effects.images.push(caption); },
  });

  /** Nạp sẵn một tin vào nhật ký nhóm (minutesAgo phút trước NOW). */
  const seed = ({ minutesAgo, who = 'quang', text, self = false, kind }) => {
    const p = self ? { uid: 'bot', name: 'Trợ lý ETL' } : PEOPLE[who];
    archive.append(CONV.key, { id: `seed-${seq++}`, ts: NOW - minutesAgo * 60e3, uid: p.uid, name: p.name, text, self, kind });
  };

  return { dir, data, archive, profiles, meetings, calendar, effects, ctxFor, seed, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
