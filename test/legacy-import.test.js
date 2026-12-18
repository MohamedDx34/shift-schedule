'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { rowsForImport, rowCounts } = require('../scripts/import-legacy');

test('reads legacy teams, accounts and leave records without exposing database rows', async () => {
  const db = await openDb(':memory:');
  try {
    db.prepare('INSERT INTO teams (id, name, created_at) VALUES (?,?,?)').run(1, 'Team A', '2025-01-01');
    db.prepare(`INSERT INTO users
      (id, name, mobile, email, role, branch, joined, team_id, password_hash, active, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'EMP-1000', 'Employee Name', '01012345678', 'employee@example.com', 'Agent',
      'Branch', '2025-01', 1, 'existing-hash', 1, '2025-01-01', '2025-01-01',
    );
    db.prepare(`INSERT INTO leave_records
      (id, employee_id, date, shift, note, status, created_at, decided_at, source, migrated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      'leave-1', 'EMP-1000', '2025-02-01', 'am', '', 'approved', 1, 2, 'legacy', '2025-02-02',
    );

    const rows = rowsForImport(db);
    assert.equal(rows.get('users')[0].active, true);
    assert.deepEqual(
      { teams: rowCounts(rows).teams, users: rowCounts(rows).users, leave_records: rowCounts(rows).leave_records },
      { teams: 1, users: 1, leave_records: 1 },
    );
  } finally {
    db.close();
  }
});

test('refuses legacy leave records that violate the active employee/date constraint', async () => {
  const db = await openDb(':memory:');
  try {
    const insert = db.prepare(`INSERT INTO leave_records
      (id, employee_id, date, shift, note, status, created_at, decided_at, source, migrated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    insert.run('leave-1', 'EMP-1000', '2025-02-01', 'am', '', 'pending', 1, 0, 'legacy', '2025-02-02');
    insert.run('leave-2', 'EMP-1000', '2025-02-01', 'eve', '', 'approved', 1, 2, 'legacy', '2025-02-02');

    assert.throws(() => rowsForImport(db), /duplicate active leave dates/);
  } finally {
    db.close();
  }
});
