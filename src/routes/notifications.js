'use strict';
const express=require('express');
const {requireAuth}=require('../middleware');

module.exports=function notificationRoutes({db}){
  const r=express.Router();
  r.use(requireAuth);
  r.get('/',(req,res)=>{
    const rows=db.prepare(`SELECT id,kind,title,message,related_id,created_at,read_at
      FROM notifications WHERE recipient_id=? ORDER BY created_at DESC LIMIT 50`).all(req.user.id);
    res.json({items:rows.map(function(n){return {id:n.id,kind:n.kind,title:n.title,message:n.message,relatedId:n.related_id,createdAt:n.created_at,readAt:n.read_at};}),total:rows.length});
  });
  r.post('/:id/read',(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isInteger(id)||id<1)return res.status(400).json({error:{code:'validation',message:'Invalid notification.'}});
    const result=db.prepare('UPDATE notifications SET read_at=? WHERE id=? AND recipient_id=? AND read_at IS NULL').run(Date.now(),id,req.user.id);
    if(!result.changes)return res.status(404).json({error:{code:'not_found',message:'Notification not found.'}});
    res.json({ok:true});
  });
  return r;
};
