'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const { requireAuth, requireAdmin } = require('../middleware');
const { audit } = require('../audit');
const { nowISO } = require('../util');
const Q = require('../query');

module.exports = function teamsRoutes({ db }) {
  const r = express.Router();
  const list = () => Q.all(db, 'SELECT id, name FROM teams ORDER BY name COLLATE NOCASE');
  const byId = (id) => Q.get(db, 'SELECT id, name FROM teams WHERE id = ?', id);
  const teamIdParam = async (req) => {
    if (!/^\d{1,9}$/.test(req.params.id)) throw E.notFound('That team no longer exists.');
    const t = await byId(Number(req.params.id));
    if (!t) throw E.notFound('That team no longer exists.');
    return t;
  };
  const checkName = async (raw, exceptId) => {
    const name = V.clean(raw);
    if (name.length < 2) throw E.validation({ name: 'Give the team a name (at least 2 letters).' });
    if (name.length > 40) throw E.validation({ name: 'Keep the team name to 40 characters or fewer.' });
    const dup = await Q.get(db, 'SELECT id FROM teams WHERE lower(name) = lower(?) AND id <> ?', name, exceptId || 0);
    if (dup) throw E.validation({ name: 'A team with that name already exists.' });
    return name;
  };

  // The sign-up form needs the team list before anyone is signed in. Names only.
  r.get('/public', async (req, res) => res.json({ items: await list() }));
  r.get('/', requireAuth, async (req, res) => res.json({ items: await list() }));

  r.post('/', requireAdmin, async (req, res) => {
    const name = await checkName((req.body ?? {}).name);
    let info;
    try {
      info = await Q.run(db, 'INSERT INTO teams (name, created_at) VALUES (?, ?)', name, nowISO());
    } catch (error) {
      if (Q.isConstraintError(error)) throw E.validation({ name: 'A team with that name already exists.' });
      throw error;
    }
    await audit(db, req, 'Team added', name);
    res.status(201).json({ team: { id: Number(info.lastInsertRowid), name } });
  });

  r.patch('/:id', requireAdmin, async (req, res) => {
    const team = await teamIdParam(req);
    const name = await checkName((req.body ?? {}).name, team.id);
    try {
      await Q.run(db, 'UPDATE teams SET name = ? WHERE id = ?', name, team.id);
    } catch (error) {
      if (Q.isConstraintError(error)) throw E.validation({ name: 'A team with that name already exists.' });
      throw error;
    }
    await audit(db, req, 'Team renamed', `${team.name} → ${name}`);
    res.json({ team: { id: team.id, name } });
  });

  r.delete('/:id', requireAdmin, async (req, res) => {
    const team = await teamIdParam(req);
    const members = (await Q.get(db, 'SELECT COUNT(*) AS c FROM users WHERE team_id = ?', team.id)).c;
    if (members > 0) throw E.conflict('team_not_empty', "Move this team's people to another team first.");
    await Q.run(db, 'DELETE FROM teams WHERE id = ?', team.id);
    await audit(db, req, 'Team deleted', team.name);
    res.json({ ok: true });
  });

  return r;
};
