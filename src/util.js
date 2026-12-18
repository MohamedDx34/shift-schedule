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

function effectiveRole(row) {
  if (!row) return null;
  if (row.role_override === 'Shift Manager' || row.role === 'Shift Manager') return 'Shift Manager';
  const primaryAdminId = row.primary_admin_id || row.primaryAdminId || process.env.PRIMARY_ADMIN_ID || 'EMP-7023';
  if (row.role === 'Admin' && row.id !== String(primaryAdminId).toUpperCase()) return 'Manager';
  return row.role;
}

/** The user shape the front-end expects (never includes the password hash). */
function publicUser(row) {
  return {
    id: row.id, name: row.name, mobile: row.mobile, email: row.email,
    role: effectiveRole(row), branch: row.branch, joined: row.joined,
    teamId: row.team_id == null ? null : row.team_id,
  };
}

/** Should the session cookie (and HSTS) be Secure for THIS request? */
const isSecureRequest = (cfg, req) => (cfg.cookieSecure === 'auto' ? !!req.secure : !!cfg.cookieSecure);

const isManager = (u) => ['Manager', 'Admin'].includes(effectiveRole(u));
const isAdmin = (u) => effectiveRole(u) === 'Admin';
const isShiftManager = (u) => effectiveRole(u) === 'Shift Manager';
const sameTeam = (a, b) => (a.team_id == null ? null : a.team_id) === (b.team_id == null ? null : b.team_id);

module.exports = {
  isSecureRequest, nowISO, currentMonth, newOrderId, effectiveRole, publicUser,
  isManager, isAdmin, isShiftManager, sameTeam,
};
