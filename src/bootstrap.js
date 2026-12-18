'use strict';
const V = require('./validate');
const S = require('./security');
const { nowISO, currentMonth } = require('./util');
const Q = require('./query');

// The accounts the front-end used to create in the browser when demo mode was on (password: demo123).
const DEMO_ACCOUNTS = [
  { id: 'EMP-2481', name: 'Jordan Lee', mobile: '01012345678', email: 'jordan.lee@workspace.com', role: 'Agent', joined: '2024-02' },
  { id: 'EMP-2502', name: 'Mona Adel', mobile: '01098765432', email: 'mona.adel@workspace.com', role: 'Agent', joined: '2024-05' },
  { id: 'EMP-2517', name: 'Omar Khaled', mobile: '01187654321', email: 'omar.khaled@workspace.com', role: 'Agent', joined: '2025-01' },
  { id: 'EMP-1001', name: 'Hana Mostafa', mobile: '01234567890', email: 'hana.mostafa@workspace.com', role: 'Manager', joined: '2022-09' },
  { id: 'EMP-9000', name: 'Workspace Owner', mobile: '01000000000', email: 'admin@workspace.com', role: 'Admin', joined: '2022-01' },
];

/** Creates one account directly (no approval step). Throws an Error with a readable message when something is wrong. */
async function createUser(db, cfg, u, { skipPasswordPolicy = false } = {}) {
  const id = V.upper(u.id), name = V.clean(u.name), mobile = V.str(u.mobile).replace(/\s/g, ''), email = V.str(u.email).trim();
  if (!V.RE_ID.test(id)) throw new Error(V.MSG.eId);
  if (name.length < 3) throw new Error(V.MSG.eName);
  if (!V.RE_MOBILE.test(mobile)) throw new Error(V.MSG.ePhone);
  if (!V.RE_MAIL.test(email)) throw new Error(V.MSG.eMail);
  if (!V.ROLES.includes(u.role)) throw new Error(`Role must be one of ${V.ROLES.join(', ')}.`);
  if (u.role === 'Admin' && id !== cfg.primaryAdminId) throw new Error(`Only ${cfg.primaryAdminId} can have the Admin role.`);
  if (typeof u.password !== 'string' || (!skipPasswordPolicy && u.password.length < 8)) throw new Error(V.MSG.ePassShort);
  if (u.password.length > S.MAX_PASSWORD) throw new Error(V.MSG.ePassLong);
  if (await Q.get(db, 'SELECT 1 FROM users WHERE id = ?', id)) throw new Error(V.MSG.eIdTaken);
  if (await Q.get(db, 'SELECT 1 FROM users WHERE lower(email) = lower(?)', email)) throw new Error(V.MSG.eMailTaken);

  const now = nowISO();
  const hash = await S.hashPassword(u.password);
  const storedRole = u.role === 'Shift Manager' ? 'Manager' : u.role;
  const roleOverride = u.role === 'Shift Manager' ? 'Shift Manager' : null;
  await Q.run(db, `INSERT INTO users (id, name, mobile, email, role, role_override, branch, joined, team_id, password_hash, active, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,TRUE,?,?)`,
    id, name, mobile, email, storedRole, roleOverride, u.branch || 'Not assigned yet', u.joined || currentMonth(cfg.timeZone), u.teamId ?? null, hash, now, now);
  return id;
}

/** Runs on every start: demo accounts (only into an empty database) and the first Admin (only when none exists). */
async function bootstrap(db, cfg, log = console) {
  const empty = (await Q.get(db, 'SELECT COUNT(*) AS c FROM users')).c === 0;

  if (cfg.demoMode && empty) {
    // demo123 is 7 characters, shorter than the 8 the sign-up form asks for, so demo seeding skips that rule.
    for (const d of DEMO_ACCOUNTS) await createUser(db, cfg, { ...d, branch: 'Mansoura — Branch 3', password: 'demo123' }, { skipPasswordPolicy: true });
    if (!cfg.quiet) log.warn('DEMO MODE: created the demo accounts (EMP-2481 agent, EMP-1001 manager, EMP-9000 admin; password demo123). Do not use this in production.');
  }

  if (!(await Q.get(db, "SELECT 1 FROM users WHERE role = 'Admin'"))) {
    const a = cfg.admin || {};
    if (a.id && a.name && a.email && a.mobile && a.password) {
      await createUser(db, cfg, { id: a.id, name: a.name, email: a.email, mobile: a.mobile, password: a.password, role: 'Admin' });
      if (!cfg.quiet) log.log(`Created the Admin account ${V.upper(a.id)} from the ADMIN_* settings. You can remove ADMIN_PASSWORD from the environment now.`);
    } else if (!cfg.quiet) {
      log.warn('There is no Admin account yet. Run "npm run create-admin" (or set ADMIN_ID, ADMIN_NAME, ADMIN_EMAIL, ADMIN_MOBILE and ADMIN_PASSWORD).');
    }
  }
}

module.exports = { bootstrap, createUser, DEMO_ACCOUNTS };
