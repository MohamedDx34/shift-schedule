'use strict';
const path = require('path');

const ROOT = path.join(__dirname, '..');

// Load .env if there is one (Node 20.12+). A missing file is fine; any other error is not.
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch (e) { if (e.code !== 'ENOENT') throw e; }

const flag = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v).trim()));
const num = (v, d) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
// "auto" (default): the cookie is Secure exactly when the request really came in over HTTPS (directly, or through a
// proxy you told Express to trust). true / false force it either way.
function cookieSecureSetting(v) {
  if (v === undefined || v === '' || /^auto$/i.test(String(v).trim())) return 'auto';
  return /^(1|true|yes|on)$/i.test(String(v).trim());
}
function proxySetting(v) {
  if (v === undefined || v === '') return false;
  if (/^(true|yes|on)$/i.test(v)) return true;
  if (/^(false|no|off)$/i.test(v)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v; // e.g. "loopback" or a CIDR list
}

/** Builds the runtime config. Tests pass `overrides`. */
function buildConfig(overrides = {}) {
  const env = process.env;
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';
  return {
    nodeEnv,
    isProd,
    port: num(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    databasePath: env.DATABASE_PATH || path.join(ROOT, 'data', 'starbase.db'),
    databaseUrl: env.DATABASE_URL || '',
    requirePostgres: flag(env.REQUIRE_POSTGRES, false),
    primaryAdminId: String(env.PRIMARY_ADMIN_ID || (flag(env.DEMO_MODE, false) && !isProd ? 'EMP-9000' : 'EMP-7023')).trim().toUpperCase(),
    publicDir: path.join(ROOT, 'public'),

    // Demo accounts (EMP-2481 / 1001 / 9000 ... password demo123). Never in production.
    demoMode: flag(env.DEMO_MODE, false),
    allowDemoInProduction: flag(env.ALLOW_DEMO_IN_PRODUCTION, false),

    trustProxy: proxySetting(env.TRUST_PROXY),
    cookieName: 'sb_session',
    cookieSecure: cookieSecureSetting(env.COOKIE_SECURE),
    sessionHours: num(env.SESSION_HOURS, 12),     // normal sign-in
    rememberDays: num(env.REMEMBER_DAYS, 30),     // "Remember me" ticked
    csp: flag(env.CSP, true),
    loginRateMax: num(env.LOGIN_RATE_MAX, 60),    // sign-in attempts per IP per 10 minutes
    signupRateMax: num(env.SIGNUP_RATE_MAX, 15),  // sign-up requests per IP per hour

    // The front-end's "Delete account?" dialog says the employee's orders are removed.
    // By default the server KEEPS them (sales history); set true to match the dialog literally.
    purgeOrdersOnUserDelete: flag(env.PURGE_ORDERS_ON_USER_DELETE, false),

    timeZone: 'Africa/Cairo',
    maxOrderAmount: 10_000_000,

    // First Admin, created on boot when no Admin exists yet (production bootstrap).
    admin: {
      id: env.ADMIN_ID, name: env.ADMIN_NAME, email: env.ADMIN_EMAIL,
      mobile: env.ADMIN_MOBILE, password: env.ADMIN_PASSWORD,
    },

    quiet: false,
    ...overrides,
  };
}

module.exports = { buildConfig, ROOT };
