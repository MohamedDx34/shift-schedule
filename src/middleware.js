'use strict';
const { ApiError, E } = require('./errors');
const { hashToken } = require('./security');
const { isManager, isAdmin } = require('./util');

/* ---------- response headers ---------- */
function securityHeaders(cfg) {
  // The page keeps its CSS and JS inline and uses Google Fonts, so those are the only things let through.
  const csp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (cfg.csp) res.setHeader('Content-Security-Policy', csp);
    if (cfg.cookieSecure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    next();
  };
}

/* ---------- CSRF: cookies are SameSite=Lax, and every state-changing request must also be one a plain <form> cannot send ---------- */
function csrfGuard(cfg) {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.get('x-requested-with') !== 'fetch') return next(E.forbidden('Missing or invalid request header.'));
    const origin = req.get('origin');
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* malformed origin falls through to the rejection below */ }
      const mine = (cfg.trustProxy && req.get('x-forwarded-host')) || req.get('host');
      if (host !== mine) return next(E.forbidden('Cross-site request blocked.'));
    }
    next();
  };
}

/* ---------- sessions ---------- */
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

/** Looks the cookie up and puts req.user / req.sessionId on the request (or leaves them empty for a visitor). */
function loadSession(db, cfg) {
  const find = db.prepare(`
    SELECT s.id AS sid, s.last_seen_at AS seen,
           u.id, u.name, u.mobile, u.email, u.role, u.branch, u.joined, u.team_id
      FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ? AND u.active = 1`);
  const touch = db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?');
  return (req, res, next) => {
    req.user = null; req.sessionId = null;
    const token = readCookie(req, cfg.cookieName);
    if (token && token.length < 200) {
      const now = Date.now();
      const row = find.get(hashToken(token), now);
      if (row) {
        const { sid, seen, ...user } = row;
        req.user = user; req.sessionId = sid;
        if (now - seen > 5 * 60_000) touch.run(now, sid);
      }
    }
    next();
  };
}

const requireAuth = (req, res, next) => (req.user ? next() : next(E.unauthorized()));
const requireManager = (req, res, next) => {
  if (!req.user) return next(E.unauthorized());
  return isManager(req.user) ? next() : next(E.forbidden('Only a Manager or Admin can do that.'));
};
const requireAdmin = (req, res, next) => {
  if (!req.user) return next(E.unauthorized());
  return isAdmin(req.user) ? next() : next(E.forbidden('Only an Admin can do that.'));
};
const requirePrimaryAdmin = (cfg) => (req, res, next) => {
  if (!req.user) return next(E.unauthorized());
  if (!isAdmin(req.user) || req.user.id !== (cfg.primaryAdminId||'EMP-7023')) {
    return next(E.forbidden('Only the primary Admin EMP-7023 can do that.'));
  }
  return next();
};
const requireFullAdmin = (cfg) => (req, res, next) => {
  if (!req.user) return next(E.unauthorized());
  var full=(cfg.fullAdminIds||[cfg.primaryAdminId||'EMP-7023']);
  if (!isAdmin(req.user) || full.indexOf(req.user.id.toUpperCase())<0) {
    return next(E.forbidden('Only the full Admin accounts can do that.'));
  }
  return next();
};

/* ---------- small in-memory rate limiter (per IP) for the open endpoints ---------- */
function rateLimit({ windowMs, max, code = 'rate_limited', message = 'Too many requests. Please slow down and try again shortly.' }) {
  const hits = new Map();
  const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, windowMs);
  timer.unref();
  return (req, res, next) => {
    const now = Date.now();
    let h = hits.get(req.ip);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(req.ip, h); }
    h.n += 1;
    if (h.n > max) {
      const retry = Math.ceil((h.reset - now) / 1000);
      res.setHeader('Retry-After', String(retry));
      return next(E.tooMany(code, message, retry));
    }
    next();
  };
}

/* ---------- errors ---------- */
function notFound(req, res, next) { next(E.notFound('That endpoint does not exist.')); }

// eslint-disable-next-line no-unused-vars
function errorHandler(cfg) {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);
    let e = err;
    if (!(e instanceof ApiError)) {
      if (e && e.type === 'entity.parse.failed') e = new ApiError(400, 'bad_json', 'The request body is not valid JSON.');
      else if (e && e.type === 'entity.too.large') e = new ApiError(413, 'too_large', 'The request is too large.');
      else {
        if (!cfg.quiet) console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err);
        e = new ApiError(500, 'server_error', 'Something went wrong. Please try again.');
      }
    }
    const error = { code: e.code, message: e.message };
    if (e.fields) error.fields = e.fields;
    if (e.retryAfter) error.retryAfter = e.retryAfter;
    res.status(e.status).json({ error });
  };
}

module.exports = {
  securityHeaders, csrfGuard, loadSession, readCookie,
  requireAuth, requireManager, requireAdmin, requireFullAdmin, rateLimit, notFound, errorHandler,
  requirePrimaryAdmin,
};
