'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const S = require('../security');
const { requireAuth, requireManager, requireAdmin } = require('../middleware');
const { audit } = require('../audit');
const { nowISO, effectiveRole, publicUser, isManager, isAdmin, isShiftManager, sameTeam } = require('../util');
const Q = require('../query');

module.exports = function usersRoutes({ db, cfg }) {
  const r = express.Router();
  const byId = (id) => Q.get(db, 'SELECT *, ? AS primary_admin_id FROM users WHERE id = ?', cfg.primaryAdminId, id);

  // Same rule as the screen: the Admin edits anyone; a Manager edits Agents of their own team, and themselves.
  const canEditAccount = (viewer, target) =>
    isAdmin(viewer) || (isManager(viewer) && sameTeam(viewer, target) && (!isManager(target) || target.id === viewer.id));

  const full = (u) => ({ ...publicUser({ ...u, primary_admin_id: cfg.primaryAdminId }), active: !!u.active });

  /* Everyone in my scope: the Admin sees all, a Manager only their own team. */
  r.get('/', requireManager, async (req, res) => {
    const rows = isAdmin(req.user)
      ? await Q.all(db, 'SELECT * FROM users ORDER BY name COLLATE NOCASE')
      : await Q.all(db, 'SELECT * FROM users WHERE team_id IS ? ORDER BY name COLLATE NOCASE', req.user.team_id ?? null);
    res.json({ items: rows.map(full), total: rows.length });
  });

  /* A name-only directory for Agents: their team plus the Admin. No contact details. */
  r.get('/directory', requireAuth, async (req, res) => {
    const rows = isShiftManager(req.user)
      ? await Q.all(db, `SELECT id, name, role, role_override, branch, joined, team_id FROM users
          WHERE active = TRUE ORDER BY name COLLATE NOCASE`)
      : await Q.all(db, `SELECT id, name, role, role_override, branch, joined, team_id FROM users
          WHERE active = TRUE AND (role = 'Admin' OR team_id IS ?) ORDER BY name COLLATE NOCASE`, req.user.team_id ?? null);
    res.json({
      items: rows.map((u) => ({
        id: u.id, name: u.name, role: effectiveRole({ ...u, primary_admin_id: cfg.primaryAdminId }),
        branch: u.branch, joined: u.joined, teamId: u.team_id == null ? null : u.team_id, active: true,
      })),
      total: rows.length,
    });
  });

  r.patch('/:id', requireManager, async (req, res) => {
    const viewer = req.user;
    const target = await byId(V.upper(req.params.id));
    // Another team's people simply "don't exist" for a Manager.
    if (!target || (!isAdmin(viewer) && !sameTeam(viewer, target) && !isAdmin(target))) throw E.notFound('That account no longer exists.');
    if (!canEditAccount(viewer, target)) {
      throw E.forbidden(isAdmin(target) ? 'Only an Admin can edit the Admin account.' : "Only an Admin can edit another Manager's account.");
    }

    const b = req.body ?? {};
    const fields = {};
    const set = {};

    if (V.hasOwn(b, 'name')) {
      const name = V.clean(b.name);
      if (name.length < 3 || name.length > 80) fields.name = V.MSG.eName; else set.name = name;
    }
    if (V.hasOwn(b, 'mobile')) {
      const mobile = V.str(b.mobile).replace(/\s/g, '');
      if (!V.RE_MOBILE.test(mobile)) fields.mobile = V.MSG.ePhone; else set.mobile = mobile;
    }
    if (V.hasOwn(b, 'email')) {
      const email = V.str(b.email).trim();
      if (!V.RE_MAIL.test(email) || email.length > 120) fields.email = V.MSG.eMail;
      else if (await Q.get(db, 'SELECT 1 FROM users WHERE lower(email) = lower(?) AND id <> ?', email, target.id)
            || await Q.get(db, "SELECT 1 FROM account_requests WHERE lower(email) = lower(?) AND status = 'pending'", email)) fields.email = V.MSG.eMailTaken;
      else set.email = email;
    }
    if (V.hasOwn(b, 'branch')) {
      const branch = V.clean(b.branch) || 'Not assigned yet';
      if (branch.length > 60) fields.branch = 'Keep the branch to 60 characters or fewer.'; else set.branch = branch;
    }
    if (V.hasOwn(b, 'role') && b.role !== effectiveRole(target)) {
      if (!isAdmin(viewer)) throw E.forbidden('Only an Admin can change roles.');
      if (target.id === viewer.id) throw E.forbidden("You can't change your own role.");
      if (isAdmin(target)) throw E.forbidden("The Admin account's role can't be changed.");
      if (!['Agent', 'Manager', 'Shift Manager'].includes(b.role)) fields.role = 'Choose Agent, Manager, or Shift Manager.';
      else {
        set.role = b.role === 'Shift Manager' ? 'Manager' : b.role;
        set.role_override = b.role === 'Shift Manager' ? 'Shift Manager' : null;
      }
    }
    if (V.hasOwn(b, 'teamId') && (b.teamId == null ? null : Number(b.teamId)) !== (target.team_id ?? null)) {
      if (!isAdmin(viewer)) throw E.forbidden('Only an Admin can move someone to another team.');
      if (isAdmin(target)) throw E.forbidden('The Admin sees every team and has none of their own.');
      if (b.teamId == null || b.teamId === '') set.team_id = null;
      else {
        const t = Number(b.teamId);
        if (!Number.isInteger(t) || !(await Q.get(db, 'SELECT 1 FROM teams WHERE id = ?', t))) fields.teamId = 'Choose an existing team.';
        else set.team_id = t;
      }
    }
    if (Object.keys(fields).length) throw E.validation(fields);
    if (!Object.keys(set).length) return res.json({ user: full(target) });

    if (db.kind === 'postgres') {
      await db.transaction(async (tx) => {
        const cols = Object.keys(set);
        await tx.run(`UPDATE users SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id`,
          { ...set, updated_at: nowISO(), id: target.id });
        if (set.name) await tx.run('UPDATE orders SET agent_name = ? WHERE agent_id = ?', set.name, target.id);
        if ('team_id' in set) await tx.run('UPDATE orders SET team_id = ? WHERE agent_id = ?', set.team_id, target.id);
      });
    } else db.transaction(() => {
      const cols = Object.keys(set);
      db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id`)
        .run({ ...set, updated_at: nowISO(), id: target.id });
      // Orders carry the agent's name and team, so a rename or a move follows them.
      if (set.name) db.prepare('UPDATE orders SET agent_name = ? WHERE agent_id = ?').run(set.name, target.id);
      if ('team_id' in set) db.prepare('UPDATE orders SET team_id = ? WHERE agent_id = ?').run(set.team_id, target.id);
    })();

    const after = await byId(target.id);
    const notes = [];
    if (set.team_id !== undefined) notes.push('team changed');
    if (set.role) notes.push(`role → ${set.role}`);
    await audit(db, req, 'Account edited', `${after.name} (${after.id})${notes.length ? ' · ' + notes.join(', ') : ''}`);
    res.json({ user: full(after) });
  });

  r.post('/:id/reset-password', requireAdmin, async (req, res) => {
    const target = await byId(V.upper(req.params.id));
    if (!target) throw E.notFound('That account no longer exists.');
    if (target.id === req.user.id) throw E.forbidden("You can't reset the signed-in Admin password from this endpoint.");
    if (isAdmin(target)) throw E.forbidden("Use the account settings flow to change the Admin password.");

    const password = V.str(req.body && req.body.password);
    if (password.length < 8) throw E.validation({ password: V.MSG.ePassShort });
    if (password.length > S.MAX_PASSWORD) throw E.validation({ password: V.MSG.ePassLong });

    const hash = await S.hashPassword(password);
    if (db.kind === 'postgres') {
      await db.transaction(async (tx) => {
        await tx.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hash, nowISO(), target.id);
        await tx.run('DELETE FROM sessions WHERE user_id = ?', target.id);
        await tx.run('DELETE FROM login_attempts WHERE key IN (?, ?)', `login:${target.id}`, `pw:${target.id}`);
      });
    } else db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hash, nowISO(), target.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
      db.prepare('DELETE FROM login_attempts WHERE key IN (?, ?)').run(`login:${target.id}`, `pw:${target.id}`);
    })();

    await audit(db, req, 'Password reset', `${target.name} (${target.id})`);
    res.json({ ok: true });
  });

  r.delete('/:id', requireAdmin, async (req, res) => {
    const target = await byId(V.upper(req.params.id));
    if (!target) throw E.notFound('That account no longer exists.');
    if (target.id === req.user.id) throw E.forbidden("You can't delete your own account while signed in.");
    if (isAdmin(target)) throw E.forbidden("The Admin account can't be deleted.");

    if (db.kind === 'postgres') {
      await db.transaction(async (tx) => {
        await tx.run('DELETE FROM users WHERE id = ?', target.id);
        if (cfg.purgeOrdersOnUserDelete) await tx.run('DELETE FROM orders WHERE agent_id = ?', target.id);
      });
    } else db.transaction(() => {
      db.prepare('DELETE FROM users WHERE id = ?').run(target.id);   // sessions go with it (ON DELETE CASCADE)
      if (cfg.purgeOrdersOnUserDelete) db.prepare('DELETE FROM orders WHERE agent_id = ?').run(target.id);
    })();
    await audit(db, req, 'Account deleted', `${target.name} (${target.id})`);
    res.json({ ok: true });
  });

  return r;
};
