'use strict';
const express = require('express');
const { E } = require('../errors');
const { requireAuth } = require('../middleware');
const { isAdmin, isManager, isShiftManager } = require('../util');
const Q = require('../query');

const STATE_KEYS = new Set([
  'up_leaves',
  'up_leaves_hist',
  'up_leave_requests',
  'up_swaps',
  'up_leave_limit',
  'up_leave_closed',
  'up_permissions',
  'up_archive',
  'up_notes',
  'up_errors',
  'up_err_categories',
  'up_err_seq',
  'up_evaluations',
  'up_kpi_template',
]);
const REVIEW_KEYS = new Set(['up_notes', 'up_errors', 'up_err_categories', 'up_err_seq', 'up_evaluations', 'up_kpi_template']);
const ERROR_KEYS = new Set(['up_errors', 'up_err_categories', 'up_err_seq']);
const DB_PREFIX = 'shared:';
const SHIFT_KEYS = new Set(['am', 'mid', 'eve', 'night']);
const SWAP_SHIFT_KEYS = new Set(['am', 'mid', 'night']);
const STATUS_KEYS = new Set(['pending', 'approved', 'rejected']);
const LEAVE_DECISION_USER_ID = '7023';

function canDecideLeaveRequests(user) {
  return !!user && String(user.id).replace(/^EMP-/i, '') === LEAVE_DECISION_USER_ID;
}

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
  const expectedArray = ['up_leave_requests', 'up_swaps', 'up_permissions', 'up_notes', 'up_errors', 'up_err_categories'].includes(key);
  const expectedNumber = key === 'up_err_seq';
  if (expectedArray ? !Array.isArray(value) : !isRecord(value)) {
    if (expectedNumber && Number.isSafeInteger(value) && value >= 0) return value;
    throw E.validation({ value: 'The shared workforce data has an invalid shape.' });
  }
  if (expectedNumber && (!Number.isSafeInteger(value) || value < 0)) {
    throw E.validation({ value: 'The shared workforce data has an invalid shape.' });
  }
  if (JSON.stringify(value).length > (REVIEW_KEYS.has(key) ? 1_500_000 : 90_000)) {
    throw E.badRequest('The shared workforce data is too large.');
  }
  if (key === 'up_notes' && value.some((row) => !row || typeof row.id !== 'string'
      || typeof row.fromId !== 'string' || typeof row.toId !== 'string' || typeof row.text !== 'string' || row.text.length > 4000)) {
    throw E.validation({ value: 'A shared note has an invalid shape.' });
  }
  if (key === 'up_errors' && value.some((row) => !row || typeof row.id !== 'string'
      || typeof row.agentId !== 'string' || typeof row.note !== 'string')) {
    throw E.validation({ value: 'A mistake record has an invalid shape.' });
  }
  if (key === 'up_err_categories' && value.some((category) => typeof category !== 'string' || !category.trim() || category.length > 30)) {
    throw E.validation({ value: 'A mistake category has an invalid shape.' });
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

function filterState(key, value, scope, user) {
  if (key === 'up_notes') {
    const rows = Array.isArray(value) ? value : [];
    if (isAdmin(user) || isShiftManager(user)) return rows;
    return rows.filter((row) => row && (row.fromId === user.id || row.toId === user.id
      || (row.toId === '*all*' && Array.isArray(row.toIds) && row.toIds.includes(user.id))));
  }
  if (key === 'up_errors') {
    const rows = Array.isArray(value) ? value.filter((row) => row && scope.agentIds.has(String(row.agentId))) : [];
    return user.role === 'Agent'
      ? rows.map(({ byId, byName, ...row }) => row)
      : rows;
  }
  if (key === 'up_err_categories') return isManager(user) || isShiftManager(user) ? value : [];
  if (key === 'up_err_seq') return isManager(user) || isShiftManager(user) ? value : 0;
  if (key === 'up_evaluations') {
    if (!isRecord(value)) return {};
    const result = {};
    for (const [month, evaluations] of Object.entries(value)) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !isRecord(evaluations)) continue;
      const visible = Object.fromEntries(Object.entries(evaluations).filter(([id, record]) => {
        if (!scope.agentIds.has(id) || !isRecord(record)) return false;
        return user.role !== 'Agent' || (id === user.id && isRecord(record.sent));
      }));
      if (user.role === 'Agent') {
        Object.keys(visible).forEach((id) => {
          const record = { ...visible[id] };
          delete record.updatedById;
          delete record.updatedByName;
          if (isRecord(record.sent)) {
            record.sent = { ...record.sent };
            delete record.sent.byId;
            delete record.sent.byName;
          }
          visible[id] = record;
        });
      }
      if (Object.keys(visible).length) result[month] = visible;
    }
    return result;
  }
  if (key === 'up_leaves') return filterCalendar(value, scope.agentIds);
  if (key === 'up_leaves_hist') {
    if (!isRecord(value)) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([month, record]) => {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
      const filtered = filterCalendar(record, scope.agentIds);
      return filtered ? [[month, filtered]] : [];
    }));
  }
  if (key === 'up_swaps') {
    return Array.isArray(value) ? value.filter((row) => row && [row.ownerId, row.aId, row.bId]
      .some((id) => scope.agentIds.has(String(id)))) : [];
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

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isIdArray(value) {
  return Array.isArray(value) && value.every((row) => row && typeof row === 'object'
    && !Array.isArray(row) && typeof row.id === 'string');
}

function mergeThreeWay(base, incoming, current) {
  if (sameValue(incoming, base)) return current;
  if (sameValue(current, base)) return incoming;
  if (isIdArray(base) && isIdArray(incoming) && isIdArray(current)) {
    const baseById = new Map(base.map((row) => [row.id, row]));
    const nextById = new Map(incoming.map((row) => [row.id, row]));
    const currentById = new Map(current.map((row) => [row.id, row]));
    for (const [id, oldRow] of baseById) {
      const nextRow = nextById.get(id);
      const currentRow = currentById.get(id);
      if (!nextRow) {
        if (currentRow && sameValue(currentRow, oldRow)) currentById.delete(id);
      } else if (currentRow) {
        currentById.set(id, mergeThreeWay(oldRow, nextRow, currentRow));
      }
    }
    for (const [id, nextRow] of nextById) {
      if (!baseById.has(id) && !currentById.has(id)) currentById.set(id, nextRow);
    }
    return [...currentById.values()];
  }
  if (isRecord(base) && isRecord(incoming) && isRecord(current)) {
    const result = { ...current };
    const keys = new Set([...Object.keys(base), ...Object.keys(incoming)]);
    for (const key of keys) {
      const inBase = Object.prototype.hasOwnProperty.call(base, key);
      const inNext = Object.prototype.hasOwnProperty.call(incoming, key);
      const inCurrent = Object.prototype.hasOwnProperty.call(current, key);
      if (!inNext) {
        if (inBase && inCurrent && sameValue(current[key], base[key])) delete result[key];
      } else if (!inBase) {
        if (!inCurrent) result[key] = incoming[key];
        else result[key] = mergeThreeWay(undefined, incoming[key], current[key]);
      } else if (inCurrent) {
        result[key] = mergeThreeWay(base[key], incoming[key], current[key]);
      }
    }
    return result;
  }
  return current;
}

function noteIsVisible(row, user) {
  return row.fromId === user.id || row.toId === user.id
    || (row.toId === '*all*' && Array.isArray(row.toIds) && row.toIds.includes(user.id));
}

function noteCanAddress(row, scope, user) {
  if (row.toId === '*all*') {
    return (isManager(user) || isShiftManager(user))
      && Array.isArray(row.toIds) && row.toIds.length > 0
      && row.toIds.every((id) => scope.agentIds.has(String(id)));
  }
  if (row.toId === user.id || user.role === 'Agent') return true;
  return isAdmin(user) || isShiftManager(user)
    ? scope.ids.has(String(row.toId))
    : scope.agentIds.has(String(row.toId)) || row.toId === user.primary_admin_id;
}

function mergeNotes(current, base, incoming, scope, user) {
  const result = new Map((Array.isArray(current) ? current : []).map((row) => [row.id, row]));
  const baseById = new Map((Array.isArray(base) ? base : []).map((row) => [row.id, row]));
  const nextById = new Map((Array.isArray(incoming) ? incoming : []).map((row) => [row.id, row]));

  for (const [id, oldRow] of baseById) {
    const stored = result.get(id);
    if (!stored) continue;
    const next = nextById.get(id);
    if (!next) {
      if ((isAdmin(user) || isShiftManager(user) || oldRow.fromId === user.id) && sameValue(stored, oldRow)) result.delete(id);
      continue;
    }
    if (isAdmin(user) || isShiftManager(user) || stored.fromId === user.id) {
      result.set(id, mergeThreeWay(oldRow, next, stored));
      continue;
    }
    if (!noteIsVisible(stored, user)) throw E.forbidden('You cannot update this note.');
    const updated = { ...stored };
    if (oldRow.read !== next.read && stored.read === oldRow.read && stored.toId === user.id) updated.read = next.read;
    for (const field of ['readBy', 'verifiedBy']) {
      const oldMap = isRecord(oldRow[field]) ? oldRow[field] : {};
      const nextMap = isRecord(next[field]) ? next[field] : {};
      const storedMap = isRecord(stored[field]) ? stored[field] : {};
      if (JSON.stringify(oldMap[user.id]) !== JSON.stringify(nextMap[user.id])
          && JSON.stringify(storedMap[user.id]) === JSON.stringify(oldMap[user.id])) {
        updated[field] = { ...storedMap };
        if (Object.prototype.hasOwnProperty.call(nextMap, user.id)) updated[field][user.id] = nextMap[user.id];
        else delete updated[field][user.id];
      }
    }
    result.set(id, updated);
  }

  for (const [id, row] of nextById) {
    if (baseById.has(id)) continue;
    if (result.has(id)) continue;
    if (row.fromId !== user.id || !noteCanAddress(row, scope, user)) {
      throw E.forbidden('You can only add notes from your account to permitted recipients.');
    }
    result.set(id, row);
  }
  return [...result.values()];
}

function filterScopedEvaluations(value, agentIds) {
  const result = {};
  if (!isRecord(value)) return result;
  for (const [month, records] of Object.entries(value)) {
    if (!isRecord(records)) continue;
    const scoped = Object.fromEntries(Object.entries(records).filter(([id]) => agentIds.has(id)));
    if (Object.keys(scoped).length) result[month] = scoped;
  }
  return result;
}

function mergeReviewState(key, current, base, incoming, scope, user) {
  if (key === 'up_notes') return mergeNotes(current, base, incoming, scope, user);
  if (key === 'up_err_seq') return Math.max(Number(current) || 0, Number(incoming) || 0);
  if (key === 'up_errors') {
    return mergeThreeWay(
      (Array.isArray(base) ? base : []).filter((row) => scope.agentIds.has(String(row.agentId))),
      (Array.isArray(incoming) ? incoming : []).filter((row) => scope.agentIds.has(String(row.agentId))),
      current,
    );
  }
  if (key === 'up_evaluations') {
    return mergeThreeWay(filterScopedEvaluations(base, scope.agentIds),
      filterScopedEvaluations(incoming, scope.agentIds), current);
  }
  return mergeThreeWay(base, incoming, current);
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
  if (key === 'up_swaps') {
    const targetId = typeof row.bId === 'string' ? row.bId : null;
    const swapAgentIds = scope.swapAgentIds || scope.agentIds;
    const valid = typeof row.aId === 'string' && targetId !== null && (!targetId || row.aId !== targetId)
      && row.aId === row.ownerId
      && row.byId === row.ownerId && typeof row.date === 'string' && validDate(row.date)
      && SWAP_SHIFT_KEYS.has(row.aShift) && SWAP_SHIFT_KEYS.has(row.bShift)
      && STATUS_KEYS.has(row.status) && scope.agentIds.has(row.aId)
      && (!targetId || swapAgentIds.has(targetId));
    if (!valid || user.role !== 'Agent' || row.ownerId !== String(user.id) || row.status !== 'pending') return false;
    const participants = [row.aId, targetId].filter(Boolean);
    return !existing.some((item) => item.status === 'pending' && item.date === row.date
      && [item.aId, item.bId].some((id) => id && participants.includes(id)));
  }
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
    if (JSON.stringify(oldRow) === JSON.stringify(proposed)) {
      merged.push(proposed);
    } else if (key === 'up_leave_requests' && oldRow.status === 'pending'
        && proposed.status !== 'pending') {
      // Leave decisions are intentionally reserved for the designated account,
      // even when another user has the Admin role.
      if (canDecideLeaveRequests(user) && canManagerChange(oldRow, proposed, user)) merged.push(proposed);
      else merged.push(oldRow);
    } else if (isAdmin(user)) {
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
  if (isAdmin(user) || isShiftManager(user)) {
    const users = await Q.all(db, 'SELECT id FROM users');
    const agents = await Q.all(db, "SELECT id FROM users WHERE role = 'Agent'");
    const teams = await Q.all(db, 'SELECT id FROM teams');
    const hasUnassigned = await Q.get(db, 'SELECT 1 AS yes FROM users WHERE team_id IS NULL LIMIT 1');
    return {
      ids: new Set(users.map((row) => String(row.id))),
      agentIds: new Set(agents.map((row) => String(row.id))),
      swapAgentIds: new Set(agents.map((row) => String(row.id))),
      teamIds: new Set([...teams.map((row) => String(row.id)), ...(hasUnassigned ? [''] : [])]),
    };
  }
  const teamKey = user.team_id == null ? '' : String(user.team_id);
  const ids = new Set([String(user.id)]);
  const agentIds = new Set();
  const swapAgentIds = new Set();
  if (isManager(user)) {
    const agents = await Q.all(db, "SELECT id FROM users WHERE role = 'Agent' AND team_id IS ?", user.team_id ?? null);
    agents.forEach((row) => { ids.add(String(row.id)); agentIds.add(String(row.id)); swapAgentIds.add(String(row.id)); });
  }
  if (user.role === 'Agent') {
    agentIds.add(String(user.id));
    const teammates = await Q.all(db, "SELECT id FROM users WHERE role = 'Agent' AND team_id IS ?", user.team_id ?? null);
    teammates.forEach((row) => swapAgentIds.add(String(row.id)));
  }
  return { ids, agentIds, swapAgentIds, teamIds: new Set([teamKey]) };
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
      if (row) state[key] = filterState(key, parseValue(row.value, null), scope, req.user);
    }
    res.json({ state, legacyLeaves: await readLegacyLeaves(db, scope) });
  });

  r.put('/state/:key', async (req, res) => {
    const { key } = req.params;
    if (!STATE_KEYS.has(key)) throw E.notFound('That shared workforce setting does not exist.');
    const value = validateState(key, req.body && req.body.value);
    if (REVIEW_KEYS.has(key)) {
      const allowed = key === 'up_notes' || (ERROR_KEYS.has(key) && (isManager(req.user) || isShiftManager(req.user)))
        || (['up_evaluations', 'up_kpi_template'].includes(key) && isManager(req.user));
      if (!allowed) throw E.forbidden('You do not have permission to update this shared record.');
    }
    const managerOnly = !['up_leave_requests', 'up_swaps', 'up_permissions'].includes(key);
    if (!REVIEW_KEYS.has(key) && managerOnly && !isManager(req.user)) throw E.forbidden('Only a Manager or Admin can update workforce settings.');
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
        const base = REVIEW_KEYS.has(key)
          ? (req.body && Object.prototype.hasOwnProperty.call(req.body, 'base') ? validateState(key, req.body.base) : current ?? (Array.isArray(value) ? [] : {}))
          : null;
        const next = REVIEW_KEYS.has(key)
          ? mergeReviewState(key, current ?? (Array.isArray(value) ? [] : {}), base, value, scope, req.user)
          : ['up_leave_requests', 'up_swaps', 'up_permissions'].includes(key)
            ? mergeRows(key, current, value, scope, req.user)
            : mergeScopedObject(key, current, value, scope, req.user);
        await tx.run('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?', JSON.stringify(next), now, dbKey);
        return filterState(key, next, scope, req.user);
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
        const base = REVIEW_KEYS.has(key)
          ? (req.body && Object.prototype.hasOwnProperty.call(req.body, 'base') ? validateState(key, req.body.base) : current ?? (Array.isArray(value) ? [] : {}))
          : null;
        const next = REVIEW_KEYS.has(key)
          ? mergeReviewState(key, current ?? (Array.isArray(value) ? [] : {}), base, value, scope, req.user)
          : ['up_leave_requests', 'up_swaps', 'up_permissions'].includes(key)
            ? mergeRows(key, current, value, scope, req.user)
            : mergeScopedObject(key, current, value, scope, req.user);
        Q.run(db, `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        dbKey, JSON.stringify(next), now);
        return filterState(key, next, scope, req.user);
      })();
    }
    res.json({ value: saved });
  });

  return r;
};
