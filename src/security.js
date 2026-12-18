'use strict';
const crypto = require('crypto');
const Q = require('./query');

/* ---------- passwords: scrypt with a random salt per password ---------- */
const N = 32768, R = 8, P = 1, KEYLEN = 64;
const MAXMEM = 128 * N * R * 2;
const MAX_PASSWORD = 200;

function scrypt(password, salt, n, r, p, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N: n, r, p, maxmem: 128 * n * r * 2 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, N, R, P, KEYLEN);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(stored, password) {
  if (typeof stored !== 'string' || typeof password !== 'string' || password.length > MAX_PASSWORD) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, 'base64');
  try {
    const key = await scrypt(password, Buffer.from(saltB64, 'base64'), +n, +r, +p, expected.length);
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  } catch { return false; }
}

// Checked against when an ID does not exist, so "no such ID" and "wrong password" take the same time.
let dummy;
const dummyHash = () => (dummy ||= hashPassword(crypto.randomBytes(12).toString('hex')));

/* ---------- session tokens ---------- */
const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

/* ---------- wrong-password lockout (kept in the database so a restart does not reset it) ----------
   5 wrong passwords -> 30 s lock; every further lock doubles, up to 15 min. A quiet hour starts it over. */
const MAX_TRIES = 5, BASE_LOCK_MS = 30_000, MAX_LOCK_MS = 15 * 60_000, FORGET_MS = 60 * 60_000;

async function lockLeftMs(db, key) {
  const r = await Q.get(db, 'SELECT locked_until FROM login_attempts WHERE key = ?', key);
  return r ? Math.max(0, r.locked_until - Date.now()) : 0;
}

/** Records a failure; returns how many ms the key is now locked for (0 = not locked). */
async function recordFail(db, key) {
  const now = Date.now();
  if (db.kind === 'postgres') {
    return db.transaction(async (tx) => {
      await tx.run('INSERT INTO login_attempts (key, fails, lock_count, locked_until, updated_at) VALUES (?,0,0,0,?) ON CONFLICT(key) DO NOTHING', key, now);
      let r = await tx.get('SELECT * FROM login_attempts WHERE key = ? FOR UPDATE', key);
      if (now - r.updated_at > FORGET_MS && r.locked_until < now) r = null;
      let fails = (r ? r.fails : 0) + 1;
      let lockCount = r ? r.lock_count : 0;
      let lockedUntil = r ? r.locked_until : 0;
      if (fails >= MAX_TRIES) {
        lockCount += 1;
        lockedUntil = now + Math.min(BASE_LOCK_MS * 2 ** (lockCount - 1), MAX_LOCK_MS);
        fails = 0;
      }
      await tx.run('UPDATE login_attempts SET fails = ?, lock_count = ?, locked_until = ?, updated_at = ? WHERE key = ?',
        fails, lockCount, lockedUntil, now, key);
      return Math.max(0, lockedUntil - now);
    });
  }
  return db.transaction(() => {
    let r = db.prepare('SELECT * FROM login_attempts WHERE key = ?').get(key);
    if (r && now - r.updated_at > FORGET_MS && r.locked_until < now) r = null;
    let fails = (r ? r.fails : 0) + 1;
    let lockCount = r ? r.lock_count : 0;
    let lockedUntil = r ? r.locked_until : 0;
    if (fails >= MAX_TRIES) {
      lockCount += 1;
      lockedUntil = now + Math.min(BASE_LOCK_MS * 2 ** (lockCount - 1), MAX_LOCK_MS);
      fails = 0;
    }
    db.prepare(`INSERT INTO login_attempts (key, fails, lock_count, locked_until, updated_at) VALUES (?,?,?,?,?)
                ON CONFLICT(key) DO UPDATE SET fails=excluded.fails, lock_count=excluded.lock_count,
                locked_until=excluded.locked_until, updated_at=excluded.updated_at`).run(key, fails, lockCount, lockedUntil, now);
    return Math.max(0, lockedUntil - now);
  })();
}

const clearFails = (db, key) => Q.run(db, 'DELETE FROM login_attempts WHERE key = ?', key);

const lockMessage = (ms) => `Too many wrong attempts. Try again in ${Math.ceil(ms / 1000)} seconds.`;

module.exports = {
  MAX_PASSWORD, hashPassword, verifyPassword, dummyHash,
  newToken, hashToken, lockLeftMs, recordFail, clearFails, lockMessage,
};
