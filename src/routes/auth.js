'use strict';
const express = require('express');
const { E, ApiError } = require('../errors');
const V = require('../validate');
const S = require('../security');
const { requireAuth, rateLimit, readCookie } = require('../middleware');
const { audit } = require('../audit');
const { nowISO, publicUser, isSecureRequest } = require('../util');
const Q = require('../query');

module.exports = function authRoutes({ db, cfg }) {
  const r = express.Router();

  const userById = (id) => Q.get(db, 'SELECT *, ? AS primary_admin_id FROM users WHERE id = ?', cfg.primaryAdminId, id);
  const latestRequest = (id) => Q.get(db, 'SELECT * FROM account_requests WHERE emp_id = ? ORDER BY id DESC LIMIT 1', id);
  const pendingByEmp = (id) => Q.get(db, "SELECT 1 FROM account_requests WHERE emp_id = ? AND status = 'pending'", id);
  const teamById = (id) => Q.get(db, 'SELECT id FROM teams WHERE id = ?', id);

  const loginLimiter = rateLimit({ windowMs: 10 * 60_000, max: cfg.loginRateMax });
  const signupLimiter = rateLimit({ windowMs: 60 * 60_000, max: cfg.signupRateMax });

  const emailTaken = async (email, exceptUserId) =>
    !!(await Q.get(db, 'SELECT 1 FROM users WHERE lower(email) = lower(?) AND id <> ?', email, exceptUserId || '')) ||
    !!(await Q.get(db, "SELECT 1 FROM account_requests WHERE lower(email) = lower(?) AND status = 'pending'", email));

  async function startSession(req, res, userId, remember) {
    const old = readCookie(req, cfg.cookieName);
    if (old) await Q.run(db, 'DELETE FROM sessions WHERE id = ?', S.hashToken(old));
    const token = S.newToken();
    const now = Date.now();
    const ttl = remember ? cfg.rememberDays * 86_400_000 : cfg.sessionHours * 3_600_000;
    const rememberValue = db.kind === 'postgres' ? remember : (remember ? 1 : 0);
    await Q.run(db, 'INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, remember, ip, user_agent) VALUES (?,?,?,?,?,?,?,?)',
      S.hashToken(token), userId, now, now + ttl, now, rememberValue, req.ip || null, (req.get('user-agent') || '').slice(0, 200));
    res.cookie(cfg.cookieName, token, {
      httpOnly: true, sameSite: 'lax', secure: isSecureRequest(cfg, req), path: '/',
      ...(remember ? { maxAge: ttl } : {}),   // without "remember" it is a browser-session cookie
    });
  }

  // Checks the signed-in person's password. Wrong guesses count toward the same lock as sign-in.
  async function confirmPassword(userId, password) {
    const key = `pw:${userId}`;
    const left = await S.lockLeftMs(db, key);
    if (left > 0) throw E.tooMany('locked', S.lockMessage(left), Math.ceil(left / 1000));
    const row = await userById(userId);
    if (!row || !(await S.verifyPassword(row.password_hash, password))) {
      const locked = await S.recordFail(db, key);
      if (locked > 0) throw E.tooMany('locked', S.lockMessage(locked), Math.ceil(locked / 1000));
      return false;
    }
    await S.clearFails(db, key);
    return true;
  }

  /* Who am I? Always 200: { user: null } for a visitor. */
  r.get('/session', (req, res) => {
    res.json({ user: req.user ? publicUser(req.user) : null });
  });

  /* Sign up = send a request. A Manager of the chosen team (or the Admin) approves it. */
  r.post('/signup', signupLimiter, async (req, res) => {
    const b = req.body ?? {};
    const id = V.upper(b.id);
    const name = V.clean(b.name);
    const mobile = V.str(b.mobile).replace(/\s/g, '');
    const email = V.str(b.email).trim();
    const password = V.str(b.password);
    const fields = {};

    if (name.length < 3 || name.length > 80) fields.name = V.MSG.eName;
    if (!V.RE_ID.test(id)) fields.id = V.MSG.eId;
    else if (await userById(id) || await pendingByEmp(id)) fields.id = V.MSG.eIdTaken;
    if (!V.RE_MOBILE.test(mobile)) fields.mobile = V.MSG.ePhone;
    if (!V.RE_MAIL.test(email) || email.length > 120) fields.email = V.MSG.eMail;
    else if (await emailTaken(email)) fields.email = V.MSG.eMailTaken;

    let teamId = null;
    if ((await Q.get(db, 'SELECT COUNT(*) AS c FROM teams')).c > 0) {
      const t = Number(b.teamId);
      if (!Number.isInteger(t) || !(await teamById(t))) fields.teamId = 'Choose your team.';
      else teamId = t;
    }
    if (password.length < 8) fields.password = V.MSG.ePassShort;
    else if (password.length > S.MAX_PASSWORD) fields.password = V.MSG.ePassLong;
    if (b.terms !== true) fields.terms = V.MSG.eTerms;
    if (Object.keys(fields).length) throw E.validation(fields);

    const hash = await S.hashPassword(password);
    try {
      if (db.kind === 'postgres') {
        await db.transaction(async (tx) => {
          await tx.run("DELETE FROM account_requests WHERE emp_id = ? AND status = 'rejected'", id);
          await tx.run('INSERT INTO account_requests (emp_id, name, mobile, email, password_hash, team_id, status, created_at) VALUES (?,?,?,?,?,?,?,?)',
            id, name, mobile, email, hash, teamId, 'pending', nowISO());
        });
      } else db.transaction(() => {
        db.prepare("DELETE FROM account_requests WHERE emp_id = ? AND status = 'rejected'").run(id);
        db.prepare('INSERT INTO account_requests (emp_id, name, mobile, email, password_hash, team_id, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, name, mobile, email, hash, teamId, 'pending', nowISO());
      })();
    } catch (e) {
      if (Q.isConstraintError(e)) throw E.validation({ id: V.MSG.eIdTaken });
      throw e;
    }
    await audit(db, { ip: req.ip, user: null }, 'Account requested', `${name} (${id})`);
    res.status(201).json({ ok: true });
  });

  r.post('/login', loginLimiter, async (req, res) => {
    const b = req.body ?? {};
    const id = V.normalizeLoginId(b.id);
    const password = V.str(b.password);
    const remember = b.remember === true;
    const fields = {};
    if (!V.RE_ID.test(id)) fields.id = V.MSG.eLoginId;
    if (!password) fields.password = V.MSG.ePass;
    if (Object.keys(fields).length) throw E.validation(fields);

    const key = `login:${id}`;
    const left = await S.lockLeftMs(db, key);
    if (left > 0) throw E.tooMany('locked', S.lockMessage(left), Math.ceil(left / 1000));

    const user = await userById(id);
    const request = user ? null : await latestRequest(id);
    const stored = (user || request || {}).password_hash || (await S.dummyHash());
    const ok = await S.verifyPassword(stored, password);

    if (!ok || (!user && !request)) {
      const locked = await S.recordFail(db, key);
      await audit(db, { ip: req.ip, user: null }, 'Sign-in failed', id);
      if (locked > 0) throw E.tooMany('locked', S.lockMessage(locked), Math.ceil(locked / 1000));
      throw new ApiError(401, 'bad_credentials', V.MSG.eLogin);
    }
    await S.clearFails(db, key);

    // Right password, but not an account yet. Said only AFTER the password checks out, so nobody can probe which IDs exist.
    if (!user) {
      if (request.status === 'pending') throw new ApiError(403, 'pending', V.MSG.ePending);
      if (request.status === 'rejected') throw new ApiError(403, 'rejected', V.MSG.eRejected);
      throw new ApiError(401, 'bad_credentials', V.MSG.eLogin);   // approved, then deleted
    }
    if (!user.active) throw new ApiError(403, 'disabled', V.MSG.eDisabled);

    await startSession(req, res, user.id, remember);
    await audit(db, { ip: req.ip, user }, 'Signed in', remember ? 'remember me' : '');
    res.json({ user: publicUser(user) });
  });

  r.post('/logout', async (req, res) => {
    if (req.sessionId) await Q.run(db, 'DELETE FROM sessions WHERE id = ?', req.sessionId);
    res.clearCookie(cfg.cookieName, { httpOnly: true, sameSite: 'lax', secure: isSecureRequest(cfg, req), path: '/' });
    res.json({ ok: true });
  });

  /* "Type your password to confirm" prompts (for example before deleting an account). A wrong password is 200 { ok: false }, never 401. */
  r.post('/verify-password', requireAuth, async (req, res) => {
    const ok = await confirmPassword(req.user.id, V.str((req.body ?? {}).password));
    res.json({ ok });
  });

  r.post('/change-password', requireAuth, async (req, res) => {
    const b = req.body ?? {};
    const oldPassword = V.str(b.oldPassword), newPassword = V.str(b.newPassword);
    const fields = {};
    if (!oldPassword) fields.oldPassword = V.MSG.eOldPass;
    if (newPassword.length < 8) fields.newPassword = V.MSG.ePassShort;
    else if (newPassword.length > S.MAX_PASSWORD) fields.newPassword = V.MSG.ePassLong;
    if (Object.keys(fields).length) throw E.validation(fields);

    if (!(await confirmPassword(req.user.id, oldPassword))) throw E.validation({ oldPassword: V.MSG.eOldPassWrong });
    if (oldPassword === newPassword) throw E.validation({ newPassword: 'Choose a password you have not used just now.' });

    const hash = await S.hashPassword(newPassword);
    if (db.kind === 'postgres') {
      await db.transaction(async (tx) => {
        await tx.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hash, nowISO(), req.user.id);
        await tx.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', req.user.id, req.sessionId);
      });
    } else db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hash, nowISO(), req.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(req.user.id, req.sessionId);   // other devices sign out
    })();
    await audit(db, req, 'Password changed');
    res.json({ ok: true });
  });

  /* Everyone may change their OWN mobile and email; the password confirms it. */
  r.patch('/contact', requireAuth, async (req, res) => {
    const b = req.body ?? {};
    const mobile = V.str(b.mobile).replace(/\s/g, '');
    const email = V.str(b.email).trim();
    const password = V.str(b.password);
    const fields = {};
    if (!V.RE_MOBILE.test(mobile)) fields.mobile = V.MSG.ePhone;
    if (!V.RE_MAIL.test(email) || email.length > 120) fields.email = V.MSG.eMail;
    else if (await emailTaken(email, req.user.id)) fields.email = V.MSG.eMailTaken;
    if (!password) fields.password = V.MSG.eContactPass;
    if (Object.keys(fields).length) throw E.validation(fields);

    if (!(await confirmPassword(req.user.id, password))) throw E.validation({ password: V.MSG.eContactPassWrong });

    await Q.run(db, 'UPDATE users SET mobile = ?, email = ?, updated_at = ? WHERE id = ?', mobile, email, nowISO(), req.user.id);
    await audit(db, req, 'Contact details changed');
    res.json({ user: publicUser(await userById(req.user.id)) });
  });

  return r;
};
