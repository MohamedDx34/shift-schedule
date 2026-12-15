'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const { requireAuth, requireAdmin } = require('../middleware');
const { audit } = require('../audit');
const { nowISO } = require('../util');

module.exports = function teamsRoutes({ db }) {
  const r = express.Router();
  const list = () => db.prepare('SELECT id, name FROM teams ORDER BY name COLLATE NOCASE').all();
  const byId = db.prepare('SELECT id, name FROM teams WHERE id = ?');
  const teamIdParam = (req) => {
    if (!/^\d{1,9}$/.test(req.params.id)) throw E.notFound('That team no longer exists.');
    const t = byId.get(Number(req.params.id));
    if (!t) throw E.notFound('That team no longer exists.');
    return t;
  };
  const checkName = (raw, exceptId) => {
    const name = V.clean(raw);
    if (name.length < 2) throw E.validation({ name: 'Give the team a name (at least 2 letters).' });
    if (name.length > 40) throw E.validation({ name: 'Keep the team name to 40 characters or fewer.' });
    const dup = db.prepare('SELECT id FROM teams WHERE name = ? AND id <> ?').get(name, exceptId || 0);
    if (dup) throw E.validation({ name: 'A team with that name already exists.' });
    return name;
  };

  // The sign-up form needs the team list before anyone is signed in. Names only.
  r.get('/public', (req, res) => res.json({ items: list() }));
  r.get('/', requireAuth, (req, res) => res.json({ items: list() }));

  r.post('/', requireAdmin, (req, res) => {
    const name = checkName((req.body ?? {}).name);
    const info = db.prepare('INSERT INTO teams (name, created_at) VALUES (?, ?)').run(name, nowISO());
    audit(db, req, 'Team added', name);
    res.status(201).json({ team: { id: Number(info.lastInsertRowid), name } });
  });

  r.patch('/:id', requireAdmin, (req, res) => {
    const team = teamIdParam(req);
    const name = checkName((req.body ?? {}).name, team.id);
    db.prepare('UPDATE teams SET name = ? WHERE id = ?').run(name, team.id);
    audit(db, req, 'Team renamed', `${team.name} → ${name}`);
    res.json({ team: { id: team.id, name } });
  });

  r.delete('/:id', requireAdmin, (req, res) => {
    const team = teamIdParam(req);
    const members = db.prepare('SELECT COUNT(*) AS c FROM users WHERE team_id = ?').get(team.id).c;
    if (members > 0) throw E.conflict('team_not_empty', "Move this team's people to another team first.");
    db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
    audit(db, req, 'Team deleted', team.name);
    res.json({ ok: true });
  });

  return r;
};
