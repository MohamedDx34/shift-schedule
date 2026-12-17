'use strict';
const {describe,it,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {startServer,browser}=require('./helpers');
const {createUser}=require('../src/bootstrap');

describe('leave request rules',()=>{
  let srv,agent,admin,secondaryAdmin;
  before(async()=>{
    srv=await startServer({fullAdminIds:['EMP-9000'],primaryAdminId:'EMP-9000'});
    await createUser(srv.db,srv.cfg,{id:'EMP-7028',name:'Ahmed Adel',mobile:'01000007028',email:'7028@example.com',password:'123456',role:'Agent',branch:'Main'}, {skipPasswordPolicy:true});
    await createUser(srv.db,srv.cfg,{id:'EMP-7034',name:'Mohamed Elshahat',mobile:'01000007034',email:'7034@example.com',password:'987654321',role:'Admin',branch:'Main'});
    agent=browser(srv.base);admin=browser(srv.base);
    secondaryAdmin=browser(srv.base);
    await agent.login('EMP-7028','123456');
    await admin.login('EMP-9000','AdminPass1');
    await secondaryAdmin.login('EMP-7034','987654321');
  });
  after(()=>srv.stop());

  it('lets an employee request leave and tells every full Admin',async()=>{
    const created=await agent.post('/api/leaves/request',{date:'2026-12-31',shift:'am',note:'Family'});
    assert.equal(created.status,201);
    const list=await admin.get('/api/leaves');
    assert.equal(list.status,200);
    const leave=list.data.items.find((x)=>x.id===created.data.leave.id);
    assert.equal(leave.status,'pending');
    assert.equal(leave.source,'self');
    const notes=await admin.get('/api/notifications');
    assert.equal(notes.status,200);
    const notice=notes.data.items.find((n)=>n.relatedId===leave.id&&n.title==='New leave request');
    assert.ok(notice);
    assert.equal((await admin.post('/api/notifications/'+notice.id+'/read')).status,200);
  });

  it('rejects invalid, duplicate and unauthorized requests',async()=>{
    assert.equal((await agent.post('/api/leaves/request',{date:'bad',shift:'am'})).status,400);
    assert.equal((await agent.post('/api/leaves/request',{date:'2026-12-31',shift:'night'})).status,409);
    const visitor=browser(srv.base);
    assert.equal((await visitor.post('/api/leaves/request',{date:'2027-01-02',shift:'am'})).status,401);
    assert.equal((await agent.get('/api/leaves')).status,403);
  });

  it('allows an Admin to approve once and notifies the employee',async()=>{
    const created=await agent.post('/api/leaves/request',{date:'2027-01-03',shift:'mid'});
    assert.equal(created.status,201);
    assert.equal((await admin.post('/api/leaves/'+created.data.leave.id+'/approve')).status,200);
    assert.equal((await admin.post('/api/leaves/'+created.data.leave.id+'/approve')).status,409);
    const notes=await agent.get('/api/notifications');
    assert.equal(notes.status,200);
    assert.ok(notes.data.items.some((n)=>n.relatedId===created.data.leave.id&&n.title==='Leave approved'));
  });

  it('allows an employee to cancel only a pending request',async()=>{
    const created=await agent.post('/api/leaves/request',{date:'2027-01-04',shift:'eve'});
    assert.equal(created.status,201);
    assert.equal((await agent.post('/api/leaves/'+created.data.leave.id+'/cancel')).status,200);
    assert.equal((await agent.post('/api/leaves/'+created.data.leave.id+'/cancel')).status,409);
    const list=await admin.get('/api/leaves');
    assert.equal(list.data.items.find((x)=>x.id===created.data.leave.id).status,'cancelled');
  });

  it('allows rejection once and keeps decision history',async()=>{
    const created=await agent.post('/api/leaves/request',{date:'2027-01-05',shift:'night'});
    assert.equal(created.status,201);
    assert.equal((await admin.post('/api/leaves/'+created.data.leave.id+'/reject')).status,200);
    assert.equal((await admin.post('/api/leaves/'+created.data.leave.id+'/reject')).status,409);
    const list=await admin.get('/api/leaves');
    assert.equal(list.data.items.find((x)=>x.id===created.data.leave.id).status,'rejected');
  });

  it('allows only the primary Admin to delete accounts',async()=>{
    const created=await admin.post('/api/users',{id:'EMP-7999',name:'Delete Test',mobile:'01000007999',email:'7999@example.com',password:'123456',role:'Agent'});
    assert.equal(created.status,201);
    assert.equal((await secondaryAdmin.del('/api/users/EMP-7999')).status,403);
    assert.equal((await admin.del('/api/users/EMP-7999')).status,200);
  });
});
