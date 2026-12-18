'use strict';
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/db');

it('restores confirmed account roles while preserving employee and leave data', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-schedule-role-migration-'));
  const file = path.join(directory, 'test.sqlite');
  let db;
  try {
    db = await openDb(file, null);
    const insertUser = db.prepare(`INSERT INTO users
      (id, name, mobile, email, role, joined, password_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '2020-01', 'hash', 'created', 'updated')`);
    insertUser.run('EMP-7023', 'Admin account', '01000007023', 'admin@example.com', 'Manager');
    insertUser.run('EMP-7015', 'Shift manager one', '01000007015', 'shift1@example.com', 'Admin');
    insertUser.run('EMP-7034', 'Shift manager two', '01000007034', 'shift2@example.com', 'Manager');
    insertUser.run('EMP-4444', 'Employee one', '01000004444', 'employee1@example.com', 'Admin');
    insertUser.run('EMP-4445', 'Employee two', '01000004445', 'employee2@example.com', 'Manager');
    db.prepare(`INSERT INTO leave_records
      (id, employee_id, date, status, migrated_at)
      VALUES ('leave-1', 'EMP-4444', '2026-12-20', 'pending', 'migration-test')`).run();
    db.pragma('user_version = 2');
    db.close();
    db = null;

    db = await openDb(file, null);
    const roles = db.prepare('SELECT id, role, role_override FROM users ORDER BY id').all();
    assert.deepEqual(roles, [
      { id: 'EMP-4444', role: 'Agent', role_override: null },
      { id: 'EMP-4445', role: 'Agent', role_override: null },
      { id: 'EMP-7015', role: 'Manager', role_override: 'Shift Manager' },
      { id: 'EMP-7023', role: 'Admin', role_override: null },
      { id: 'EMP-7034', role: 'Manager', role_override: 'Shift Manager' },
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 5);
    assert.deepEqual(db.prepare('SELECT employee_id, status FROM leave_records WHERE id = ?').get('leave-1'),
      { employee_id: 'EMP-4444', status: 'pending' });
    assert.equal(db.prepare('SELECT password_hash FROM users WHERE id = ?').get('EMP-4444').password_hash, 'hash');
  } finally {
    if (db) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
