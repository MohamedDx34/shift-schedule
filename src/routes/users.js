'use strict';
const express = require('express');
const { E } = require('../errors');
const { requireAuth, requireManager, requireAdmin, requireFullAdmin, requirePrimaryAdmin } = require('../middleware');
const { audit } = require('../audit');
const { nowISO, publicUser, isManager, isAdmin, sameTeam } = require('../util');
const { createUser } = require('../bootstrap');
const V = require('../validate');

module.exports = function usersRoutes({ db, cfg }) {
  const r = express.Router();
  const byId = db.prepare('SELECT * FROM users WHERE id = ?');

  // Same rule as the screen: the Admin edits anyone; a Manager edits Agents of their own team, and themselves.
  const canEditAccount = (viewer, target) =>
    isAdmin(viewer) || (isManager(viewer) && sameTeam(viewer, target) && (!isManager(target) || target.id === viewer.id));

  const full = (u) => ({ ...publicUser(u), active: !!u.active });

  /* Everyone in my scope: the Admin sees all, a Manager only their own team. */
  r.get('/', requireFullAdmin(cfg), (req, res) => {
    const rows = true
      ? db.prepare('SELECT * FROM users ORDER BY name COLLATE NOCASE').all()
      : db.prepare('SELECT * FROM users WHERE team_id IS ? ORDER BY name COLLATE NOCASE').all(req.user.team_id ?? null);
    res.json({ items: rows.map(full), total: rows.length });
  });

  r.post('/', requireFullAdmin(cfg), async (req, res) => {
    const b = req.body || {};
    const role = b.role || 'Agent';
    if(role !== 'Agent' && role !== 'Manager') throw E.validation({role:'Choose Agent or Manager.'});
    if(role === 'Admin') throw E.validation({role:'Only EMP-7023 can be Admin.'});
    const id = V.upper(b.id);
    const name = V.clean(b.name);
    const mobile = V.str(b.mobile).replace(/\s/g,'');
    const email = V.str(b.email).trim();
    const password = V.str(b.password) || '123456';
    const fields = {};
    if(!V.RE_ID.test(id))fields.id=V.MSG.eId;
    if(name.length<3)fields.name=V.MSG.eName;
    if(!V.RE_MOBILE.test(mobile))fields.mobile=V.MSG.ePhone;
    if(!V.RE_MAIL.test(email))fields.email=V.MSG.eMail;
    const allowDefaultAgentPassword=role==='Agent'&&password==='123456';
    if(password.length<8&&!allowDefaultAgentPassword)fields.password=V.MSG.ePassShort;
    if(Object.keys(fields).length)throw E.validation(fields);
    let teamId = b.teamId == null || b.teamId === '' ? null : Number(b.teamId);
    if(teamId!==null && (!Number.isInteger(teamId)||!db.prepare('SELECT 1 FROM teams WHERE id=?').get(teamId)))throw E.validation({teamId:'Choose an existing team.'});
    await createUser(db,cfg,{id,name,mobile,email,password,role,branch:V.clean(b.branch)||'Not assigned yet',teamId},{skipPasswordPolicy:allowDefaultAgentPassword});
    audit(db,req,'Account created',`${name} (${id}) as ${role}`);
    res.status(201).json({ok:true,user:publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id))});
  });

  /* A name-only directory for Agents: their team plus the Admin. No contact details. */
  r.get('/directory', requireAuth, (req, res) => {
    const rows = db.prepare(`SELECT id, name, role, branch, joined, team_id FROM users
                              WHERE active = 1 AND (role = 'Admin' OR team_id IS ?) ORDER BY name COLLATE NOCASE`).all(req.user.team_id ?? null);
    res.json({
      items: rows.map((u) => ({ id: u.id, name: u.name, role: u.role, branch: u.branch, joined: u.joined, teamId: u.team_id == null ? null : u.team_id, active: true })),
      total: rows.length,
    });
  });

  r.patch('/:id', requireFullAdmin(cfg), (req, res) => {
    const viewer = req.user;
    const target = byId.get(V.upper(req.params.id));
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
      else if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(email, target.id)
            || db.prepare("SELECT 1 FROM account_requests WHERE email = ? AND status = 'pending'").get(email)) fields.email = V.MSG.eMailTaken;
      else set.email = email;
    }
    if (V.hasOwn(b, 'branch')) {
      const branch = V.clean(b.branch) || 'Not assigned yet';
      if (branch.length > 60) fields.branch = 'Keep the branch to 60 characters or fewer.'; else set.branch = branch;
    }
    if (V.hasOwn(b, 'role') && b.role !== target.role) {
      if (viewer.id !== cfg.primaryAdminId) throw E.forbidden('Only EMP-7023 can promote or change roles.');
      if (!isAdmin(viewer)) throw E.forbidden('Only an Admin can change roles.');
      if (target.id === viewer.id) throw E.forbidden("You can't change your own role.");
      if (isAdmin(target)) throw E.forbidden("The Admin account's role can't be changed.");
      if (b.role !== 'Agent' && b.role !== 'Manager' && b.role !== 'Admin') fields.role = 'Choose Agent, Manager or Admin.';
      else if (b.role === 'Admin' && viewer.id !== cfg.primaryAdminId) throw E.forbidden('Only EMP-7023 can promote someone to Admin.');
      else set.role = b.role;
    }
    if (V.hasOwn(b, 'teamId') && (b.teamId == null ? null : Number(b.teamId)) !== (target.team_id ?? null)) {
      if (!isAdmin(viewer)) throw E.forbidden('Only an Admin can move someone to another team.');
      if (isAdmin(target)) throw E.forbidden('The Admin sees every team and has none of their own.');
      if (b.teamId == null || b.teamId === '') set.team_id = null;
      else {
        const t = Number(b.teamId);
        if (!Number.isInteger(t) || !db.prepare('SELECT 1 FROM teams WHERE id = ?').get(t)) fields.teamId = 'Choose an existing team.';
        else set.team_id = t;
      }
    }
    if (Object.keys(fields).length) throw E.validation(fields);
    if (!Object.keys(set).length) return res.json({ user: full(target) });

    db.transaction(() => {
      const cols = Object.keys(set);
      db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id`)
        .run({ ...set, updated_at: nowISO(), id: target.id });
      // Orders carry the agent's name and team, so a rename or a move follows them.
      if (set.name) db.prepare('UPDATE orders SET agent_name = ? WHERE agent_id = ?').run(set.name, target.id);
      if ('team_id' in set) db.prepare('UPDATE orders SET team_id = ? WHERE agent_id = ?').run(set.team_id, target.id);
    })();

    const after = byId.get(target.id);
    const notes = [];
    if (set.team_id !== undefined) notes.push('team changed');
    if (set.role) notes.push(`role → ${set.role}`);
    audit(db, req, 'Account edited', `${after.name} (${after.id})${notes.length ? ' · ' + notes.join(', ') : ''}`);
    res.json({ user: full(after) });
  });

  r.delete('/:id', requirePrimaryAdmin(cfg), (req, res) => {
    const target = byId.get(V.upper(req.params.id));
    if (!target) throw E.notFound('That account no longer exists.');
    if (target.id === req.user.id) throw E.forbidden("You can't delete your own account while signed in.");

    db.transaction(() => {
      db.prepare('DELETE FROM users WHERE id = ?').run(target.id);   // sessions go with it (ON DELETE CASCADE)
      if (cfg.purgeOrdersOnUserDelete) db.prepare('DELETE FROM orders WHERE agent_id = ?').run(target.id);
    })();
    audit(db, req, 'Account deleted', `${target.name} (${target.id})`);
    res.json({ ok: true });
  });

  return r;
};
