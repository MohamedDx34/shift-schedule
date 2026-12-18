'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');
const { buildConfig } = require('./config');
const { openDb } = require('./db');
const mw = require('./middleware');
const { bootstrap } = require('./bootstrap');

/**
 * Builds the whole server (database, API, front-end) without starting to listen, so tests can run it on any port.
 * `overrides` replace config values (see config.js).
 */
async function createApp(overrides = {}) {
  const cfg = buildConfig(overrides);

  if (cfg.isProd && cfg.demoMode && !cfg.allowDemoInProduction) {
    throw new Error('DEMO_MODE is on while NODE_ENV=production. Demo accounts share a known password (demo123). Turn DEMO_MODE off.');
  }

  const db = await openDb(cfg.databasePath, cfg.databaseUrl, cfg.requirePostgres);
  await bootstrap(db, cfg);

  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', cfg.trustProxy);
  app.use(mw.securityHeaders(cfg));
  app.use(compression());

  /* ---------------- API ---------------- */
  const api = express.Router();
  api.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  api.use(mw.csrfGuard(cfg));
  api.use(express.json({ limit: '100kb' }));
  api.use(mw.loadSession(db, cfg));

  // The front-end calls this first: it only switches on "API mode" when it gets { ok: true }.
  api.get('/health', async (req, res) => {
    if (db.kind === 'postgres') await db.get('SELECT 1');
    else db.prepare('SELECT 1').get();
    res.json({ ok: true, demo: cfg.demoMode, time: new Date().toISOString() });
  });
  const ctx = { db, cfg };
  api.use('/auth', require('./routes/auth')(ctx));
  api.use('/users', require('./routes/users')(ctx));
  api.use('/accounts', require('./routes/accounts')(ctx));
  api.use('/teams', require('./routes/teams')(ctx));
  api.use('/orders', require('./routes/orders')(ctx));
  api.use('/sources', require('./routes/sources')(ctx));
  api.use('/audit', require('./routes/audit')(ctx));
  api.use('/workforce', require('./routes/workforce')(ctx));
  api.use(mw.notFound);
  app.use('/api', api);

  /* ---------------- the front-end ---------------- */
  // The page only talks to the server when index.html carries <meta name="starbase-api">; the server adds that tag
  // while serving, so the file in public/ stays exactly as designed (and still works when opened from disk).
  const indexPath = path.join(cfg.publicDir, 'index.html');
  let cached = { mtime: 0, body: null };
  function indexHtml() {
    const st = fs.statSync(indexPath);
    if (!cached.body || st.mtimeMs !== cached.mtime) {
      const tag = '<meta name="starbase-api" content="1">';
      let html = fs.readFileSync(indexPath, 'utf8');
      html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${tag}`) : tag + html;
      cached = { mtime: st.mtimeMs, body: Buffer.from(html, 'utf8') };
    }
    return cached.body;
  }
  app.get(['/', '/index.html'], (req, res, next) => {
    let body;
    try { body = indexHtml(); } catch (e) {
      if (e.code === 'ENOENT') return res.status(404).type('text').send('Put the front-end file at public/index.html');
      return next(e);
    }
    res.type('html').set('Cache-Control', 'no-cache').send(body);
  });
  app.use(express.static(cfg.publicDir, { index: false, dotfiles: 'ignore', maxAge: cfg.isProd ? '1h' : 0 }));

  app.use(mw.errorHandler(cfg));

  /* ---------------- housekeeping ---------------- */
  const sweep = async () => {
    const now = Date.now();
    if (db.kind === 'postgres') {
      await db.run('DELETE FROM sessions WHERE expires_at < ?', now);
      await db.run('DELETE FROM login_attempts WHERE locked_until < ? AND updated_at < ?', now, now - 86_400_000);
    } else {
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
      db.prepare('DELETE FROM login_attempts WHERE locked_until < ? AND updated_at < ?').run(now, now - 86_400_000);
    }
  };
  void sweep().catch((e) => console.error('sweep failed:', e.message));
  const timer = setInterval(() => { void sweep().catch((e) => console.error('sweep failed:', e.message)); }, 3_600_000);
  timer.unref();

  const close = async () => { clearInterval(timer); await db.close(); };
  return { app, db, cfg, close };
}

module.exports = { createApp };
