// pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
module.exports = {
  apps: [{
    name: 'starbase',
    script: 'server.js',
    instances: 1,            // SQLite + in-memory rate limits: one process
    env: { NODE_ENV: 'production' },
    max_memory_restart: '400M',
  }],
};
