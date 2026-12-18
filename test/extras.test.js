'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, browser } = require('./helpers');
const { createApp } = require('../src/app');

describe('demo mode', () => {
  it('creates the five demo accounts and lets them in with demo123', async () => {
    const srv = await startServer({ demoMode: true, admin: {} });
    try {
      const c = browser(srv.base);
      assert.equal((await c.get('/api/health')).data.demo, true);
      const roles = {};
      for (const id of ['EMP-2481', 'EMP-2502', 'EMP-2517', 'EMP-1001', 'EMP-9000']) roles[id] = (await browser(srv.base).login(id, 'demo123')).role;
      assert.deepEqual(roles, { 'EMP-2481': 'Agent', 'EMP-2502': 'Agent', 'EMP-2517': 'Agent', 'EMP-1001': 'Manager', 'EMP-9000': 'Admin' });
    } finally { await srv.stop(); }
  });

  it('refuses to start in production with demo accounts', async () => {
    await assert.rejects(createApp({ databasePath: ':memory:', quiet: true, isProd: true, demoMode: true }), /DEMO_MODE/);
  });
});

describe('without an Admin configured', () => {
  it('starts, but nobody can sign in', async () => {
    const srv = await startServer({ admin: {} });
    try {
      assert.equal((await browser(srv.base).post('/api/auth/login', { id: 'EMP-9000', password: 'AdminPass1' })).status, 401);
    } finally { await srv.stop(); }
  });
});

describe('rate limiting', () => {
  it('slows down sign-up spam from one address', async () => {
    const srv = await startServer({ signupRateMax: 3 });
    try {
      const c = browser(srv.base);
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await c.post('/api/auth/signup', {})).status);
      assert.deepEqual(codes, [400, 400, 400, 429, 429]);
      const r = await c.post('/api/auth/signup', {});
      assert.equal(r.data.error.code, 'rate_limited'); assert.ok(r.headers.get('retry-after'));
    } finally { await srv.stop(); }
  });
});

describe('session cookie "Secure" flag', () => {
  const login = (srv, headers = {}) => fetch(srv.base + '/api/auth/login', {
    method: 'POST',
    headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ id: 'EMP-9000', password: 'AdminPass1' }),
  });

  it('default (auto): plain HTTP gets a cookie the browser will keep, and a forged X-Forwarded-Proto changes nothing', async () => {
    const srv = await startServer();
    try {
      for (const h of [{}, { 'X-Forwarded-Proto': 'https' }]) {
        const r = await login(srv, h);
        assert.equal(r.status, 200);
        assert.doesNotMatch(r.headers.get('set-cookie'), /;\s*Secure/i);
        assert.equal(r.headers.get('strict-transport-security'), null);
      }
    } finally { await srv.stop(); }
  });

  it('behind a trusted HTTPS proxy the cookie is Secure and HSTS is sent; the same server over HTTP is not', async () => {
    const srv = await startServer({ trustProxy: 1 });
    try {
      const https = await login(srv, { 'X-Forwarded-Proto': 'https' });
      assert.match(https.headers.get('set-cookie'), /;\s*Secure/i);
      assert.match(https.headers.get('strict-transport-security'), /max-age=/);
      const http = await login(srv);
      assert.doesNotMatch(http.headers.get('set-cookie'), /;\s*Secure/i);
    } finally { await srv.stop(); }
  });

  it('COOKIE_SECURE=true forces it', async () => {
    const srv = await startServer({ cookieSecure: true });
    try { assert.match((await login(srv)).headers.get('set-cookie'), /;\s*Secure/i); } finally { await srv.stop(); }
  });
});

describe('backup command', () => {
  it('writes a consistent copy of a live database and keeps only the newest N', async () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const Database = require('better-sqlite3');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-backup-'));
    const dbFile = path.join(dir, 'live.db');
    const srv = await startServer({ databasePath: dbFile });   // server still open, like production
    try {
      const run = (extra = {}) => spawnSync(process.execPath, ['scripts/backup.js', path.join(dir, 'out')], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_PATH: dbFile, ...extra }, encoding: 'utf8' });
      const first = run({ BACKUP_KEEP: '2' });
      assert.equal(first.status, 0, first.stderr);
      for (let i = 0; i < 2; i++) { await new Promise((r) => setTimeout(r, 1100)); assert.equal(run({ BACKUP_KEEP: '2' }).status, 0); }
      const copies = fs.readdirSync(path.join(dir, 'out')).filter((f) => f.endsWith('.db'));
      assert.equal(copies.length, 2, 'older copies are removed');
      const copy = new Database(path.join(dir, 'out', copies.sort().pop()), { readonly: true });
      assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
      assert.equal(copy.prepare("SELECT COUNT(*) c FROM users WHERE id = 'EMP-9000'").get().c, 1, 'the copy contains the data');
      copy.close();
    } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
