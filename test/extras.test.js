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
