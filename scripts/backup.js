'use strict';
// A safe copy of the database while the server is running (SQLite's online backup, not a plain file copy).
//   npm run backup                 -> <database folder>/backups/starbase-YYYYMMDD-HHMMSS.db
//   npm run backup -- /some/dir    -> into that folder
// Keeps the newest BACKUP_KEEP copies (default 14) and removes older ones.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { buildConfig } = require('../src/config');

async function main() {
  const cfg = buildConfig();
  if (cfg.databaseUrl) throw new Error('This backup command only supports SQLite. Use Supabase database backups for PostgreSQL.');
  const dir = process.argv[2] || path.join(path.dirname(cfg.databasePath), 'backups');
  const keep = Math.max(1, Number.parseInt(process.env.BACKUP_KEEP, 10) || 14);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  const dest = path.join(dir, `starbase-${stamp}.db`);

  const db = new Database(cfg.databasePath, { fileMustExist: true });
  try { await db.backup(dest); } finally { db.close(); }

  const copies = fs.readdirSync(dir).filter((f) => /^starbase-\d{8}-\d{6}\.db$/.test(f)).sort();
  for (const old of copies.slice(0, Math.max(0, copies.length - keep))) fs.unlinkSync(path.join(dir, old));
  console.log(`Backup written: ${dest} (${Math.round(fs.statSync(dest).size / 1024)} KB, keeping the newest ${keep})`);
}
main().catch((e) => { console.error('Backup failed:', e.message); process.exit(1); });
