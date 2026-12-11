import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PortalClient } from '../src/portalClient.js';

// portal giả: token "t1" hết hạn sau lần login đầu, trả 403 như portal thật
function fakePortal() {
  const state = { logins: 0, valid: '' };
  const fetchImpl = async (url, { headers }) => {
    const reply = (status, obj) => ({ status, ok: status < 400, text: async () => JSON.stringify(obj) });
    if (url.endsWith('/api/auth/login')) {
      state.valid = `t${++state.logins}`;
      return reply(200, { token: state.valid });
    }
    if (headers.Authorization !== `Bearer ${state.valid}`) return reply(403, { message: 'Invalid or expired token' });
    return reply(200, []);
  };
  return { state, fetchImpl };
}

test('token hết hạn (403) thì đăng nhập lại một lần cho cả các request song song', async () => {
  const { state, fetchImpl } = fakePortal();
  const client = new PortalClient({ baseUrl: 'http://portal', fetchImpl });
  await client.login('u', 'p');
  state.valid = 'expired';
  const rows = await Promise.all(Array.from({ length: 13 }, (_, i) => client.getFlows('2026-11-01', `S${i}`)));
  assert.equal(rows.length, 13);
  assert.equal(state.logins, 2);
});

test('403 không liên quan token thì không đăng nhập lại', async () => {
  let logins = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/auth/login')) { logins++; return { status: 200, ok: true, text: async () => '{"token":"t"}' }; }
    return { status: 403, ok: false, text: async () => '{"message":"Forbidden"}' };
  };
  const client = new PortalClient({ baseUrl: 'http://portal', fetchImpl });
  await client.login('u', 'p');
  await assert.rejects(client.request('/x'), /HTTP 403/);
  assert.equal(logins, 1);
});
