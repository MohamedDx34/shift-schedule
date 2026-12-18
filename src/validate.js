'use strict';
// Rules and messages mirror the front-end (see CONFIG / MSG in the app) so the server and the screens always agree.

const RE_ID = /^EMP-\d{4}$/i;
const RE_MAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RE_MOBILE = /^01\d{9}$/;                    // Egyptian mobile, 11 digits
const RE_ORDER_PHONE = /^(\+|00)?\d{8,15}$/;      // customers can be in any country
const RE_ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;      // ids are made by the browser (uid()) or by the server

const ROLES = ['Agent', 'Manager', 'Shift Manager', 'Admin'];
const PAYMENTS = ['cash', 'insurance'];
const STATUSES = ['pending', 'waiting', 'processing', 'ready', 'pickedup', 'ontheway', 'completed', 'holded', 'closed'];
const COMPLETED_STATUSES = ['completed'];

const BASE_SOURCES = {
  cash: ['Leads & Retention', 'Inbound', 'WhatsApp', 'Near Care', 'Saudi Alzheimer', 'E-prescriptions'],
  insurance: ['Retention', 'Inbound', 'Tawuniya Refill', 'WhatsApp', 'MED-CDM and CURA', 'E-prescriptions', 'Others (Elite, M.R, TCS, Gulf Union, etc.)'],
};
// Built-in names that were added after Managers could already edit their lists (same as the front-end).
const LATE_BUILTIN_SOURCES = ['e-prescriptions'];
const SOURCE_MAX_LEN = 40;
const SOURCE_MAX_LIST = 50;

const MSG = {
  eId: 'Enter your employee ID in the format EMP-0000.',
  eLoginId: 'Enter your 4-digit employee ID, with or without the EMP- prefix.',
  eIdTaken: 'This employee ID is already registered.',
  ePass: 'Enter your password.',
  eName: 'Enter your full name as it appears on your record.',
  ePhone: 'Mobile number must be 11 digits and start with 01.',
  eMail: 'Enter a valid work email.',
  eMailTaken: 'This email is already registered.',
  ePassShort: 'Password must be at least 8 characters.',
  ePassLong: 'Password must be at most 200 characters.',
  eOldPass: 'Enter your current password.',
  eOldPassWrong: "Your current password isn't right.",
  eContactPass: 'Enter your password to confirm these changes.',
  eContactPassWrong: "That password isn't right.",
  eTerms: 'You need to agree to the data policy.',
  eLogin: "That employee ID or password isn't right.",
  ePending: "Your account is waiting for a Manager's approval. You'll be able to sign in once it's approved.",
  eRejected: 'Your account request was declined. Please contact your Manager.',
  eDisabled: 'This account has been disabled. Please contact your Manager.',
};

/** Strings only: anything else (objects, arrays, numbers) counts as empty so it can't sneak into a query or a record. */
const str = (v) => (typeof v === 'string' ? v : '');
const clean = (v) => str(v).replace(/\s+/g, ' ').trim();     // collapse whitespace, trim
const upper = (v) => str(v).trim().toUpperCase();
const normalizeLoginId = (v) => {
  const id = upper(v);
  return /^\d{4}$/.test(id) ? `EMP-${id}` : id;
};
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Escapes % _ \ so user text can sit inside a LIKE pattern (use with ESCAPE '\'). */
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

const sourceKey = (v) => clean(v).toLowerCase();

/**
 * The source lists the order form really offers: the saved record plus built-in names the record has not seen yet.
 * Same rules as the front-end's applySources(), so a name the screen offers is a name the server accepts.
 */
function effectiveSources(record) {
  const out = {};
  const v2 = !!(record && record.v === 2);
  for (const p of ['cash', 'insurance']) {
    let src = v2 ? (Array.isArray(record[p]) ? record[p] : []) : BASE_SOURCES[p].concat(record && Array.isArray(record[p]) ? record[p] : []);
    if (v2) {
      const seen = record.base && Array.isArray(record.base[p])
        ? record.base[p].map(sourceKey)
        : BASE_SOURCES[p].map(sourceKey).filter((k) => !LATE_BUILTIN_SOURCES.includes(k));
      src = src.concat(BASE_SOURCES[p].filter((n) => !seen.includes(sourceKey(n))));
    }
    const used = new Set();
    const list = [];
    for (const n of src) {
      if (typeof n !== 'string') continue;
      const c = clean(n);
      if (!c || c.length > SOURCE_MAX_LEN || used.has(sourceKey(c)) || list.length >= SOURCE_MAX_LIST) continue;
      used.add(sourceKey(c));
      list.push(c);
    }
    out[p] = list.length ? list : BASE_SOURCES[p].slice();
  }
  return out;
}

module.exports = {
  RE_ID, RE_MAIL, RE_MOBILE, RE_ORDER_PHONE, RE_ORDER_ID,
  ROLES, PAYMENTS, STATUSES, COMPLETED_STATUSES, BASE_SOURCES, SOURCE_MAX_LEN, SOURCE_MAX_LIST, LATE_BUILTIN_SOURCES,
  MSG, str, clean, upper, normalizeLoginId, hasOwn, likeEscape, sourceKey, effectiveSources,
};
