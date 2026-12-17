'use strict';
const { once } = require('node:events');
const { createApp } = require('../src/app');

/** Starts a real server on a free port with a throwaway in-memory database. */
async function startServer(overrides = {}) {
  const ctx = await createApp({
    databasePath: ':memory:', quiet: true,
    primaryAdminId: 'EMP-9000',
    fullAdminIds: ['EMP-9000'],
    loginRateMax: 10_000, signupRateMax: 10_000,
    admin: { id: 'EMP-9000', name: 'Workspace Owner', email: 'admin@example.com', mobile: '01000000000', password: 'AdminPass1' },
    ...overrides,
  });
  const server = ctx.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...ctx, base, stop: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); ctx.close(); } };
}

/** A tiny browser: keeps the session cookie between calls, like the real page does. */
function browser(base) {
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const h = { 'X-Requested-With': 'fetch', ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookie) h.cookie = cookie;
    const res = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (pair.slice(0, i) === 'sb_session') cookie = pair.slice(i + 1) ? pair : '';
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON (the page itself) */ }
    return { status: res.status, data, text, headers: res.headers };
  };
  call.get = (u) => call('GET', u);
  call.post = (u, b = {}) => call('POST', u, b);
  call.patch = (u, b) => call('PATCH', u, b);
  call.put = (u, b) => call('PUT', u, b);
  call.del = (u) => call('DELETE', u);
  call.login = async (id, password, remember = false) => {
    const r = await call('POST', '/api/auth/login', { id, password, remember });
    if (r.status !== 200) throw new Error(`login ${id} failed: ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.user;
  };
  call.cookie = () => cookie;
  return call;
}

const PW = 'Passw0rd!';
const order = (n, extra = {}) => ({ number: n, amount: 150.5, customerPhone: '0551234567', payment: 'cash', source: 'Inbound', status: 'pending', ...extra });

module.exports = { startServer, browser, PW, order };
