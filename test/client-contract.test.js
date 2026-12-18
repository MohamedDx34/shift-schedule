'use strict';
// Runs the REAL API client that ships inside public/index.html (window.UPApi) against a REAL server process.
// If the front-end and the back-end ever drift apart, this is the test that notices.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
let server, base, tmp;
// Values made inside the vm are from another JavaScript realm; round-trip them so deepEqual compares plain data.
const plain = (x) => JSON.parse(JSON.stringify(x));

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// The client does its first handshake with a SYNCHRONOUS XMLHttpRequest, which has no Node equivalent. This stand-in
// blocks on a short-lived child process instead (so the server must live in another process, as it does in this test).
const CHILD = `
let buf=''; process.stdin.on('data',d=>buf+=d).on('end',async()=>{
  const r=JSON.parse(buf);
  try{ const res=await fetch(r.url,{method:r.method,headers:r.headers});
    process.stdout.write(JSON.stringify({status:res.status,text:await res.text(),setCookie:res.headers.getSetCookie()}));
  }catch(e){ process.stdout.write(JSON.stringify({status:0,text:'',setCookie:[]})); } });`;

function makeJar() {
  const jar = { cookie: '' };
  jar.absorb = (list) => { for (const c of list) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (pair.slice(0, i) === 'sb_session') jar.cookie = pair.slice(i + 1) ? pair : ''; } };
  return jar;
}

/** Loads the page's client script into a fresh "browser" that shares `jar`, like a page reload would. */
function loadClient(jar) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const start = html.indexOf('/* Starbase API client');
  assert.ok(start > 0, 'the API client script is in index.html');
  const script = html.slice(start, html.indexOf('</script>', start));

  class XMLHttpRequest {
    open(method, url) { this.method = method; this.url = url; this.headers = {}; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send() {
      const r = spawnSync(process.execPath, ['-e', CHILD], { input: JSON.stringify({ url: base + this.url, method: this.method, headers: { ...this.headers, ...(jar.cookie ? { cookie: jar.cookie } : {}) } }), encoding: 'utf8' });
      const out = JSON.parse(r.stdout);
      this.status = out.status; this.responseText = out.text; jar.absorb(out.setCookie);
    }
  }
  const fetchShim = async (url, init = {}) => {
    const res = await fetch(base + url, { ...init, headers: { ...(init.headers || {}), ...(jar.cookie ? { cookie: jar.cookie } : {}) } });
    jar.absorb(res.headers.getSetCookie());
    return res;
  };
  const ctx = vm.createContext({
    location: { protocol: 'http:' },
    document: { querySelector: (s) => (s === 'meta[name="starbase-api"]' ? {} : null) },
    XMLHttpRequest, fetch: fetchShim, console,
  });
  ctx.window = ctx;
  vm.runInContext(script, ctx);
  return ctx.UPApi;
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starbase-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port), HOST: '127.0.0.1', DATABASE_PATH: path.join(tmp, 'db.sqlite'), DEMO_MODE: 'true', LOGIN_RATE_MAX: '10000', SIGNUP_RATE_MAX: '10000' },
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch { /* still starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(async () => {
  if (server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the real front-end client against the real server', () => {
  const jar = makeJar();

  it('the first synchronous handshake switches API mode on, signed out', () => {
    const api = loadClient(makeJar());
    assert.equal(api.enabled, true);
    assert.equal(api.demo, true);
    assert.equal(api.user, null);
    assert.deepEqual(plain(api.teams), [], 'the public team list');
  });

  it('wrong credentials surface as err.code = bad_credentials; validation as err.fields', async () => {
    const api = loadClient(makeJar());
    await assert.rejects(api.login('EMP-2481', 'wrong-password', false), (e) => e.code === 'bad_credentials' && e.status === 401);
    await assert.rejects(api.login('nope', ''), (e) => e.code === 'validation' && !!e.fields.id && !!e.fields.password);
  });

  it('accepts a four-digit employee ID in the API client', async () => {
    const api = loadClient(makeJar());
    const result = await api.login('2481', 'demo123');
    assert.equal(result.user.id, 'EMP-2481');
  });

  it('an Agent signs in and refresh() loads their account, the directory, teams, sources and orders', async () => {
    const api = loadClient(jar);
    const r = await api.login('EMP-2481', 'demo123', true);
    assert.equal(r.user.id, 'EMP-2481');
    await api.refresh();
    assert.equal(api.user.role, 'Agent');
    assert.ok(api.accounts().some((a) => a.id === 'EMP-2481' && a.status === 'approved' && a.passHash === 'server'));
    assert.deepEqual(plain(api.ordersOf('EMP-2481')), []);
    assert.equal(api.sourcesRecord, null);
  });

  it('creates orders through API.request and reads them back in the shape the page uses', async () => {
    const api = loadClient(jar);
    await api.login('EMP-2481', 'demo123');
    await api.request('POST', '/api/orders', { id: 'ocontract1', number: 'CT-1', amount: 99.99, customerPhone: '0501112222', payment: 'insurance', source: 'Tawuniya Refill', status: 'waiting' });
    await api.request('POST', '/api/orders/ocontract1/comments', { text: 'first!' });
    await api.refresh();
    const [o] = api.ordersOf('emp-2481');   // lower-case lookup works, as the page does it
    assert.equal(o.id, 'ocontract1'); assert.equal(o.number, 'CT-1'); assert.equal(o.amount, 99.99);
    assert.equal(o.payment, 'insurance'); assert.equal(o.source, 'Tawuniya Refill'); assert.equal(o.status, 'waiting');
    assert.equal(o.agentId, 'EMP-2481'); assert.equal(o.agentName, 'Jordan Lee'); assert.equal(o.completedAt, null);
    assert.equal(o.comments.length, 1); assert.equal(o.comments[0].text, 'first!'); assert.equal(typeof o.comments[0].id, 'string');
    assert.equal(o.comments[0].authorName, 'Jordan Lee');
  });

  it('a page reload (the NEXT synchronous handshake) already knows who is signed in and has the orders', () => {
    const api = loadClient(jar);   // same cookie, brand-new page
    assert.equal(api.user.id, 'EMP-2481');
    assert.equal(api.ordersOf('EMP-2481')[0].number, 'CT-1');
  });

  it('the synchronous order loader pages through more than 200 orders (offset += 200)', async () => {
    const api = loadClient(jar);
    // Insert 205 more straight through the API so the loader needs 2 pages.
    for (let i = 0; i < 205; i++) await api.request('POST', '/api/orders', { number: 'MANY-' + i, amount: 10, customerPhone: '0501112222', payment: 'cash', source: 'Inbound', status: 'pending' });
    const reloaded = loadClient(jar);
    assert.equal(reloaded.ordersOf('EMP-2481').length, 206);
    assert.equal(new Set(reloaded.ordersOf('EMP-2481').map((x) => x.id)).size, 206, 'no order twice, none missing across the page boundary');
  });

  it('after sign-out the next handshake is a visitor again', async () => {
    const api = loadClient(jar);
    await api.logout();
    assert.equal(api.user, null);
    assert.equal(loadClient(jar).user, null);
  });

  it('a Manager and the Admin get the account list in the shape the Employee Accounts page reads', async () => {
    const mgr = loadClient(makeJar());
    await mgr.login('EMP-1001', 'demo123'); await mgr.refresh();
    assert.equal(mgr.user.role, 'Manager');
    const a = mgr.accounts();
    assert.equal(a.length, 5, 'no team yet, so everyone is in the same group');
    const hana = a.find((x) => x.id === 'EMP-1001');
    assert.deepEqual(Object.keys(hana).sort(), ['branch', 'email', 'id', 'joined', 'name', 'passHash', 'phone', 'role', 'status', 'teamId']);
    assert.equal(hana.teamId, '');
    assert.equal(mgr.ordersOf('EMP-2481').length, 206, 'the Manager sees the Agent\'s orders');

    const adm = loadClient(makeJar());
    await adm.login('EMP-9000', 'demo123'); await adm.refresh();
    const t = await adm.request('POST', '/api/teams', { name: 'Night shift' });
    await adm.refresh();
    assert.deepEqual(plain(adm.teamsList()), [{ id: String(t.team.id), name: 'Night shift' }]);
  });

  it('sign-up requests show up for the Manager as pending accounts the page can approve', async () => {
    await loadClient(makeJar()).request('POST', '/api/auth/signup', { id: 'EMP-1234', name: 'New Person', mobile: '01011112222', email: 'new@example.com', password: 'Passw0rd!', terms: true, teamId: 1 });
    const adm = loadClient(makeJar());
    await adm.login('EMP-9000', 'demo123'); await adm.refresh();
    const p = adm.accounts().find((x) => x.id === 'EMP-1234');
    assert.equal(p.status, 'pending'); assert.equal(p.role, 'Agent'); assert.equal(p.teamId, '1'); assert.ok(p.requestId);
    await adm.request('POST', `/api/accounts/requests/${p.requestId}/approve`, { role: 'Agent', teamId: 1 });
    await adm.refresh();
    assert.equal(adm.accounts().find((x) => x.id === 'EMP-1234').status, 'approved');
  });

  it('verify() is true only for the right password', async () => {
    const api = loadClient(makeJar());
    await api.login('EMP-9000', 'demo123'); await api.refresh();
    assert.equal(await api.verify('demo123'), true);
    assert.equal(await api.verify('nope'), false);
    assert.equal(api.user.id, 'EMP-9000', 'a wrong password does not sign anyone out');
  });
});
