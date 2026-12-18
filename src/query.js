'use strict';

const get = (db, sql, ...params) => db.kind === 'postgres'
  ? db.get(sql, ...params)
  : db.prepare(sql).get(...params);

const all = (db, sql, ...params) => db.kind === 'postgres'
  ? db.all(sql, ...params)
  : db.prepare(sql).all(...params);

const run = (db, sql, ...params) => db.kind === 'postgres'
  ? db.run(sql, ...params)
  : db.prepare(sql).run(...params);

const isConstraintError = (error) =>
  String(error && error.code || '').startsWith('SQLITE_CONSTRAINT') ||
  ['23505', '23503', '23514'].includes(String(error && error.code));

module.exports = { get, all, run, isConstraintError };
