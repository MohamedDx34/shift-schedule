'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, browser } = require('./helpers');
const { createUser } = require('../src/bootstrap');

describe('restricted Shift Manager role', () => {
  let srv, admin, shiftManager, secondShiftManager, teamA, teamB;

  before(async () => {
    srv = await startServer({
      primaryAdminId: 'EMP-7023',
      admin: { id: 'EMP-7023', name: 'Workspace Owner', email: 'admin@example.com', mobile: '01000000000', password: 'AdminPass1' },
    });
    admin = browser(srv.base);
    await admin.login('EMP-7023', 'AdminPass1');
    teamA = (await admin.post('/api/teams', { name: 'North' })).data.team.id;
    teamB = (await admin.post('/api/teams', { name: 'South' })).data.team.id;
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-7015', name: 'Shift Manager One', mobile: '01000007015', email: 'shift1@example.com',
      password: 'ManagerPass1', role: 'Shift Manager',
    });
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-7034', name: 'Shift Manager Two', mobile: '01000007034', email: 'shift2@example.com',
      password: 'ManagerPass1', role: 'Shift Manager',
    });
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-2001', name: 'North Agent', mobile: '01000002001', email: 'north@example.com',
      password: 'AgentPass1', role: 'Agent', teamId: teamA,
    });
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-2002', name: 'South Agent', mobile: '01000002002', email: 'south@example.com',
      password: 'AgentPass1', role: 'Agent', teamId: teamB,
    });
    shiftManager = browser(srv.base);
    secondShiftManager = browser(srv.base);
    await shiftManager.login('EMP-7015', 'ManagerPass1');
    await secondShiftManager.login('EMP-7034', 'ManagerPass1');
  });

  after(async () => { if (srv) await srv.stop(); });

  it('keeps EMP-7023 as the only full Admin and stores Shift Manager as an override', async () => {
    const stored = srv.db.prepare('SELECT role, role_override FROM users WHERE id = ?').get('EMP-7015');
    assert.deepEqual(stored, { role: 'Manager', role_override: 'Shift Manager' });
    assert.equal((await shiftManager.get('/api/auth/session')).data.user.role, 'Shift Manager');
    assert.equal((await secondShiftManager.get('/api/auth/session')).data.user.role, 'Shift Manager');
    assert.equal((await admin.get('/api/auth/session')).data.user.role, 'Admin');
    await assert.rejects(createUser(srv.db, srv.cfg, {
      id: 'EMP-9999', name: 'Extra Admin', mobile: '01000009999', email: 'extra@example.com',
      password: 'ManagerPass1', role: 'Admin',
    }), /Only EMP-7023 can have the Admin role/);
  });

  it('lets only the Admin grant and revoke the Shift Manager role', async () => {
    const promoted = await admin.patch('/api/users/EMP-2001', { role: 'Shift Manager' });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.data.user.role, 'Shift Manager');
    assert.deepEqual(srv.db.prepare('SELECT role, role_override FROM users WHERE id = ?').get('EMP-2001'),
      { role: 'Manager', role_override: 'Shift Manager' });
    assert.equal((await shiftManager.patch('/api/users/EMP-2002', { role: 'Shift Manager' })).status, 403);

    const demoted = await admin.patch('/api/users/EMP-2001', { role: 'Agent' });
    assert.equal(demoted.status, 200);
    assert.equal(demoted.data.user.role, 'Agent');
  });

  it('allows review work across teams while denying account, leave, and evaluation writes', async () => {
    const evaluations = {
      '2026-12': {
        'EMP-2001': { notes: 'North review', kpiScores: { service: 8 } },
        'EMP-2002': { notes: 'South review', kpiScores: { service: 9 } },
      },
    };
    const errors = [
      { id: 'err-north', agentId: 'EMP-2001', note: 'North issue' },
      { id: 'err-south', agentId: 'EMP-2002', note: 'South issue' },
    ];
    await admin.put('/api/workforce/state/up_evaluations', { value: evaluations });
    await admin.put('/api/workforce/state/up_errors', { value: errors });

    const directory = await shiftManager.get('/api/users/directory');
    assert.equal(directory.status, 200);
    assert.ok(directory.data.items.some((user) => user.id === 'EMP-2001'));
    assert.ok(directory.data.items.some((user) => user.id === 'EMP-2002'));
    assert.equal((await shiftManager.get('/api/users')).status, 403);
    assert.deepEqual((await shiftManager.get('/api/workforce/state')).data.state.up_evaluations, evaluations);
    assert.deepEqual((await shiftManager.get('/api/workforce/state')).data.state.up_errors, errors);

    assert.equal((await shiftManager.put('/api/workforce/state/up_evaluations', { value: evaluations })).status, 403);
    assert.equal((await shiftManager.put('/api/workforce/state/up_kpi_template', { value: {} })).status, 403);
    assert.equal((await shiftManager.put('/api/workforce/state/up_leaves', {
      value: { month: '2026-12', map: {}, shifts: {}, at: {} },
    })).status, 403);
    assert.equal((await shiftManager.patch('/api/users/EMP-2001', { role: 'Manager' })).status, 403);
    assert.equal((await shiftManager.del('/api/users/EMP-2001')).status, 403);
  });

  it('lets Shift Managers add notes and manage mistake records', async () => {
    const note = {
      id: 'note-shift-manager', fromId: 'EMP-7015', fromName: 'Shift Manager One',
      toId: 'EMP-2001', toName: 'North Agent', text: 'Please review this note.',
      createdAt: '2026-12-18T00:00:00.000Z', read: false,
    };
    const savedNote = await shiftManager.put('/api/workforce/state/up_notes', { value: [note] });
    assert.equal(savedNote.status, 200);
    assert.deepEqual(savedNote.data.value, [note]);
    const secondNote = {
      id: 'note-second-manager', fromId: 'EMP-7034', fromName: 'Shift Manager Two',
      toId: 'EMP-2002', toName: 'South Agent', text: 'A second manager note.',
      createdAt: '2026-12-18T00:01:00.000Z', read: false,
    };
    const sharedNotes = await secondShiftManager.put('/api/workforce/state/up_notes', {
      base: [note],
      value: [note, secondNote],
    });
    assert.deepEqual(sharedNotes.data.value.map((row) => row.id), [note.id, secondNote.id]);
    assert.deepEqual((await shiftManager.get('/api/workforce/state')).data.state.up_notes.map((row) => row.id),
      [note.id, secondNote.id]);
    const deletedNote = await shiftManager.put('/api/workforce/state/up_notes', {
      base: [note, secondNote],
      value: [note],
    });
    assert.deepEqual(deletedNote.data.value.map((row) => row.id), [note.id]);

    const currentErrors = (await shiftManager.get('/api/workforce/state')).data.state.up_errors;
    const updatedErrors = await shiftManager.put('/api/workforce/state/up_errors', {
      base: currentErrors,
      value: [...currentErrors, { id: 'err-added', agentId: 'EMP-2002', note: 'Added by Shift Manager' }],
    });
    assert.equal(updatedErrors.status, 200);
    assert.ok(updatedErrors.data.value.some((error) => error.id === 'err-added'));
  });
});
