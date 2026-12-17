'use strict';
const express=require('express');
const {requireFullAdmin}=require('../middleware');
const {audit}=require('../audit');
const {nowISO}=require('../util');

module.exports=function legacyRoutes({db,cfg}){
  const r=express.Router();
  r.get('/leaves',requireFullAdmin(cfg),(req,res)=>{
    const rows=db.prepare(`SELECT r.*, d.status AS status, d.decided_at
      FROM legacy_requests r LEFT JOIN legacy_decisions d ON d.id=r.id
      ORDER BY r.date DESC, r.code ASC`).all();
    res.json({items:rows.map(function(x){
      const emp=db.prepare('SELECT name FROM legacy_employees WHERE code=?').get(x.code);
      return {id:x.id,code:x.code,name:emp?emp.name:x.code,date:x.date,note:x.note,status:x.status||'pending',decidedAt:x.decided_at||0,createdAt:x.created_at};
    }),total:rows.length});
  });
  r.post('/leaves/:id/approve',requireFullAdmin(cfg),(req,res)=>{
    const q=db.prepare('SELECT * FROM legacy_requests WHERE id=?').get(req.params.id);
    if(!q)return res.status(404).json({error:{code:'not_found',message:'Leave request no longer exists.'}});
    const at=Date.now();
    db.prepare('INSERT INTO legacy_decisions(id,status,decided_at,migrated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,decided_at=excluded.decided_at,migrated_at=excluded.migrated_at').run(q.id,'approved',at,new Date().toISOString());
    audit(db,req,'Leave approved',`${q.code} · ${q.date}`);
    res.json({ok:true,status:'approved'});
  });
  r.post('/leaves/:id/reject',requireFullAdmin(cfg),(req,res)=>{
    const q=db.prepare('SELECT * FROM legacy_requests WHERE id=?').get(req.params.id);
    if(!q)return res.status(404).json({error:{code:'not_found',message:'Leave request no longer exists.'}});
    db.prepare('DELETE FROM legacy_decisions WHERE id=?').run(q.id);
    db.prepare('DELETE FROM legacy_requests WHERE id=?').run(q.id);
    audit(db,req,'Leave rejected',`${q.code} · ${q.date}`);
    res.json({ok:true,status:'rejected'});
  });
  r.get('/schedule',requireFullAdmin(cfg),(req,res)=>{
    const rows=db.prepare('SELECT * FROM legacy_rows ORDER BY week DESC, code ASC').all();
    res.json({items:rows.map(function(r){return {id:r.id,week:r.week,code:r.code,days:JSON.parse(r.days_json||'[]')};}),total:rows.length});
  });
  return r;
};
