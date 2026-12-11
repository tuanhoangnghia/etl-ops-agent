// Chạy MỘT LẦN trên máy bạn: quét QR bằng tài khoản Zalo PHỤ, in ra credentials + danh sách nhóm.
// Dùng:  node scripts/zalo-login.js
import { Zalo, LoginQRCallbackEventType } from 'zca-js';
import fs from 'node:fs';

const zalo = new Zalo();
let creds;
const api = await zalo.loginQR({ qrPath: 'zalo-qr.png' }, (event) => {
  if (event.type === LoginQRCallbackEventType.QRCodeGenerated) {
    event.actions.saveToFile('zalo-qr.png');
    console.log('Mở file zalo-qr.png và quét bằng ứng dụng Zalo (tài khoản phụ)...');
  } else if (event.type === LoginQRCallbackEventType.QRCodeScanned) {
    console.log(`Đã quét bởi: ${event.data.display_name}. Hãy bấm xác nhận trên điện thoại.`);
  } else if (event.type === LoginQRCallbackEventType.GotLoginInfo) {
    creds = event.data;
  }
});

if (creds) {
  fs.writeFileSync('zalo-creds.json', JSON.stringify(creds));
  console.log('\nĐã lưu zalo-creds.json (BÍ MẬT, không commit). Nội dung này đưa vào secret ZALO_CREDS.');
}

const groups = await api.getAllGroups();
const ids = Object.keys(groups.gridVerMap || {});
console.log(`\nCác nhóm (${ids.length}):`);
for (const id of ids) {
  const info = await api.getGroupInfo(id);
  console.log(`${id}  ${info.gridInfoMap?.[id]?.name ?? ''}`);
}
console.log('\nChép groupId của nhóm báo cáo vào secret ZALO_GROUP_ID.');
api.listener?.stop?.();
process.exit(0);
