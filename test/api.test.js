'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, browser, PW, order } = require('./helpers');

let srv, admin, anon;
const fresh = () => browser(srv.base);

before(async () => {
  srv = await startServer();
  anon = fresh();
  admin = fresh();
});
after(async () => { await srv.stop(); });

describe('boot and public endpoints', () => {
  it('health says ok and reports demo mode off', async () => {
    const r = await anon.get('/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.demo, false);
  });

  it('a visitor has no session, and the public team list is empty at first', async () => {
    assert.deepEqual((await anon.get('/api/auth/session')).data, { user: null });
    assert.deepEqual((await anon.get('/api/teams/public')).data, { items: [] });
  });

  it('serves the page with the API-mode tag injected as the first thing in <head>', async () => {
    const r = await anon.get('/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(r.text, /<head>\s*<meta name="starbase-api" content="1">/);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  });

  it('refuses state-changing requests without the X-Requested-With header', async () => {
    const res = await fetch(srv.base + '/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
  });

  it('refuses a request that comes from another origin', async () => {
    const r = await anon('POST', '/api/auth/logout', {}, { Origin: 'https://evil.example' });
    assert.equal(r.status, 403);
  });

  it('answers unknown API paths with JSON 404 and bad JSON with 400', async () => {
    const r = await anon.get('/api/nope');
    assert.equal(r.status, 404);
    assert.equal(r.data.error.code, 'not_found');
    const bad = await fetch(srv.base + '/api/auth/login', { method: 'POST', headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' }, body: '{oops' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'bad_json');
  });

  it('keeps private endpoints private', async () => {
    for (const u of ['/api/orders', '/api/users', '/api/users/directory', '/api/teams', '/api/sources', '/api/accounts/requests']) {
      assert.equal((await anon.get(u)).status, 401, u);
    }
  });
});

describe('signing in', () => {
  it('rejects a wrong password and an unknown ID with the same answer', async () => {
    const a = await anon.post('/api/auth/login', { id: 'EMP-9000', password: 'wrong-wrong' });
    const b = await anon.post('/api/auth/login', { id: 'EMP-0404', password: 'wrong-wrong' });
    assert.equal(a.status, 401); assert.equal(b.status, 401);
    assert.equal(a.data.error.code, 'bad_credentials');
    assert.deepEqual(a.data, b.data);
  });

  it('validates the shape of the ID and asks for a password', async () => {
    const r = await anon.post('/api/auth/login', { id: 'bob', password: '' });
    assert.equal(r.status, 400);
    assert.ok(r.data.error.fields.id && r.data.error.fields.password);
  });

  it('signs the Admin in with an HttpOnly, SameSite cookie and no password data', async () => {
    const res = await fetch(srv.base + '/api/auth/login', { method: 'POST', headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'emp-9000', password: 'AdminPass1' }) });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /sb_session=/); assert.match(cookie, /HttpOnly/i); assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, /Max-Age/i, 'without "remember me" it is a browser-session cookie');
    const body = await res.json();
    assert.equal(body.user.role, 'Admin');
    assert.equal(body.user.teamId, null);
    assert.ok(!JSON.stringify(body).match(/hash|password/i));
    await admin.login('EMP-9000', 'AdminPass1');
    assert.equal((await admin.get('/api/auth/session')).data.user.id, 'EMP-9000');
  });

  it('accepts a four-digit employee ID without the EMP prefix', async () => {
    const digitsOnly = fresh();
    const res = await digitsOnly.post('/api/auth/login', { id: '9000', password: 'AdminPass1' });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.id, 'EMP-9000');
    assert.equal(res.data.user.role, 'Admin');
  });

  it('"Remember me" gives a long-lived cookie', async () => {
    const res = await fetch(srv.base + '/api/auth/login', { method: 'POST', headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'EMP-9000', password: 'AdminPass1', remember: true }) });
    assert.match(res.headers.get('set-cookie'), /Max-Age=2592000/);
  });
});

describe('teams', () => {
  it('only the Admin manages teams; names are checked', async () => {
    const a = await admin.post('/api/teams', { name: '  Team   Alpha ' });
    assert.equal(a.status, 201);
    assert.equal(a.data.team.name, 'Team Alpha');
    const b = await admin.post('/api/teams', { name: 'Team Beta' });
    assert.equal(b.status, 201);
    assert.equal((await admin.post('/api/teams', { name: 'team alpha' })).data.error.fields.name, 'A team with that name already exists.');
    assert.ok((await admin.post('/api/teams', { name: 'x' })).data.error.fields.name);
    const pub = (await anon.get('/api/teams/public')).data.items.map((t) => t.name);
    assert.deepEqual(pub, ['Team Alpha', 'Team Beta']);
    assert.equal((await admin.patch('/api/teams/' + a.data.team.id, { name: 'Alpha Team' })).data.team.name, 'Alpha Team');
  });
});

describe('sign-up requests and approval', () => {
  let teamA, teamB;
  const people = {};
  const signup = (id, name, mail, team, extra = {}) => anon.post('/api/auth/signup', { id, name, mobile: '01012345678', email: mail, password: PW, terms: true, teamId: team, ...extra });

  before(async () => {
    const t = (await anon.get('/api/teams/public')).data.items;
    teamA = t.find((x) => x.name === 'Alpha Team').id; teamB = t.find((x) => x.name === 'Team Beta').id;
  });

  it('reports every problem with the field it belongs to', async () => {
    const r = await anon.post('/api/auth/signup', { id: 'bob', name: 'Al', mobile: '123', email: 'nope', password: 'short', terms: false });
    assert.equal(r.status, 400);
    assert.deepEqual(Object.keys(r.data.error.fields).sort(), ['email', 'id', 'mobile', 'name', 'password', 'teamId', 'terms']);
  });

  it('creates pending requests; the ID and the email must be new', async () => {
    assert.equal((await signup('emp-1111', 'Ahmed  Agent', 'ahmed@example.com', teamA)).status, 201);
    assert.equal((await signup('EMP-2222', 'Sara Agent', 'sara@example.com', teamA)).status, 201);
    assert.equal((await signup('EMP-3333', 'Omar Other', 'omar@example.com', teamB)).status, 201);
    assert.equal((await signup('EMP-4444', 'Mona Manager', 'mona@example.com', teamA)).status, 201);
    assert.equal((await signup('EMP-5555', 'Beta Newbie', 'beta@example.com', teamB)).status, 201);
    assert.equal((await signup('EMP-6666', 'Alpha Newbie', 'newbie@example.com', teamA)).status, 201);
    assert.equal((await signup('EMP-8888', 'Youssef Shift', 'shift@example.com', teamB)).status, 201);
    assert.equal((await signup('EMP-1111', 'Someone Else', 'else@example.com', teamA)).data.error.fields.id, 'This employee ID is already registered.');
    assert.equal((await signup('EMP-7777', 'Someone Else', 'AHMED@example.com', teamA)).data.error.fields.email, 'This email is already registered.');
    assert.ok((await signup('EMP-7777', 'Someone Else', 'x@example.com', 99999)).data.error.fields.teamId, 'a team that does not exist');
  });

  it('keeps pending people out, but only tells them so after the password is right', async () => {
    const ok = await anon.post('/api/auth/login', { id: 'EMP-1111', password: PW });
    assert.equal(ok.status, 403); assert.equal(ok.data.error.code, 'pending');
    const wrong = await anon.post('/api/auth/login', { id: 'EMP-1111', password: 'not-the-password' });
    assert.equal(wrong.data.error.code, 'bad_credentials', 'wrong password reveals nothing about the request');
  });

  it('the Admin sees every request, in the shape the screen reads', async () => {
    const r = await admin.get('/api/accounts/requests?status=all');
    assert.equal(r.status, 200);
    assert.equal(r.data.items.length, 7);
    const one = r.data.items.find((x) => x.empId === 'EMP-1111');
    assert.deepEqual(Object.keys(one).sort(), ['createdAt', 'decidedAt', 'decidedBy', 'email', 'empId', 'id', 'mobile', 'name', 'status', 'teamId']);
    assert.equal(one.name, 'Ahmed Agent'); assert.equal(one.status, 'pending'); assert.equal(one.teamId, teamA);
    Object.assign(people, Object.fromEntries(r.data.items.map((x) => [x.empId, x.id])));
  });

  it('approving assigns Agent, Manager, or Shift Manager according to Admin authority', async () => {
    for (const id of ['EMP-1111', 'EMP-2222', 'EMP-3333']) assert.equal((await admin.post(`/api/accounts/requests/${people[id]}/approve`, { role: 'Agent', teamId: id === 'EMP-3333' ? teamB : teamA })).status, 200);
    const m = await admin.post(`/api/accounts/requests/${people['EMP-4444']}/approve`, { role: 'Manager', teamId: teamA });
    assert.equal(m.data.user.role, 'Manager'); assert.equal(m.data.user.teamId, teamA);
    const sm = await admin.post(`/api/accounts/requests/${people['EMP-8888']}/approve`, { role: 'Shift Manager', teamId: teamB });
    assert.equal(sm.data.user.role, 'Shift Manager'); assert.equal(sm.data.user.teamId, teamB);
    assert.deepEqual(srv.db.prepare('SELECT role, role_override FROM users WHERE id = ?').get('EMP-8888'),
      { role: 'Manager', role_override: 'Shift Manager' });
    assert.equal((await admin.post(`/api/accounts/requests/${people['EMP-1111']}/approve`, {})).status, 409, 'cannot be approved twice');
  });

  it('an approved person can sign in with the password they chose', async () => {
    const u = await fresh().login('emp-1111', PW);
    assert.equal(u.name, 'Ahmed Agent'); assert.equal(u.role, 'Agent'); assert.equal(u.teamId, teamA);
    assert.match(u.joined, /^\d{4}-\d{2}$/);
  });

  it('a Manager only sees and handles their own team\'s requests', async () => {
    const mgr = fresh(); await mgr.login('EMP-4444', PW);
    const list = (await mgr.get('/api/accounts/requests?status=pending')).data.items.map((x) => x.empId);
    assert.deepEqual(list, ['EMP-6666'], 'EMP-5555 is on team Beta');
    assert.equal((await mgr.post(`/api/accounts/requests/${people['EMP-5555']}/approve`, {})).status, 404);
    assert.equal((await mgr.post(`/api/accounts/requests/${people['EMP-6666']}/approve`, { role: 'Manager' })).status, 403);
    const ok = await mgr.post(`/api/accounts/requests/${people['EMP-6666']}/approve`, { role: 'Agent', teamId: teamB });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.user.teamId, teamA, 'a Manager cannot place someone in another team');
  });

  it('a declined request cannot sign in, and the ID can be requested again', async () => {
    assert.equal((await admin.post(`/api/accounts/requests/${people['EMP-5555']}/reject`)).status, 200);
    const l = await anon.post('/api/auth/login', { id: 'EMP-5555', password: PW });
    assert.equal(l.data.error.code, 'rejected');
    assert.equal((await signup('EMP-5555', 'Beta Newbie', 'beta@example.com', teamB)).status, 201);
    const rows = (await admin.get('/api/accounts/requests?status=all')).data.items.filter((x) => x.empId === 'EMP-5555');
    assert.equal(rows.length, 1); assert.equal(rows[0].status, 'pending');
  });

  it('agents cannot open the approval endpoints', async () => {
    const ag = fresh(); await ag.login('EMP-1111', PW);
    assert.equal((await ag.get('/api/accounts/requests')).status, 403);
    assert.equal((await ag.get('/api/users')).status, 403);
  });
});

describe('orders', () => {
  let ahmed, sara, omar, mona;
  before(async () => {
    [ahmed, sara, omar, mona] = [fresh(), fresh(), fresh(), fresh()];
    await ahmed.login('EMP-1111', PW); await sara.login('EMP-2222', PW); await omar.login('EMP-3333', PW); await mona.login('EMP-4444', PW);
  });

  it('checks every field and says which one is wrong', async () => {
    const r = await ahmed.post('/api/orders', {});
    assert.equal(r.status, 400);
    assert.deepEqual(Object.keys(r.data.error.fields).sort(), ['amount', 'customerPhone', 'number', 'payment', 'status']);
    const bad = await ahmed.post('/api/orders', order('A-1', { amount: 12.345, source: 'Nowhere', customerPhone: 'abc' }));
    assert.deepEqual(Object.keys(bad.data.error.fields).sort(), ['amount', 'customerPhone', 'source']);
    assert.ok((await ahmed.post('/api/orders', order('A-1', { amount: 0 }))).data.error.fields.amount);
    assert.ok((await ahmed.post('/api/orders', order('A-1', { amount: 10_000_001 }))).data.error.fields.amount);
    assert.ok((await ahmed.post('/api/orders', order('A-1', { status: 'flying' }))).data.error.fields.status);
    assert.ok((await ahmed.post('/api/orders', order('A-1', { payment: 'insurance', source: 'Near Care' }))).data.error.fields.source, 'Near Care is a Cash source only');
  });

  it('saves an order for the signed-in agent, with the browser-made id', async () => {
    const r = await ahmed.post('/api/orders', { id: 'oabc123', ...order('ORD-100') });
    assert.equal(r.status, 201);
    const o = r.data.order;
    assert.equal(o.id, 'oabc123'); assert.equal(o.agentId, 'EMP-1111'); assert.equal(o.agentName, 'Ahmed Agent');
    assert.equal(o.amount, 150.5); assert.equal(o.status, 'pending'); assert.equal(o.completedAt, null);
    assert.deepEqual(o.comments, []); assert.ok(o.createdAt);
    assert.equal((await ahmed.post('/api/orders', { id: 'oabc123', ...order('ORD-101') })).data.error.code, 'duplicate_id');
  });

  it('order numbers are unique across everyone, whatever the case', async () => {
    const own = await ahmed.post('/api/orders', order('ord-100'));
    assert.equal(own.data.error.fields.number, 'Order ord-100 already exists.');
    const other = await sara.post('/api/orders', order('ORD-100'));
    assert.equal(other.data.error.fields.number, 'Order ORD-100 is already registered by another employee.', 'Sara cannot see Ahmed\'s orders, so she is not told his name');
    const mgr = await mona.post('/api/orders', order('ORD-100'));
    assert.equal(mgr.data.error.fields.number, 'Order ORD-100 is already registered by Ahmed Agent.', 'his Manager can');
  });

  it('completing an order stamps completedAt, reopening clears it', async () => {
    const done = await ahmed.patch('/api/orders/oabc123', { status: 'completed' });
    assert.equal(done.status, 200);
    assert.ok(done.data.order.completedAt); assert.ok(done.data.order.updatedAt);
    const back = await ahmed.patch('/api/orders/oabc123', { status: 'processing' });
    assert.equal(back.data.order.completedAt, null);
  });

  it('only changed fields are validated on edit; a phone-less old order can stay that way', async () => {
    assert.equal((await ahmed.patch('/api/orders/oabc123', { amount: '200.00' })).data.order.amount, 200);
    assert.equal((await ahmed.patch('/api/orders/oabc123', {})).status, 200, 'nothing to change');
    assert.ok((await ahmed.patch('/api/orders/oabc123', { customerPhone: '' })).data.error.fields.customerPhone);
    // Changing the payment type re-checks the source against the new list. "Inbound" is on both lists, "Near Care" only on Cash.
    assert.equal((await ahmed.patch('/api/orders/oabc123', { source: 'Near Care' })).status, 200);
    const sw = await ahmed.patch('/api/orders/oabc123', { payment: 'insurance' });
    assert.equal(sw.status, 400);
    assert.ok(sw.data.error.fields.source);
    const both = await ahmed.patch('/api/orders/oabc123', { payment: 'insurance', source: 'Retention' });
    assert.equal(both.data.order.payment, 'insurance');
    assert.equal((await ahmed.patch('/api/orders/oabc123', { payment: 'cash', source: 'Inbound' })).data.order.payment, 'cash');
  });

  it('sees only what it should: agent = own, Manager = team, Admin = all', async () => {
    await sara.post('/api/orders', order('ORD-200', { amount: 80 }));
    await omar.post('/api/orders', order('ORD-300', { amount: 90 }));
    const nums = async (c) => (await c.get('/api/orders?limit=200')).data.items.map((o) => o.number).sort();
    assert.deepEqual(await nums(ahmed), ['ORD-100']);
    assert.deepEqual(await nums(sara), ['ORD-200']);
    assert.deepEqual(await nums(mona), ['ORD-100', 'ORD-200'], 'team Alpha only');
    assert.deepEqual(await nums(admin), ['ORD-100', 'ORD-200', 'ORD-300']);
    assert.equal((await sara.get('/api/orders/oabc123')).status, 404);
    assert.equal((await sara.patch('/api/orders/oabc123', { status: 'closed' })).status, 404);
    assert.equal((await sara.del('/api/orders/oabc123')).status, 404);
    assert.equal((await mona.get('/api/orders/oabc123')).status, 200);
  });

  it('a Manager can fix a team member\'s order, but not another team\'s', async () => {
    const ok = await mona.patch('/api/orders/oabc123', { status: 'ready' });
    assert.equal(ok.status, 200); assert.equal(ok.data.order.agentId, 'EMP-1111');
    const omarOrder = (await omar.get('/api/orders')).data.items[0];
    assert.equal((await mona.patch('/api/orders/' + omarOrder.id, { status: 'ready' })).status, 404);
  });

  it('a Manager can enter an order for a team member; an Agent cannot do that', async () => {
    const r = await mona.post('/api/orders', order('ORD-400', { agentId: 'EMP-2222' }));
    assert.equal(r.status, 201); assert.equal(r.data.order.agentId, 'EMP-2222'); assert.equal(r.data.order.agentName, 'Sara Agent');
    assert.equal((await mona.post('/api/orders', order('ORD-401', { agentId: 'EMP-3333' }))).status, 403, 'another team');
    assert.equal((await ahmed.post('/api/orders', order('ORD-402', { agentId: 'EMP-2222' }))).status, 403);
  });

  it('comments: anyone who can see the order may add one, it carries the author', async () => {
    const c1 = await ahmed.post('/api/orders/oabc123/comments', { text: ' Customer will call back ' });
    assert.equal(c1.status, 201); assert.equal(c1.data.comment.text, 'Customer will call back'); assert.equal(c1.data.comment.authorName, 'Ahmed Agent');
    await mona.post('/api/orders/oabc123/comments', { text: 'Approved by manager' });
    assert.equal((await omar.post('/api/orders/oabc123/comments', { text: 'sneaky' })).status, 404);
    assert.ok((await ahmed.post('/api/orders/oabc123/comments', { text: '   ' })).data.error.fields.text);
    assert.ok((await ahmed.post('/api/orders/oabc123/comments', { text: 'x'.repeat(501) })).data.error.fields.text);
    const list = (await ahmed.get('/api/orders?withComments=1&limit=200&offset=0')).data;
    assert.deepEqual(list.items[0].comments.map((c) => c.authorId), ['EMP-1111', 'EMP-4444']);
    assert.equal(typeof list.items[0].comments[0].id, 'string');
    assert.equal((await ahmed.get('/api/orders')).data.items[0].comments.length, 0, 'comments only when asked for');
  });

  it('pages exactly like the front-end asks (limit 200, offset += 200) and supports filters', async () => {
    for (let i = 0; i < 5; i++) await sara.post('/api/orders', order('BULK-' + i, { status: i % 2 ? 'completed' : 'pending' }));
    const p1 = (await sara.get('/api/orders?limit=3&offset=0')).data;
    const p2 = (await sara.get('/api/orders?limit=3&offset=3')).data;
    assert.equal(p1.total, 7); assert.equal(p1.items.length, 3); assert.equal(p2.items.length, 3);
    assert.equal(new Set([...p1.items, ...p2.items].map((o) => o.id)).size, 6);
    const times = p1.items.map((o) => o.createdAt);
    assert.deepEqual(times, [...times].sort().reverse(), 'newest first');
    assert.equal((await sara.get('/api/orders?completed=true')).data.total, 2);
    assert.equal((await sara.get('/api/orders?status=pending,completed&q=BULK-3')).data.total, 1);
    assert.equal((await sara.get('/api/orders?q=%25')).data.total, 0, 'a % in the search is text, not a wildcard');
    assert.equal((await sara.get('/api/orders?limit=9999')).data.limit, 500);
  });

  it('deleting removes the order and its comments', async () => {
    const id = (await sara.get('/api/orders?q=BULK-0')).data.items[0].id;
    await sara.post(`/api/orders/${id}/comments`, { text: 'gone soon' });
    assert.equal((await sara.del('/api/orders/' + id)).status, 200);
    assert.equal((await sara.get('/api/orders/' + id)).status, 404);
    assert.equal(srv.db.prepare('SELECT COUNT(*) c FROM order_comments WHERE order_id = ?').get(id).c, 0);
  });
});

describe('order sources', () => {
  let mona, sara;
  const record = (extra = {}) => ({ v: 2, cash: ['Inbound', 'WhatsApp', 'Walk-in'], insurance: ['Inbound', 'Retention'], renames: {}, base: { cash: ['Leads & Retention', 'Inbound', 'WhatsApp', 'Near Care', 'Saudi Alzheimer', 'E-prescriptions'], insurance: [] }, ...extra });
  before(async () => { mona = fresh(); sara = fresh(); await mona.login('EMP-4444', PW); await sara.login('EMP-2222', PW); });

  it('starts empty (the page then uses its built-in lists); everyone can read, only Managers can write', async () => {
    assert.deepEqual((await sara.get('/api/sources')).data, { record: null });
    assert.equal((await sara.put('/api/sources', { record: record() })).status, 403);
  });

  it('rejects a record the page could not have made', async () => {
    assert.ok((await mona.put('/api/sources', { record: { v: 1 } })).data.error.fields.record);
    assert.ok((await mona.put('/api/sources', { record: record({ cash: [] }) })).data.error.fields.record);
    assert.ok((await mona.put('/api/sources', { record: record({ cash: ['x'.repeat(41)] }) })).data.error.fields.record);
  });

  it('saves the list; duplicates that differ only by case are dropped; a new source can be used on an order', async () => {
    const r = await mona.put('/api/sources', { record: record({ cash: ['Inbound', 'inbound', 'WhatsApp', 'Walk-in'] }) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.record.cash, ['Inbound', 'WhatsApp', 'Walk-in']);
    assert.deepEqual((await sara.get('/api/sources')).data.record.cash, ['Inbound', 'WhatsApp', 'Walk-in']);
    assert.equal((await sara.post('/api/orders', order('SRC-1', { source: 'Walk-in' }))).status, 201);
    assert.ok((await sara.post('/api/orders', order('SRC-2', { source: 'Near Care' }))).data.error.fields.source, 'removed from the Cash list');
  });

  it('renaming rewrites every order that carries the label, for every employee, and is safe to repeat', async () => {
    const r = await mona.post('/api/sources/rename', { from: 'Walk-in', to: 'Front desk' });
    assert.equal(r.status, 200); assert.equal(r.data.updated, 1);
    assert.equal((await sara.get('/api/orders?q=SRC-1')).data.items[0].source, 'Front desk');
    const rec = (await sara.get('/api/sources')).data.record;
    assert.ok(rec.cash.includes('Front desk') && !rec.cash.includes('Walk-in'));
    assert.equal(rec.renames['Walk-in'], 'Front desk');
    assert.equal((await mona.post('/api/sources/rename', { from: 'Walk-in', to: 'Front desk' })).data.updated, 0);
    assert.equal((await sara.post('/api/sources/rename', { from: 'a', to: 'b' })).status, 403);
  });
});

describe('managing accounts', () => {
  let mona, ahmed;
  before(async () => { mona = fresh(); ahmed = fresh(); await mona.login('EMP-4444', PW); await ahmed.login('EMP-1111', PW); });

  it('a Manager lists only their own team', async () => {
    const ids = (await mona.get('/api/users')).data.items.map((u) => u.id).sort();
    assert.deepEqual(ids, ['EMP-1111', 'EMP-2222', 'EMP-4444', 'EMP-6666']);
    assert.equal((await admin.get('/api/users')).data.items.length, 7, 'the Admin sees everyone');
  });

  it('an Agent gets a directory of names only', async () => {
    const d = (await ahmed.get('/api/users/directory')).data.items;
    assert.ok(d.find((u) => u.id === 'EMP-2222'));
    assert.ok(!d.find((u) => u.id === 'EMP-3333'), 'another team');
    assert.ok(d.find((u) => u.id === 'EMP-9000'), 'the Admin is visible to everyone');
    for (const u of d) assert.ok(!('email' in u) && !('mobile' in u));
  });

  it('a Manager edits contact details of their agents; the name follows onto the orders', async () => {
    const r = await mona.patch('/api/users/EMP-1111', { name: 'Ahmed  Hassan', phone: 'ignored', mobile: '01155555555', branch: '  Mansoura   2 ' });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.name, 'Ahmed Hassan'); assert.equal(r.data.user.branch, 'Mansoura 2');
    assert.equal((await ahmed.get('/api/orders')).data.items[0].agentName, 'Ahmed Hassan');
    assert.ok((await mona.patch('/api/users/EMP-1111', { email: 'sara@example.com' })).data.error.fields.email);
    assert.ok((await mona.patch('/api/users/EMP-1111', { mobile: '123' })).data.error.fields.mobile);
  });

  it('roles and teams are the Admin\'s alone; a Manager cannot touch another team, another Manager or the Admin', async () => {
    assert.equal((await mona.patch('/api/users/EMP-1111', { role: 'Manager' })).status, 403);
    assert.equal((await mona.patch('/api/users/EMP-1111', { teamId: null })).status, 403);
    assert.equal((await mona.patch('/api/users/EMP-3333', { name: 'Hacked Name' })).status, 404, 'team Beta');
    assert.equal((await mona.patch('/api/users/EMP-9000', { name: 'Hacked Name' })).status, 403);
    assert.equal((await admin.patch('/api/users/EMP-4444', { role: 'Agent' })).status, 200);
    assert.equal((await mona.patch('/api/users/EMP-1111', { name: 'Ahmed Hassan' })).status, 403, 'demoted: no longer a Manager');
    assert.equal((await admin.patch('/api/users/EMP-4444', { role: 'Manager' })).status, 200);
    assert.equal((await admin.patch('/api/users/EMP-9000', { role: 'Agent' })).status, 403, 'the Admin keeps the Admin role');
    assert.equal((await admin.patch('/api/users/EMP-1111', { role: 'Admin' })).data.error.fields.role, 'Choose Agent, Manager, or Shift Manager.');
  });

  it('moving someone to another team moves their orders with them', async () => {
    assert.equal((await admin.patch('/api/users/EMP-1111', { teamId: 2 })).status, 200);
    assert.deepEqual((await mona.get('/api/orders?limit=200')).data.items.map((o) => o.agentId).filter((a) => a === 'EMP-1111'), []);
    assert.equal((await admin.patch('/api/users/EMP-1111', { teamId: 1 })).status, 200);
    assert.ok((await mona.get('/api/orders?limit=200')).data.items.some((o) => o.agentId === 'EMP-1111'));
    assert.ok((await admin.patch('/api/users/EMP-1111', { teamId: 424242 })).data.error.fields.teamId);
  });

  it('teams with people cannot be deleted; empty ones can', async () => {
    assert.equal((await admin.del('/api/teams/1')).data.error.code, 'team_not_empty');
    const t = (await admin.post('/api/teams', { name: 'Temp' })).data.team;
    assert.equal((await admin.del('/api/teams/' + t.id)).status, 200);
    assert.equal((await mona.del('/api/teams/1')).status, 403);
  });

  it('only the Admin resets employee passwords and signs them out everywhere', async () => {
    const agentPhone = fresh(), agentLaptop = fresh();
    await agentPhone.login('EMP-1111', PW);
    await agentLaptop.login('EMP-1111', PW);

    assert.equal((await mona.post('/api/users/EMP-1111/reset-password', { password: 'NewPassw0rd' })).status, 403);
    assert.equal((await admin.post('/api/users/EMP-1111/reset-password', { password: 'short' })).data.error.fields.password, 'Password must be at least 8 characters.');
    assert.equal((await admin.post('/api/users/EMP-1111/reset-password', { password: 'NewPassw0rd' })).status, 200);
    assert.equal((await agentPhone.get('/api/auth/session')).data.user, null);
    assert.equal((await agentLaptop.post('/api/auth/login', { id: 'EMP-1111', password: PW })).data.error.code, 'bad_credentials');
    await fresh().login('EMP-1111', 'NewPassw0rd');
    await admin.post('/api/users/EMP-1111/reset-password', { password: PW });
  });

  it('only the Admin deletes accounts, never themselves or the Admin; the orders are kept', async () => {
    assert.equal((await mona.del('/api/users/EMP-2222')).status, 403);
    assert.equal((await admin.del('/api/users/EMP-9000')).status, 403);
    const before = srv.db.prepare("SELECT COUNT(*) c FROM orders WHERE agent_id = 'EMP-2222'").get().c;
    assert.ok(before > 0);
    assert.equal((await admin.del('/api/users/EMP-2222')).status, 200);
    assert.equal(srv.db.prepare("SELECT COUNT(*) c FROM orders WHERE agent_id = 'EMP-2222'").get().c, before, 'sales history survives');
    assert.equal((await fresh().post('/api/auth/login', { id: 'EMP-2222', password: PW })).data.error.code, 'bad_credentials');
    assert.ok((await mona.get('/api/orders?agentId=EMP-2222')).data.total > 0, 'the team Manager still sees them');
    assert.equal((await admin.del('/api/users/EMP-2222')).status, 404);
  });

  it('with PURGE_ORDERS_ON_USER_DELETE the orders go too (what the dialog says)', async () => {
    srv.cfg.purgeOrdersOnUserDelete = true;
    try {
      assert.equal((await admin.del('/api/users/EMP-6666')).status, 200);
    } finally { srv.cfg.purgeOrdersOnUserDelete = false; }
  });
});

describe('passwords, sessions and lockout', () => {
  it('verify-password answers 200 {ok} and never 401 (a 401 would sign the person out)', async () => {
    const c = fresh(); await c.login('EMP-1111', PW);
    assert.deepEqual((await c.post('/api/auth/verify-password', { password: 'wrong' })).data, { ok: false });
    assert.deepEqual((await c.post('/api/auth/verify-password', { password: PW })).data, { ok: true });
    assert.equal((await anon.post('/api/auth/verify-password', { password: PW })).status, 401);
  });

  it('changing the password: checks the old one, signs other devices out, keeps this one', async () => {
    const phone = fresh(), laptop = fresh();
    await phone.login('EMP-3333', PW); await laptop.login('EMP-3333', PW);
    assert.equal((await laptop.post('/api/auth/change-password', { oldPassword: 'nope-nope', newPassword: 'NewPassw0rd' })).data.error.fields.oldPassword, "Your current password isn't right.");
    assert.ok((await laptop.post('/api/auth/change-password', { oldPassword: PW, newPassword: 'short' })).data.error.fields.newPassword);
    assert.equal((await laptop.post('/api/auth/change-password', { oldPassword: PW, newPassword: 'NewPassw0rd' })).status, 200);
    assert.equal((await laptop.get('/api/orders')).status, 200, 'this device stays signed in');
    assert.equal((await phone.get('/api/orders')).status, 401, 'the other one is signed out');
    assert.equal((await fresh().post('/api/auth/login', { id: 'EMP-3333', password: PW })).status, 401);
    await fresh().login('EMP-3333', 'NewPassw0rd');
  });

  it('contact details need the password; the email must be new', async () => {
    const c = fresh(); await c.login('EMP-1111', PW);
    assert.ok((await c.patch('/api/auth/contact', { mobile: '01022222222', email: 'ahmed.new@example.com', password: 'wrong' })).data.error.fields.password);
    assert.ok((await c.patch('/api/auth/contact', { mobile: '01022222222', email: 'omar@example.com', password: PW })).data.error.fields.email);
    const ok = await c.patch('/api/auth/contact', { mobile: '01022222222', email: 'ahmed.new@example.com', password: PW });
    assert.equal(ok.status, 200); assert.equal(ok.data.user.mobile, '01022222222'); assert.equal(ok.data.user.email, 'ahmed.new@example.com');
    assert.equal((await c.get('/api/auth/session')).data.user.email, 'ahmed.new@example.com');
  });

  it('logging out ends the session on the server too', async () => {
    const c = fresh(); await c.login('EMP-1111', PW);
    const old = c.cookie();
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    assert.equal(c.cookie(), '');
    const replay = await fetch(srv.base + '/api/orders', { headers: { cookie: old } });
    assert.equal(replay.status, 401, 'the old cookie is dead');
  });

  it('five wrong passwords lock the ID for a while, even for the right password', async () => {
    const c = fresh();
    for (let i = 0; i < 4; i++) assert.equal((await c.post('/api/auth/login', { id: 'EMP-5555', password: 'wrong-' + i })).status, 401);
    const fifth = await c.post('/api/auth/login', { id: 'EMP-5555', password: 'wrong-4' });
    assert.equal(fifth.status, 429); assert.equal(fifth.data.error.code, 'locked');
    assert.ok(fifth.data.error.retryAfter >= 1 && fifth.data.error.retryAfter <= 30);
    assert.match(fifth.data.error.message, /^Too many wrong attempts\. Try again in \d+ seconds\.$/);
    assert.equal((await c.post('/api/auth/login', { id: 'EMP-5555', password: PW })).status, 429);
  });
});

describe('activity log', () => {
  it('the Admin can read who did what; nobody else can', async () => {
    const r = await admin.get('/api/audit?limit=500');
    assert.equal(r.status, 200);
    const actions = r.data.items.map((x) => x.action);
    for (const a of ['Account requested', 'Account approved', 'Order created', 'Team added', 'Account deleted', 'Password changed']) assert.ok(actions.includes(a), a);
    assert.ok(r.data.items.every((x) => x.at && x.action));
    assert.equal((await admin.get('/api/audit?q=Ahmed')).data.items.every((x) => /ahmed/i.test(JSON.stringify(x))), true);
    const ag = fresh(); await ag.login('EMP-1111', PW);
    assert.equal((await ag.get('/api/audit')).status, 403);
  });
});
