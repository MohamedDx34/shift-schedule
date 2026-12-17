'use strict';
const express=require('express');
const {requireAuth,requireFullAdmin}=require('../middleware');
const {audit}=require('../audit');

function notifyAdmins(db,cfg,title,message,relatedId){
  const now=Date.now();
  const insert=db.prepare('INSERT INTO notifications(recipient_id,kind,title,message,related_id,created_at) VALUES (?,?,?,?,?,?)');
  db.prepare("SELECT id FROM users WHERE role='Admin' AND active=1").all().forEach(function(u){
    if((cfg.fullAdminIds||[]).indexOf(u.id)>=0)insert.run(u.id,'leave',title,message,relatedId,now);
  });
}
function notifyEmployee(db,employeeId,title,message,relatedId){
  db.prepare('INSERT INTO notifications(recipient_id,kind,title,message,related_id,created_at) VALUES (?,?,?,?,?,?)')
    .run(employeeId,'leave',title,message,relatedId,Date.now());
}

module.exports=function leavesRoutes({db,cfg}){
  const r=express.Router();
  r.post('/request',requireAuth,(req,res)=>{
    const b=req.body||{},date=String(b.date||''),shift=String(b.shift||'');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return res.status(400).json({error:{code:'validation',message:'Choose a valid leave date.',fields:{date:'Choose a valid leave date.'}}});
    if(!['am','mid','eve','night'].includes(shift))return res.status(400).json({error:{code:'validation',message:'Choose a shift.',fields:{shift:'Choose a shift.'}}});
    if(date<new Date().toISOString().slice(0,10))return res.status(400).json({error:{code:'validation',message:'Choose today or a future date.',fields:{date:'Choose today or a future date.'}}});
    const exists=db.prepare("SELECT 1 FROM leave_records WHERE employee_id=? AND date=? AND status IN ('pending','approved')").get(req.user.id,date);
    if(exists)return res.status(409).json({error:{code:'duplicate_leave',message:'You already have a pending or approved leave on this date.'}});
    const id='req-'+Date.now().toString(36)+Math.random().toString(36).slice(2,8);
    const now=Date.now();
    db.prepare(`INSERT INTO leave_records(id,employee_id,date,shift,note,status,created_at,decided_at,source,migrated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id,req.user.id,date,shift,String(b.note||'').slice(0,300),'pending',now,0,'self',new Date(now).toISOString());
    notifyAdmins(db,cfg,'New leave request',`${req.user.name} requested leave on ${date}.`,id);
    audit(db,req,'Leave requested',`${req.user.id} · ${date} · ${shift}`);
    res.status(201).json({ok:true,leave:{id,employeeId:req.user.id,date,shift,status:'pending',createdAt:now}});
  });
  r.post('/:id/cancel',requireAuth,(req,res)=>{
    const q=db.prepare('SELECT * FROM leave_records WHERE id=?').get(req.params.id);
    if(!q||q.employee_id!==req.user.id)return res.status(404).json({error:{code:'not_found',message:'Leave request not found.'}});
    if(q.status!=='pending')return res.status(409).json({error:{code:'cannot_cancel',message:'Only pending leave requests can be cancelled.'}});
    db.prepare("UPDATE leave_records SET status='cancelled',decided_at=? WHERE id=?").run(Date.now(),q.id);
    notifyAdmins(db,cfg,'Leave request cancelled',`${req.user.name} cancelled leave for ${q.date}.`,q.id);
    audit(db,req,'Leave cancelled',`${q.employee_id} · ${q.date}`);
    res.json({ok:true});
  });
  r.use(requireFullAdmin(cfg));
  r.get('/',(req,res)=>{
    const rows=db.prepare(`SELECT l.*, u.name
      FROM leave_records l LEFT JOIN users u ON u.id=l.employee_id
      ORDER BY l.created_at DESC, l.date DESC, u.name COLLATE NOCASE`).all();
    res.json({items:rows.map(function(x){return {id:x.id,employeeId:x.employeeId||x.employee_id,name:x.name||x.employee_id,date:x.date,shift:x.shift||'',note:x.note||'',status:x.status,createdAt:x.created_at,decidedAt:x.decided_at,source:x.source||'legacy'};}),total:rows.length});
  });
  r.post('/:id/approve',(req,res)=>{
    const q=db.prepare('SELECT * FROM leave_records WHERE id=?').get(req.params.id);
    if(!q)return res.status(404).json({error:{code:'not_found',message:'Leave not found.'}});
    if(q.status!=='pending')return res.status(409).json({error:{code:'already_decided',message:'This leave request was already decided.'}});
    db.prepare("UPDATE leave_records SET status='approved',decided_at=? WHERE id=?").run(Date.now(),q.id);
    notifyEmployee(db,q.employee_id,'Leave approved',`Your leave request for ${q.date} was approved.`,q.id);
    audit(db,req,'Leave approved',`${q.employee_id} · ${q.date}`);
    res.json({ok:true});
  });
  r.post('/:id/reject',(req,res)=>{
    const q=db.prepare('SELECT * FROM leave_records WHERE id=?').get(req.params.id);
    if(!q)return res.status(404).json({error:{code:'not_found',message:'Leave not found.'}});
    if(q.status!=='pending')return res.status(409).json({error:{code:'already_decided',message:'This leave request was already decided.'}});
    db.prepare("UPDATE leave_records SET status='rejected',decided_at=? WHERE id=?").run(Date.now(),q.id);
    notifyEmployee(db,q.employee_id,'Leave rejected',`Your leave request for ${q.date} was rejected.`,q.id);
    audit(db,req,'Leave rejected',`${q.employee_id} · ${q.date}`);
    res.json({ok:true});
  });
  r.get('/summary',(req,res)=>{
    const summary=db.prepare(`SELECT status,COUNT(*) count FROM leave_records GROUP BY status`).all();
    res.json({items:summary,total:db.prepare('SELECT COUNT(*) c FROM leave_records').get().c});
  });
  return r;
};
