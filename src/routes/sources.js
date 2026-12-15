'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const { requireAuth, requireManager } = require('../middleware');
const { audit } = require('../audit');
const { nowISO } = require('../util');

const KEY = 'sources';

function loadSourceRecord(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

function saveSourceRecord(db, record) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(KEY, JSON.stringify(record), nowISO());
}

/** Accepts the front-end's record ({ v:2, cash, insurance, renames, base }) and returns a cleaned copy, or throws. */
function normalizeRecord(raw) {
  const bad = (msg) => E.validation({ record: msg });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 2) throw bad('That sources list is not in a format the server understands.');
  const out = { v: 2, cash: [], insurance: [], renames: Object.create(null) };

  for (const p of ['cash', 'insurance']) {
    if (!Array.isArray(raw[p])) throw bad('The sources list is incomplete.');
    const used = new Set();
    for (const n of raw[p]) {
      if (typeof n !== 'string') continue;
      const c = V.clean(n);
      if (!c) continue;
      if (c.length > V.SOURCE_MAX_LEN) throw bad(`Keep each source name to ${V.SOURCE_MAX_LEN} characters or fewer.`);
      if (used.has(V.sourceKey(c))) continue;   // "retention" can never sit beside "Retention"
      used.add(V.sourceKey(c));
      out[p].push(c);
    }
    if (out[p].length > V.SOURCE_MAX_LIST) throw bad(`You can have up to ${V.SOURCE_MAX_LIST} sources.`);
    if (!out[p].length) throw bad(`Keep at least one source for ${p === 'cash' ? 'Cash' : 'Insurance'} orders.`);
  }

  if (raw.base && typeof raw.base === 'object' && !Array.isArray(raw.base)) {
    out.base = { cash: [], insurance: [] };
    for (const p of ['cash', 'insurance']) {
      if (Array.isArray(raw.base[p])) out.base[p] = raw.base[p].filter((n) => typeof n === 'string').map(V.clean).filter(Boolean).slice(0, 200);
    }
  }
  if (raw.renames && typeof raw.renames === 'object' && !Array.isArray(raw.renames)) {
    for (const [k, v] of Object.entries(raw.renames).slice(0, 200)) {
      const from = V.clean(k), to = typeof v === 'string' ? V.clean(v) : '';
      if (from && to && from.length <= V.SOURCE_MAX_LEN && to.length <= V.SOURCE_MAX_LEN) out.renames[from] = to;
    }
  }
  return out;
}

/** The shared list of order sources (what the order form offers for Cash and for Insurance). */
function sourcesRoutes({ db }) {
  const r = express.Router();

  r.get('/', requireAuth, (req, res) => res.json({ record: loadSourceRecord(db) }));   // null = nobody changed the built-in lists yet

  r.put('/', requireManager, (req, res) => {
    const record = normalizeRecord((req.body ?? {}).record);
    saveSourceRecord(db, record);
    audit(db, req, 'Order sources saved', `cash ${record.cash.length}, insurance ${record.insurance.length}`);
    res.json({ ok: true, record });
  });

  /*
   * Rename one source everywhere: every saved order that carries the old label (all employees) is rewritten.
   * The screen also PUTs the new list, and the two requests can arrive in either order, so this is safe to repeat.
   */
  r.post('/rename', requireManager, (req, res) => {
    const b = req.body ?? {};
    const from = V.clean(b.from), to = V.clean(b.to);
    const fields = {};
    if (!from) fields.from = 'That source no longer exists.';
    if (!to) fields.to = 'Type a source name.';
    else if (to.length > V.SOURCE_MAX_LEN) fields.to = `Keep the name to ${V.SOURCE_MAX_LEN} characters or fewer.`;
    if (Object.keys(fields).length) throw E.validation(fields);
    if (from === to) return res.json({ ok: true, updated: 0 });

    const updated = db.transaction(() => {
      const info = db.prepare('UPDATE orders SET source = ? WHERE source = ?').run(to, from);
      const rec = loadSourceRecord(db);
      if (rec && rec.v === 2) {
        for (const p of ['cash', 'insurance']) {
          const seen = new Set();
          rec[p] = (Array.isArray(rec[p]) ? rec[p] : []).map((x) => (x === from ? to : x)).filter((x) => {
            const k = V.sourceKey(x);
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        }
        const renames = Object.assign(Object.create(null), rec.renames || {});
        for (const k of Object.keys(renames)) {
          if (renames[k] === from) renames[k] = to;           // A -> B, then B -> C: A now points at C
          if (V.sourceKey(k) === V.sourceKey(to)) delete renames[k];
        }
        renames[from] = to;
        rec.renames = renames;
        saveSourceRecord(db, rec);
      }
      return info.changes;
    })();
    audit(db, req, 'Order source renamed', `${from} → ${to} (${updated} orders)`);
    res.json({ ok: true, updated });
  });

  return r;
}

module.exports = sourcesRoutes;
module.exports.loadSourceRecord = loadSourceRecord;
