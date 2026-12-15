'use strict';
// Usage:
//   npm run create-admin                 # asks for the details (the password is not echoed)
//   npm run reset-password -- --id EMP-1234
// Every value can also be passed as a flag: --id --name --email --mobile --password
const readline = require('readline');
const { buildConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { createUser } = require('../src/bootstrap');
const S = require('../src/security');
const V = require('../src/validate');
const { nowISO } = require('../src/util');

function flags() {
  const out = {};
  const a = process.argv.slice(3);
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) out[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  return out;
}

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };   // swallow the typed characters
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim()); });
  });
}

async function main() {
  const cmd = process.argv[2];
  const f = flags();
  const cfg = buildConfig();
  const db = openDb(cfg.databasePath);

  if (cmd === 'create-admin') {
    if (db.prepare("SELECT id FROM users WHERE role = 'Admin'").get()) throw new Error('An Admin account already exists. There is only one Admin; use "reset-password" if it was forgotten.');
    const id = await createUser(db, cfg, {
      id: f.id || await ask('Employee ID (EMP-0000): '),
      name: f.name || await ask('Full name: '),
      email: f.email || await ask('Email: '),
      mobile: f.mobile || await ask('Mobile (01xxxxxxxxx): '),
      password: f.password || await ask('Password (8+ characters): ', true),
      role: 'Admin',
    });
    console.log(`Admin ${id} created. Sign in at the site with that ID.`);
  } else if (cmd === 'reset-password') {
    const id = V.upper(f.id === true ? '' : f.id) || V.upper(await ask('Employee ID to reset: '));
    const user = db.prepare('SELECT id, name FROM users WHERE id = ?').get(id);
    if (!user) throw new Error(`No account ${id}.`);
    const pw = (typeof f.password === 'string' && f.password) || await ask(`New password for ${user.name} (8+ characters): `, true);
    if (pw.length < 8) throw new Error(V.MSG.ePassShort);
    if (pw.length > S.MAX_PASSWORD) throw new Error(V.MSG.ePassLong);
    const hash = await S.hashPassword(pw);
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hash, nowISO(), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);          // signed out everywhere
      db.prepare('DELETE FROM login_attempts WHERE key IN (?, ?)').run(`login:${id}`, `pw:${id}`);   // and unlocked
    })();
    db.prepare('INSERT INTO audit_log (at, actor_id, actor_name, action, detail) VALUES (?,?,?,?,?)')
      .run(nowISO(), null, 'command line', 'Password reset', `${user.name} (${id})`);
    console.log(`Password for ${user.name} (${id}) was reset. They were signed out everywhere.`);
  } else {
    console.log('Commands: create-admin | reset-password');
    process.exitCode = 1;
  }
  db.close();
}

main().catch((e) => { console.error('Error:', e.message); process.exit(1); });
