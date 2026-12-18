'use strict';
const express = require('express');
const V = require('../validate');
const { requireAdmin } = require('../middleware');
const Q = require('../query');

/** The activity log (Admin only): who did what, newest first. */
module.exports = function auditRoutes({ db }) {
  const r = express.Router();
  r.get('/', requireAdmin, async (req, res) => {
    const clamp = (v, lo, hi, d) => { const n = parseInt(V.str(v), 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
    const limit = clamp(req.query.limit, 1, 500, 100), offset = clamp(req.query.offset, 0, 1e9, 0);
    const q = V.clean(req.query.q);
    const where = q ? "WHERE (actor_name LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')" : '';
    const like = `%${V.likeEscape(q)}%`;
    const params = q ? [like, like, like, like] : [];
    const total = (await Q.get(db, `SELECT COUNT(*) AS c FROM audit_log ${where}`, ...params)).c;
    const rows = await Q.all(db, `SELECT at, actor_id, actor_name, action, detail FROM audit_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params, limit, offset);
    res.json({
      items: rows.map((x) => ({ at: x.at, by: x.actor_id, byName: x.actor_name, action: x.action, detail: x.detail })),
      total, limit, offset,
    });
  });
  return r;
};
