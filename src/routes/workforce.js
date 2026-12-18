'use strict';
const express = require('express');
const { E } = require('../errors');
const { requireAuth } = require('../middleware');
const { isAdmin, isManager } = require('../util');
const Q = require('../query');

const STATE_KEYS = new Set([
  'up_leaves',
  'up_leaves_hist',
  'up_leave_requests',
  'up_leave_limit',
  'up_leave_closed',
  'up_permissions',
  'up_archive',
]);
const DB_PREFIX = 'shared:';
const SHIFT_KEYS = new Set(['am', 'mid', 'eve', 'night']);
const STATUS_KEYS = new Set(['pending', 'approved', 'rejected']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseValue(value, fallback) {
  return value == null ? fallback : JSON.parse(value);
}

function validateState(key, value) {
  const expectedArray = key === 'up_leave_requests' || key === 'up_permissions';
  if (expectedArray ? !Array.isArray(value) : !isRecord(value)) {
    throw E.validation({ value: 'The shared workforce data has an invalid shape.' });
  }
  if (JSON.stringify(value).length > 90_000) {
    throw E.badRequest('The shared workforce data is too large.');
  }
  return value;
}

function cleanCalendar(value) {
  if (!isRecord(value) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.month || '') || !isRecord(value.map)) {
    throw E.validation({ value: 'The leave calendar is invalid.' });
  }
  const map = {};
  for (const [id, days] of Object.entries(value.map)) {
    if (!Array.isArray(days) || days.some((day) => !Number.isInteger(day) || day < 1 || day > 31)) {
      throw E.validation({ value: 'The leave calendar contains an invalid day.' });
    }
    map[id] = [...new Set(days)].sort((a, b) => a - b);
  }
  const shifts = {};
  if (isRecord(value.shifts)) {
    for (const [key, shift] of Object.entries(value.shifts)) {
      const split = key.lastIndexOf(':');
      const id = key.slice(0, split);
      const day = Number(key.slice(split + 1));
      if (split > 0 && SHIFT_KEYS.has(shift) && map[id]?.includes(day)) shifts[key] = shift;
    }
  }
  const at = {};
  if (isRecord(value.at)) {
    for (const [key, time] of Object.entries(value.at)) {
      const split = key.lastIndexOf(':');
      const id = key.slice(0, split);
      const day = Number(key.slice(split + 1));
      if (split > 0 && typeof time === 'string' && map[id]?.includes(day)) at[key] = time;
    }
  }
  return { month: value.month, map, shifts, at };
}

function filterCalendar(value, ids) {
  if (!isRecord(value) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.month || '')) return null;
  const cleaned = cleanCalendar({ ...value, map: isRecord(value.map) ? value.map : {} });
  const map = Object.fromEntries(Object.entries(cleaned.map).filter(([id]) => ids.has(id)));
  const belongs = (key) => ids.has(key.slice(0, key.lastIndexOf(':')));
  return {
    month: cleaned.month,
    map,
    shifts: Object.fromEntries(Object.entries(cleaned.shifts).filter(([key]) => belongs(key))),
    at: Object.fromEntries(Object.entries(cleaned.at).filter(([key]) => belongs(key))),
  };
}

function filterState(key, value, scope) {
  if (key === 'up_leaves') return filterCalendar(value, scope.agentIds);
  if (key === 'up_leaves_hist') {
    if (!isRecord(value)) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([month, record]) => {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
      const filtered = filterCalendar(record, scope.agentIds);
      return filtered ? [[month, filtered]] : [];
    }));
  }
  if (key === 'up_leave_requests' || key === 'up_permissions') {
    return Array.isArray(value) ? value.filter((row) => row && scope.agentIds.has(String(row.ownerId))) : [];
  }
  if (key === 'up_leave_limit') {
    const source = isRecord(value) ? value : {};
    return Object.fromEntries(Object.entries(source).filter(([team]) => scope.teamIds.has(team)));
  }
  if (key === 'up_leave_closed') {
    const source = isRecord(value) && isRecord(value.teams) ? value : { month: '', teams: {} };
    return {
      month: source.month,
      teams: Object.fromEntries(Object.entries(source.teams).filter(([team]) => scope.teamIds.has(team))),
    };
  }
  if (key === 'up_archive') {
    const source = isRecord(value) ? value : {};
    return Object.fromEntries(['permissions', 'leaveRequests'].flatMap((kind) => {
      const items = source[kind];
      return Array.isArray(items) ? [[kind, items.filter((item) => item?.data && scope.ids.has(String(item.data.ownerId)))]] : [];
    }));
  }
  return value;
}

function ownerId(row) {
  return row && typeof row.ownerId === 'string' ? row.ownerId : '';
}

function canManagerChange(oldRow, nextRow, user) {
  const allowed = new Set(['status', 'decidedBy', 'decidedByName', 'decidedAt']);
  const oldRest = Object.fromEntries(Object.entries(oldRow).filter(([key]) => !allowed.has(key)));
  const nextRest = Object.fromEntries(Object.entries(nextRow).filter(([key]) => !allowed.has(key)));
  return JSON.stringify(oldRest) === JSON.stringify(nextRest)
    && oldRow.status === 'pending'
    && STATUS_KEYS.has(nextRow.status)
    && nextRow.status !== 'pending'
    && typeof nextRow.decidedAt === 'string'
    && nextRow.decidedBy === user.id;
}

function isIsoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validNewRow(key, row, scope, user, existing) {
  if (!row || typeof row.id !== 'string' || !row.id || !ownerId(row) || !isIsoDate(row.createdAt)) return false;
  if (key === 'up_leave_requests') {
    const date = `${row.month}-${String(row.day).padStart(2, '0')}`;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month || '') || !Number.isInteger(row.day) || row.day < 1 || row.day > 31
        || !validDate(date) || !SHIFT_KEYS.has(row.shift)
        || !STATUS_KEYS.has(row.status) || !scope.agentIds.has(row.ownerId)) return false;
    if (user.role !== 'Agent' && !isAdmin(user)) return false;
    if (user.role === 'Agent' && (row.status !== 'pending' || row.ownerId !== String(user.id))) return false;
    return !existing.some((item) => item.ownerId === row.ownerId && item.month === row.month
      && item.day === row.day && ['pending', 'approved'].includes(item.status))
      || (isAdmin(user) && !['pending', 'approved'].includes(row.status));
  }
  if (key === 'up_permissions') {
    const validBase = [30, 120].includes(row.minutes) && ['start', 'middle', 'end'].includes(row.when)
      && SHIFT_KEYS.has(row.shift) && validDate(row.date);
    if (!validBase) return false;
    const agentRequest = user.role === 'Agent' && row.ownerId === String(user.id) && row.status === 'pending'
      && scope.agentIds.has(row.ownerId);
    const managerGrant = isManager(user) && scope.agentIds.has(row.ownerId) && row.openedByManager === true
      && row.status === 'approved' && row.decidedBy === user.id && isIsoDate(row.decidedAt);
    if (!agentRequest && !managerGrant && !(isAdmin(user) && scope.agentIds.has(row.ownerId))) return false;
    if (managerGrant || isAdmin(user)) return true;
    if (existing.some((item) => item.ownerId === row.ownerId && item.status === 'pending')) return false;
    const used = existing.filter((item) => item.ownerId === row.ownerId && item.minutes === row.minutes
      && item.status !== 'rejected' && String(item.createdAt).slice(0, 7) === row.createdAt.slice(0, 7)).length;
    return used < (row.minutes === 30 ? 3 : 1);
  }
  return false;
}

function mergeRows(key, current, incoming, scope, user) {
  const ownerIds = scope.agentIds;
  const oldRows = Array.isArray(current) ? current : [];
  const newRows = Array.isArray(incoming) ? incoming : [];
  const oldById = new Map(oldRows.filter((row) => row && typeof row.id === 'string').map((row) => [row.id, row]));
  const newById = new Map(newRows.filter((row) => row && typeof row.id === 'string').map((row) => [row.id, row]));
  const merged = oldRows.filter((row) => !ownerIds.has(ownerId(row)));

  for (const [id, oldRow] of oldById) {
    if (!ownerIds.has(ownerId(oldRow))) continue;
    const proposed = newById.get(id);
    if (!proposed) {
      const employeeCancels = user.role === 'Agent' && ownerId(oldRow) === user.id && oldRow.status === 'pending';
      const managerDeletesPermission = isManager(user) && key === 'up_permissions';
      if (!isAdmin(user) && !employeeCancels && !managerDeletesPermission) merged.push(oldRow);
      continue;
    }
    if (JSON.stringify(oldRow) === JSON.stringify(proposed) || isAdmin(user)) {
      merged.push(proposed);
    } else if (isManager(user) && canManagerChange(oldRow, proposed, user)) {
      merged.push(proposed);
    } else {
      merged.push(oldRow);
    }
  }

  for (const [id, row] of newById) {
    if (oldById.has(id) || !ownerIds.has(ownerId(row))) continue;
    const employeeRequest = user.role === 'Agent'
      && ownerId(row) === user.id
      && row.status === 'pending';
    const managerGrant = isManager(user)
      && key === 'up_permissions'
      && scope.agentIds.has(ownerId(row))
      && row.openedByManager === true
      && row.status === 'approved'
      && row.decidedBy === user.id;
    if (isAdmin(user) || employeeRequest || managerGrant) {
      if (!validNewRow(key, row, scope, user, [...oldRows, ...merged])) {
        throw E.validation({ value: 'A new workforce request does not meet the current rules.' });
      }
      merged.push(row);
    }
  }
  return merged;
}

function mergeScopedObject(key, current, incoming, scope, user) {
  if (key === 'up_leaves') {
    const oldValue = isRecord(current) ? current : { month: incoming.month, map: {}, shifts: {}, at: {} };
    const nextValue = cleanCalendar(incoming);
    if (oldValue.month !== nextValue.month) {
      return filterCalendar(nextValue, scope.agentIds);
    }
    const oldFiltered = filterCalendar(oldValue, scope.agentIds) || { month: nextValue.month, map: {}, shifts: {}, at: {} };
    const map = { ...oldValue.map };
    for (const id of scope.agentIds) {
      if (Object.prototype.hasOwnProperty.call(nextValue.map, id)) map[id] = nextValue.map[id];
      else delete map[id];
    }
    const mergeByOwner = (oldItems, newItems) => {
      const result = Object.fromEntries(Object.entries(oldItems || {}).filter(([k]) => !scope.ids.has(k.slice(0, k.lastIndexOf(':')))));
      for (const [k, v] of Object.entries(newItems || {})) {
        if (scope.ids.has(k.slice(0, k.lastIndexOf(':')))) result[k] = v;
      }
      return result;
    };
    return {
      month: nextValue.month,
      map: { ...map, ...Object.fromEntries(Object.entries(oldFiltered.map).filter(([id]) => !scope.ids.has(id))) },
      shifts: mergeByOwner(oldValue.shifts, nextValue.shifts),
      at: mergeByOwner(oldValue.at, nextValue.at),
    };
  }
  if (key === 'up_leaves_hist') {
    const oldValue = isRecord(current) ? current : {};
    const nextValue = isRecord(incoming) ? incoming : {};
    const result = { ...oldValue };
    for (const [month, record] of Object.entries(nextValue)) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) continue;
      const nextCalendar = cleanCalendar(record);
      const oldCalendar = result[month] || { month, map: {}, shifts: {}, at: {} };
      const oldScoped = filterCalendar(oldCalendar, scope.agentIds) || { month, map: {}, shifts: {}, at: {} };
      const merged = mergeScopedObject('up_leaves', oldScoped, nextCalendar, scope, user);
      result[month] = {
        ...merged,
        map: {
          ...Object.fromEntries(Object.entries(oldCalendar.map || {}).filter(([id]) => !scope.agentIds.has(id))),
          ...merged.map,
        },
      };
    }
    return result;
  }
  if (key === 'up_leave_limit') {
    const result = { ...(isRecord(current) ? current : {}) };
    for (const team of scope.teamIds) {
      if (Object.prototype.hasOwnProperty.call(incoming, team)) result[team] = incoming[team];
      else delete result[team];
    }
    return result;
  }
  if (key === 'up_leave_closed') {
    const oldValue = isRecord(current) ? current : { month: incoming.month, teams: {} };
    const nextTeams = isRecord(incoming.teams) ? incoming.teams : {};
    const teams = { ...(isRecord(oldValue.teams) ? oldValue.teams : {}) };
    for (const team of scope.teamIds) {
      if (Object.prototype.hasOwnProperty.call(nextTeams, team)) teams[team] = nextTeams[team];
      else delete teams[team];
    }
    return { month: incoming.month || oldValue.month, teams };
  }
  if (key === 'up_archive') {
    const oldValue = isRecord(current) ? current : {};
    const nextValue = isRecord(incoming) ? incoming : {};
    const result = { ...oldValue };
    for (const kind of ['permissions', 'leaveRequests']) {
      const oldItems = Array.isArray(oldValue[kind]) ? oldValue[kind] : [];
      const nextItems = Array.isArray(nextValue[kind]) ? nextValue[kind] : [];
      const kept = oldItems.filter((item) => !scope.ids.has(String(item?.data?.ownerId || '')));
      const scoped = nextItems.filter((item) => item?.data && scope.ids.has(String(item.data.ownerId)));
      const seen = new Set(kept.map((item) => `${item?.data?.id || ''}:${item?.archivedAt || ''}`));
      scoped.forEach((item) => {
        const key = `${item.data.id || ''}:${item.archivedAt || ''}`;
        if (!seen.has(key)) { kept.push(item); seen.add(key); }
      });
      result[kind] = kept;
    }
    return result;
  }
  return incoming;
}

async function getScope(db, user) {
  if (isAdmin(user)) {
    const users = await Q.all(db, 'SELECT id FROM users');
    const agents = await Q.all(db, "SELECT id FROM users WHERE role = 'Agent'");
    const teams = await Q.all(db, 'SELECT id FROM teams');
    const hasUnassigned = await Q.get(db, 'SELECT 1 AS yes FROM users WHERE team_id IS NULL LIMIT 1');
    return {
      ids: new Set(users.map((row) => String(row.id))),
      agentIds: new Set(agents.map((row) => String(row.id))),
      teamIds: new Set([...teams.map((row) => String(row.id)), ...(hasUnassigned ? [''] : [])]),
    };
  }
  const teamKey = user.team_id == null ? '' : String(user.team_id);
  const ids = new Set([String(user.id)]);
  const agentIds = new Set();
  if (isManager(user)) {
    const agents = await Q.all(db, "SELECT id FROM users WHERE role = 'Agent' AND team_id IS ?", user.team_id ?? null);
    agents.forEach((row) => { ids.add(String(row.id)); agentIds.add(String(row.id)); });
  }
  if (user.role === 'Agent') agentIds.add(String(user.id));
  return { ids, agentIds, teamIds: new Set([teamKey]) };
}

async function readLegacyLeaves(db, scope) {
  const rows = await Q.all(db, `SELECT l.id, l.employee_id, CAST(l.date AS TEXT) AS date, l.shift, l.note, l.status,
      l.created_at, l.decided_at, l.source, u.name
    FROM leave_records l LEFT JOIN users u ON u.id = l.employee_id
    ORDER BY l.created_at DESC, l.date DESC`);
  return rows.filter((row) => row.status !== 'cancelled' && scope.agentIds.has(String(row.employee_id))).map((row) => ({
    id: row.id,
    employeeId: row.employee_id,
    name: row.name || row.employee_id,
    date: row.date,
    shift: row.shift || '',
    note: row.note || '',
    status: row.status,
    createdAt: Number(row.created_at) || 0,
    decidedAt: Number(row.decided_at) || 0,
    source: row.source || 'legacy',
  }));
}

function legacyRequests(rows) {
  return rows.map((row) => ({
    id: String(row.id),
    ownerId: String(row.employeeId),
    ownerName: row.name,
    shift: row.shift,
    day: Number(String(row.date).slice(-2)),
    month: String(row.date).slice(0, 7),
    status: row.status,
    createdAt: new Date(row.createdAt).toISOString(),
    decidedBy: null,
    decidedByName: null,
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
    note: row.note,
    source: row.source,
  }));
}

function legacyCalendar(rows, month) {
  const calendar = { month, map: {}, shifts: {}, at: {} };
  rows.filter((row) => row.status === 'approved' && String(row.date).slice(0, 7) === month).forEach((row) => {
    const day = Number(String(row.date).slice(-2));
    if (!Number.isInteger(day) || day < 1 || day > 31) return;
    const id = String(row.employeeId);
    (calendar.map[id] = calendar.map[id] || []).push(day);
    if (SHIFT_KEYS.has(row.shift)) calendar.shifts[`${id}:${day}`] = row.shift;
    if (row.createdAt) calendar.at[`${id}:${day}`] = new Date(row.createdAt).toISOString();
  });
  Object.keys(calendar.map).forEach((id) => {
    calendar.map[id] = [...new Set(calendar.map[id])].sort((a, b) => a - b);
  });
  return calendar;
}

function legacyCalendarHistory(rows) {
  const months = [...new Set(rows.filter((row) => row.status === 'approved').map((row) => String(row.date).slice(0, 7)))];
  return Object.fromEntries(months.map((month) => [month, legacyCalendar(rows, month)]));
}

module.exports = function workforceRoutes({ db }) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/state', async (req, res) => {
    const scope = await getScope(db, req.user);
    const state = {};
    for (const key of STATE_KEYS) {
      const row = await Q.get(db, 'SELECT value FROM settings WHERE key = ?', DB_PREFIX + key);
      if (row) state[key] = filterState(key, parseValue(row.value, null), scope);
    }
    res.json({ state, legacyLeaves: await readLegacyLeaves(db, scope) });
  });

  r.put('/state/:key', async (req, res) => {
    const { key } = req.params;
    if (!STATE_KEYS.has(key)) throw E.notFound('That shared workforce setting does not exist.');
    const value = validateState(key, req.body && req.body.value);
    const managerOnly = !['up_leave_requests', 'up_permissions'].includes(key);
    if (managerOnly && !isManager(req.user)) throw E.forbidden('Only a Manager or Admin can update workforce settings.');
    const scope = await getScope(db, req.user);
    const dbKey = DB_PREFIX + key;
    const now = new Date().toISOString();
    const legacy = ['up_leave_requests', 'up_leaves', 'up_leaves_hist'].includes(key)
      ? await readLegacyLeaves(db, scope)
      : [];
    let saved;

    if (db.kind === 'postgres') {
      saved = await db.transaction(async (tx) => {
        await tx.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING',
          dbKey, '{}', now);
        const row = await tx.get('SELECT value FROM settings WHERE key = ? FOR UPDATE', dbKey);
        let current = parseValue(row.value, null);
        if (current == null) {
          if (key === 'up_leave_requests') current = legacyRequests(legacy);
          else if (key === 'up_leaves') current = legacyCalendar(legacy, value.month);
          else if (key === 'up_leaves_hist') current = legacyCalendarHistory(legacy);
        }
        const next = ['up_leave_requests', 'up_permissions'].includes(key)
          ? mergeRows(key, current, value, scope, req.user)
          : mergeScopedObject(key, current, value, scope, req.user);
        await tx.run('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?', JSON.stringify(next), now, dbKey);
        return filterState(key, next, scope);
      });
    } else {
      saved = db.transaction(() => {
        const row = Q.get(db, 'SELECT value FROM settings WHERE key = ?', dbKey);
        let current = parseValue(row && row.value, null);
        if (current == null) {
          if (key === 'up_leave_requests') current = legacyRequests(legacy);
          else if (key === 'up_leaves') current = legacyCalendar(legacy, value.month);
          else if (key === 'up_leaves_hist') current = legacyCalendarHistory(legacy);
        }
        const next = ['up_leave_requests', 'up_permissions'].includes(key)
          ? mergeRows(key, current, value, scope, req.user)
          : mergeScopedObject(key, current, value, scope, req.user);
        Q.run(db, `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        dbKey, JSON.stringify(next), now);
        return filterState(key, next, scope);
      })();
    }
    res.json({ value: saved });
  });

  return r;
};
