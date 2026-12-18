'use strict';
const crypto = require('crypto');

const nowISO = () => new Date().toISOString();

/** "2026-12" for today in the business time zone (the app's "joined" month). */
function currentMonth(timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}`;
}

const newOrderId = () => 'o' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');

/** The user shape the front-end expects (never includes the password hash). */
function publicUser(row) {
  return {
    id: row.id, name: row.name, mobile: row.mobile, email: row.email,
    role: row.role, branch: row.branch, joined: row.joined,
    teamId: row.team_id == null ? null : row.team_id,
  };
}

/** Should the session cookie (and HSTS) be Secure for THIS request? */
const isSecureRequest = (cfg, req) => (cfg.cookieSecure === 'auto' ? !!req.secure : !!cfg.cookieSecure);

const isManager = (u) => !!u && (u.role === 'Manager' || u.role === 'Admin');
const isAdmin = (u) => !!u && u.role === 'Admin';
const sameTeam = (a, b) => (a.team_id == null ? null : a.team_id) === (b.team_id == null ? null : b.team_id);

module.exports = { isSecureRequest, nowISO, currentMonth, newOrderId, publicUser, isManager, isAdmin, sameTeam };
