'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, browser } = require('./helpers');
const { createUser } = require('../src/bootstrap');

describe('shared workforce state', () => {
  let srv, admin, manager, agent, otherManager, otherAgent, teamId, otherTeamId;

  before(async () => {
    srv = await startServer();
    admin = browser(srv.base);
    await admin.login('EMP-9000', 'AdminPass1');
    teamId = (await admin.post('/api/teams', { name: 'North' })).data.team.id;
    otherTeamId = (await admin.post('/api/teams', { name: 'South' })).data.team.id;
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-1002', name: 'North Manager', mobile: '01000001002', email: 'north@example.com',
      password: 'ManagerPass1', role: 'Manager', teamId,
    });
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-1003', name: 'South Manager', mobile: '01000001003', email: 'south@example.com',
      password: 'ManagerPass1', role: 'Manager', teamId: otherTeamId,
    });
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-2001', name: 'North Agent', mobile: '01000002001', email: 'north-agent@example.com',
      password: 'AgentPass1', role: 'Agent', teamId,
    });
    await createUser(srv.db, srv.cfg, {
      id: 'EMP-2002', name: 'South Agent', mobile: '01000002002', email: 'south-agent@example.com',
      password: 'AgentPass1', role: 'Agent', teamId: otherTeamId,
    });
    manager = browser(srv.base);
    otherManager = browser(srv.base);
    agent = browser(srv.base);
    otherAgent = browser(srv.base);
    await manager.login('EMP-1002', 'ManagerPass1');
    await otherManager.login('EMP-1003', 'ManagerPass1');
    await agent.login('EMP-2001', 'AgentPass1');
    await otherAgent.login('EMP-2002', 'AgentPass1');
  });

  after(async () => { if (srv) await srv.stop(); });

  it('requires authentication and scopes state to the signed-in team', async () => {
    const visitor = browser(srv.base);
    assert.equal((await visitor.get('/api/workforce/state')).status, 401);

    await admin.put('/api/workforce/state/up_leave_limit', {
      value: { [teamId]: 2, [otherTeamId]: 4 },
    });
    const visible = await manager.get('/api/workforce/state');
    assert.equal(visible.status, 200);
    assert.deepEqual(visible.data.state.up_leave_limit, { [teamId]: 2 });
  });

  it('allows an employee to create only their own pending request', async () => {
    const response = await agent.put('/api/workforce/state/up_leave_requests', {
      value: [
        { id: 'req-north', ownerId: 'EMP-2001', month: '2026-12', day: 24, shift: 'am', status: 'pending', createdAt: '2026-12-18T00:00:00.000Z' },
        { id: 'req-forged', ownerId: 'EMP-2002', month: '2026-12', day: 25, shift: 'am', status: 'pending', createdAt: '2026-12-18T00:00:00.000Z' },
      ],
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.value.map((row) => row.id), ['req-north']);
    const managerView = await manager.get('/api/workforce/state');
    assert.deepEqual(managerView.data.state.up_leave_requests.map((row) => row.ownerId), ['EMP-2001']);
    const otherTeamView = await otherManager.get('/api/workforce/state');
    assert.deepEqual(otherTeamView.data.state.up_leave_requests, []);
  });

  it('hides review sender identities from employees while retaining them for managers', async () => {
    await manager.put('/api/workforce/state/up_errors', {
      value: [{ id: 'err-north', agentId: 'EMP-2001', byId: 'EMP-1002', byName: 'North Manager', note: 'Late arrival' }],
    });
    await manager.put('/api/workforce/state/up_evaluations', {
      value: {
        '2026-12': {
          'EMP-2001': {
            updatedById: 'EMP-1002',
            updatedByName: 'North Manager',
            sent: { byId: 'EMP-1002', byName: 'North Manager', got: 8, possible: 10 },
          },
        },
      },
    });

    const employeeState = (await agent.get('/api/workforce/state')).data.state;
    assert.equal(employeeState.up_errors[0].note, 'Late arrival');
    assert.equal(Object.hasOwn(employeeState.up_errors[0], 'byId'), false);
    assert.equal(Object.hasOwn(employeeState.up_errors[0], 'byName'), false);
    assert.equal(Object.hasOwn(employeeState.up_evaluations['2026-12']['EMP-2001'], 'updatedById'), false);
    assert.equal(Object.hasOwn(employeeState.up_evaluations['2026-12']['EMP-2001'], 'updatedByName'), false);
    assert.equal(Object.hasOwn(employeeState.up_evaluations['2026-12']['EMP-2001'].sent, 'byId'), false);
    assert.equal(Object.hasOwn(employeeState.up_evaluations['2026-12']['EMP-2001'].sent, 'byName'), false);

    const managerState = (await manager.get('/api/workforce/state')).data.state;
    assert.equal(managerState.up_errors[0].byName, 'North Manager');
    assert.equal(managerState.up_evaluations['2026-12']['EMP-2001'].sent.byName, 'North Manager');
  });

  it('keeps leave decisions reserved for the designated account', async () => {
    await admin.put('/api/workforce/state/up_leaves', {
      value: { month: '2026-12', map: { 'EMP-2001': [20], 'EMP-2002': [21] }, shifts: {}, at: {} },
    });
    const north = await manager.get('/api/workforce/state');
    assert.deepEqual(north.data.state.up_leaves.map, { 'EMP-2001': [20] });
    const saved = await manager.put('/api/workforce/state/up_leaves', {
      value: { month: '2026-12', map: { 'EMP-2001': [20, 22] }, shifts: {}, at: {} },
    });
    assert.deepEqual(saved.data.value.map, { 'EMP-2001': [20, 22] });

    const state = await admin.get('/api/workforce/state');
    assert.deepEqual(state.data.state.up_leaves.map, { 'EMP-2001': [20, 22], 'EMP-2002': [21] });

    const forgedDecision = await manager.put('/api/workforce/state/up_leave_requests', {
      value: [{ id: 'req-north', ownerId: 'EMP-2001', month: '2026-12', day: 24, shift: 'am',
        status: 'approved', createdAt: '2026-12-18T00:00:00.000Z', decidedBy: 'EMP-1003',
        decidedByName: 'South Manager', decidedAt: '2026-12-18T00:01:00.000Z' }],
    });
    assert.equal(forgedDecision.data.value[0].status, 'pending');
    const decision = await manager.put('/api/workforce/state/up_leave_requests', {
      value: [{ id: 'req-north', ownerId: 'EMP-2001', month: '2026-12', day: 24, shift: 'am',
        status: 'approved', createdAt: '2026-12-18T00:00:00.000Z', decidedBy: 'EMP-1002',
        decidedByName: 'North Manager', decidedAt: '2026-12-18T00:01:00.000Z' }],
    });
    assert.equal(decision.data.value[0].status, 'pending');
  });

  it('merges archived requests by their nested owner without losing other teams', async () => {
    const north = { data: { id: 'old-north', ownerId: 'EMP-2001' }, archivedAt: '2026-01-01' };
    const south = { data: { id: 'old-south', ownerId: 'EMP-2002' }, archivedAt: '2026-01-01' };
    await admin.put('/api/workforce/state/up_archive', { value: { permissions: [north, south], leaveRequests: [] } });
    const saved = await manager.put('/api/workforce/state/up_archive', {
      value: { permissions: [{ data: { id: 'new-north', ownerId: 'EMP-2001' }, archivedAt: '2026-02-01' }], leaveRequests: [] },
    });
    assert.deepEqual(saved.data.value.permissions.map((item) => item.data.id), ['new-north']);
    const all = await admin.get('/api/workforce/state');
    assert.deepEqual(all.data.state.up_archive.permissions.map((item) => item.data.id), ['old-south', 'new-north']);
  });

  it('rejects invalid calendar dates in new leave requests', async () => {
    const response = await agent.put('/api/workforce/state/up_leave_requests', {
      value: [{ id: 'bad-date', ownerId: 'EMP-2001', month: '2026-02', day: 31, shift: 'am',
        status: 'pending', createdAt: '2026-02-01T00:00:00.000Z' }],
    });
    assert.equal(response.status, 400);
  });

  it('prevents agents from changing the calendar or team controls', async () => {
    assert.equal((await agent.put('/api/workforce/state/up_leaves', {
      value: { month: '2026-12', map: {}, shifts: {}, at: {} },
    })).status, 403);
    assert.equal((await agent.put('/api/workforce/state/up_leave_limit', { value: {} })).status, 403);
  });

  it('exposes migrated leave records only to their employee team', async () => {
    const now = Date.now();
    srv.db.prepare(`INSERT INTO leave_records
      (id, employee_id, date, shift, note, status, created_at, decided_at, source, migrated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'legacy-north', 'EMP-2001', '2026-12-26', 'am', 'Imported leave', 'approved',
      now, now, 'legacy', new Date().toISOString(),
    );
    const north = await manager.get('/api/workforce/state');
    assert.equal(north.data.legacyLeaves.some((row) => row.id === 'legacy-north'), true);
    srv.db.prepare('DELETE FROM settings WHERE key = ?').run('shared:up_leave_requests');
    const migratedRequests = await manager.put('/api/workforce/state/up_leave_requests', { value: [] });
    const legacyRequest = migratedRequests.data.value.find((row) => row.id === 'legacy-north');
    assert.equal(legacyRequest.month, '2026-12');
    assert.equal(legacyRequest.day, 26);
    assert.equal(legacyRequest.status, 'approved');
    const south = await otherManager.get('/api/workforce/state');
    assert.equal(south.data.legacyLeaves.some((row) => row.id === 'legacy-north'), false);
  });
});
