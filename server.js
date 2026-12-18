'use strict';
const { createApp } = require('./src/app');

(async () => {
  const { app, db, cfg, close } = await createApp();
  const server = app.listen(cfg.port, cfg.host, () => {
    console.log(`Starbase is running on http://localhost:${cfg.port}  (${cfg.nodeEnv}${cfg.demoMode ? ', DEMO MODE' : ''})`);
    console.log(`Database: ${db.kind === 'postgres' ? 'PostgreSQL' : cfg.databasePath}`);
    if (cfg.isProd && cfg.cookieSecure === 'auto' && !cfg.trustProxy) {
      console.log('Note: sessions are only marked Secure when this server itself receives HTTPS. Behind an HTTPS proxy, set TRUST_PROXY=1 (see README).');
    }
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('Shutting down...');
    server.close(() => { void close().then(() => process.exit(0)).catch((error) => { console.error('Could not close the database:', error.message); process.exit(1); }); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
})().catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
