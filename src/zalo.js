import { Zalo, ThreadType, Urgency } from 'zca-js';
import { env, requireEnv } from './config.js';

// ZALO_CREDS = JSON {cookie, imei, userAgent} do scripts/zalo-login.js tạo ra.
// report: chuỗi, hoặc { text, styles, mentions, important } từ renderReport().
export async function sendToGroup(report) {
  const creds = JSON.parse(requireEnv('ZALO_CREDS'));
  const groupId = requireEnv('ZALO_GROUP_ID');
  const r = typeof report === 'string' ? { text: report } : report;
  const zalo = new Zalo();
  const api = await zalo.login(creds);
  try {
    await api.sendMessage({
      msg: r.text,
      styles: r.styles,
      mentions: r.mentions?.length ? r.mentions : undefined,
      urgency: r.important ? Urgency.Important : Urgency.Default,
    }, groupId, ThreadType.Group);
  } finally {
    api.listener?.stop?.();
  }
}

// ZALO_MENTIONS="uid1:Tên A,uid2:Tên B" — người được tag khi có lỗi.
export function mentionPeople() {
  return env('ZALO_MENTIONS', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(':');
      return { uid: s.slice(0, i).trim(), name: s.slice(i + 1).trim() };
    })
    .filter((p) => p.uid && p.name);
}
