'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const { requireFullAdmin } = require('../middleware');
const { audit } = require('../audit');
const { nowISO, currentMonth, publicUser, isAdmin, sameTeam } = require('../util');

/** Sign-up requests: list, approve, decline, remove. A Manager only handles their own team's. */
module.exports = function accountRoutes({ db, cfg }) {
  const r = express.Router();
  r.use(requireFullAdmin(cfg));

  const shape = (q) => ({
    id: q.id, empId: q.emp_id, name: q.name, mobile: q.mobile, email: q.email,
    teamId: q.team_id == null ? null : q.team_id, status: q.status,
    createdAt: q.created_at, decidedBy: q.decided_by || '', decidedAt: q.decided_at || '',
  });

  // A request outside the viewer's scope "does not exist" for them.
  function load(req) {
    if (!/^\d{1,12}$/.test(req.params.id)) throw E.notFound('That request no longer exists.');
    const q = db.prepare('SELECT * FROM account_requests WHERE id = ?').get(Number(req.params.id));
    if (!q || (!isAdmin(req.user) && !sameTeam(req.user, q))) throw E.notFound('That request no longer exists.');
    return q;
  }

  r.get('/requests', (req, res) => {
    const status = V.str(req.query.status) || 'all';
    if (!['all', 'pending', 'approved', 'rejected'].includes(status)) throw E.badRequest('Unknown status filter.');
    const where = [], params = [];
    if (status !== 'all') { where.push('status = ?'); params.push(status); }
    if (!isAdmin(req.user)) { where.push('team_id IS ?'); params.push(req.user.team_id ?? null); }
    const rows = db.prepare(`SELECT * FROM account_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 500`).all(...params);
    res.json({ items: rows.map(shape), total: rows.length });
  });

  r.post('/requests/:id/approve', (req, res) => {
    const q = load(req);
    if (q.status !== 'pending') throw E.conflict('already_decided', 'This request was already decided.');
    const b = req.body ?? {};

    const role = b.role === undefined ? 'Agent' : b.role;
    if (role !== 'Agent' && role !== 'Manager') throw E.validation({ role: 'Choose Agent or Manager.' });
    if (role === 'Manager' && !isAdmin(req.user)) throw E.forbidden('Only an Admin can approve someone as a Manager.');

    // A Manager approves into the team the person asked for; only the Admin can place them elsewhere.
    let teamId = q.team_id ?? null;
    if (isAdmin(req.user) && V.hasOwn(b, 'teamId')) {
      if (b.teamId == null || b.teamId === '') teamId = null;
      else {
        const t = Number(b.teamId);
        if (!Number.isInteger(t) || !db.prepare('SELECT 1 FROM teams WHERE id = ?').get(t)) throw E.validation({ teamId: 'Choose an existing team.' });
        teamId = t;
      }
    }

    if (db.prepare('SELECT 1 FROM users WHERE id = ?').get(q.emp_id)) throw E.conflict('id_taken', V.MSG.eIdTaken);
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(q.email)) throw E.conflict('email_taken', V.MSG.eMailTaken);

    const now = nowISO();
    db.transaction(() => {
      db.prepare(`INSERT INTO users (id, name, mobile, email, role, branch, joined, team_id, password_hash, active, created_at, updated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`)
        .run(q.emp_id, q.name, q.mobile, q.email, role, 'Not assigned yet', currentMonth(cfg.timeZone), teamId, q.password_hash, now, now);
      db.prepare("UPDATE account_requests SET status = 'approved', decided_by = ?, decided_at = ?, team_id = ? WHERE id = ?")
        .run(req.user.id, now, teamId, q.id);
    })();
    audit(db, req, 'Account approved', `${q.name} (${q.emp_id}) as ${role}`);
    res.json({ ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(q.emp_id)) });
  });

  r.post('/requests/:id/reject', (req, res) => {
    const q = load(req);
    if (q.status !== 'pending') throw E.conflict('already_decided', 'This request was already decided.');
    db.prepare("UPDATE account_requests SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?").run(req.user.id, nowISO(), q.id);
    audit(db, req, 'Account declined', `${q.name} (${q.emp_id})`);
    res.json({ ok: true });
  });

  r.delete('/requests/:id', (req, res) => {
    const q = load(req);
    if (q.status === 'approved') throw E.conflict('already_decided', 'An approved request is part of the account history and cannot be removed.');
    db.prepare('DELETE FROM account_requests WHERE id = ?').run(q.id);
    audit(db, req, 'Account request removed', `${q.name} (${q.emp_id})`);
    res.json({ ok: true });
  });

  return r;
};
