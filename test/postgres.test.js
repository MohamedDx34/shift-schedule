'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bind, bindNamed, normalizeSql, parseInt8 } = require('../src/postgres');
const { openDb } = require('../src/db');

test('binds positional parameters without touching quoted question marks', () => {
  assert.deepEqual(bind("SELECT '?' AS literal, value FROM sample WHERE id = ? AND note = '?'", [42]), {
    text: "SELECT '?' AS literal, value FROM sample WHERE id = $1 AND note = '?'",
    values: [42],
  });
});

test('binds named parameters once and preserves quoted at-signs', () => {
  assert.deepEqual(bindNamed("UPDATE users SET name = @name WHERE id = @id OR email = '@id'", [{
    name: 'Employee',
    id: 'EMP-1000',
  }]), {
    text: "UPDATE users SET name = $1 WHERE id = $2 OR email = '@id'",
    values: ['Employee', 'EMP-1000'],
  });
});

test('translates SQLite null equality and case-insensitive ordering for PostgreSQL', () => {
  assert.equal(
    normalizeSql('SELECT id FROM users WHERE team_id IS ? ORDER BY name COLLATE NOCASE'),
    'SELECT id FROM users WHERE team_id IS NOT DISTINCT FROM ? ORDER BY lower(name)',
  );
});

test('parses safe PostgreSQL bigint values without losing larger integer precision', () => {
  assert.equal(parseInt8('9007199254740991'), Number.MAX_SAFE_INTEGER);
  assert.equal(parseInt8('9007199254740992'), '9007199254740992');
});

test('refuses to fall back to SQLite when PostgreSQL is required', async () => {
  await assert.rejects(openDb(':memory:', '', true), /DATABASE_URL is required/);
});
