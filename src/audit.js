'use strict';
const { nowISO } = require('./util');

/** Writes one line to the activity log. `actor` is req.user (or null for the system); never throws. */
function audit(db, req, action, detail = '') {
  try {
    const u = req && req.user;
    db.prepare('INSERT INTO audit_log (at, actor_id, actor_name, action, detail, ip) VALUES (?,?,?,?,?,?)')
      .run(nowISO(), u ? u.id : null, u ? u.name : null, action, String(detail).slice(0, 500), req ? req.ip || null : null);
  } catch (e) { console.error('audit failed:', e.message); }
}

module.exports = { audit };
