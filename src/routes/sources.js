'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const { requireAuth, requireManager } = require('../middleware');
const { audit } = require('../audit');
const { nowISO } = require('../util');
const Q = require('../query');

const KEY = 'sources';

function loadSourceRecord(db) {
  if (db.kind === 'postgres') {
    return Q.get(db, 'SELECT value FROM settings WHERE key = ?', KEY).then(parseSourceRecord);
  }
  return parseSourceRecord(db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY));
}

function parseSourceRecord(row) {
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

function saveSourceRecord(db, record) {
  return Q.run(db, `INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    KEY, JSON.stringify(record), nowISO());
}

function renamedRecord(record, from, to) {
  if (!record || record.v !== 2) return record;
  for (const p of ['cash', 'insurance']) {
    const seen = new Set();
    record[p] = (Array.isArray(record[p]) ? record[p] : []).map((x) => (x === from ? to : x)).filter((x) => {
      const k = V.sourceKey(x);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  const renames = Object.assign(Object.create(null), record.renames || {});
  for (const k of Object.keys(renames)) {
    if (renames[k] === from) renames[k] = to;
    if (V.sourceKey(k) === V.sourceKey(to)) delete renames[k];
  }
  renames[from] = to;
  record.renames = renames;
  return record;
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

  r.get('/', requireAuth, async (req, res) => res.json({ record: await loadSourceRecord(db) }));   // null = nobody changed the built-in lists yet

  r.put('/', requireManager, async (req, res) => {
    const record = normalizeRecord((req.body ?? {}).record);
    await saveSourceRecord(db, record);
    await audit(db, req, 'Order sources saved', `cash ${record.cash.length}, insurance ${record.insurance.length}`);
    res.json({ ok: true, record });
  });

  /*
   * Rename one source everywhere: every saved order that carries the old label (all employees) is rewritten.
   * The screen also PUTs the new list, and the two requests can arrive in either order, so this is safe to repeat.
   */
  r.post('/rename', requireManager, async (req, res) => {
    const b = req.body ?? {};
    const from = V.clean(b.from), to = V.clean(b.to);
    const fields = {};
    if (!from) fields.from = 'That source no longer exists.';
    if (!to) fields.to = 'Type a source name.';
    else if (to.length > V.SOURCE_MAX_LEN) fields.to = `Keep the name to ${V.SOURCE_MAX_LEN} characters or fewer.`;
    if (Object.keys(fields).length) throw E.validation(fields);
    if (from === to) return res.json({ ok: true, updated: 0 });

    let updated;
    if (db.kind === 'postgres') {
      updated = await db.transaction(async (tx) => {
        const info = await tx.run('UPDATE orders SET source = ? WHERE source = ?', to, from);
        const rec = renamedRecord(await loadSourceRecord(tx), from, to);
        if (rec) await saveSourceRecord(tx, rec);
        return info.changes;
      });
    } else {
      updated = db.transaction(() => {
        const info = db.prepare('UPDATE orders SET source = ? WHERE source = ?').run(to, from);
        const rec = renamedRecord(loadSourceRecord(db), from, to);
        if (rec) db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(KEY, JSON.stringify(rec), nowISO());
        return info.changes;
      })();
    }
    await audit(db, req, 'Order source renamed', `${from} → ${to} (${updated} orders)`);
    res.json({ ok: true, updated });
  });

  return r;
}

module.exports = sourcesRoutes;
module.exports.loadSourceRecord = loadSourceRecord;
