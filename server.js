'use strict';
const fs = require('fs');
const path = require('path');
const { createApp } = require('./src/app');
const { createUser } = require('./src/bootstrap');
const S = require('./src/security');

async function seedProductionAccounts(db,cfg){
  if(cfg.demoMode)return;
  const branch='Mansoura - Branch 3';
  let team=db.prepare('SELECT id FROM teams WHERE name=? COLLATE NOCASE').get(branch);
  if(!team){
    const result=db.prepare('INSERT INTO teams (name,created_at) VALUES (?,?)').run(branch,new Date().toISOString());
    team={id:Number(result.lastInsertRowid)};
  }
  const accounts=[
    ['7028','Ahmed Adel','Agent'],    ['7034','Mohamed Elshahat','Admin'],['7009','Omar Osaad','Agent'],
    ['7019','Ahmed Attia','Agent'],['7015','Mohamed Refaai','Admin'],['7036','Mohamed Salman','Agent'],
    ['7018','Eslam Mostafa','Agent'],['7052','Mahmoud Essam','Agent'],['7038','Ahmed Maged','Agent'],
    ['7039','Yomna Gamal','Agent'],['7041','Rolan Mohammed','Agent'],['7045','Zaki Nasr','Agent'],
    ['7046','Norhan Hisham','Agent'],['7047','Mohamed El-Gazzar','Agent'],['7049','Mohamed Taman','Agent'],
    ['7051','Mohamed Wahba','Agent'],['7050','Mariam Mahmoud','Agent'],['7054','Eman Sherif','Agent'],
    ['7053','Reem Mansour','Agent'],['7055','Omar Wasffiy','Agent'],['7056','Mostafa ALkholi','Agent']
  ];
  for(const [code,name,role] of accounts){
    const id='EMP-'+code;
    if(db.prepare('SELECT 1 FROM users WHERE id=?').get(id))continue;
    await createUser(db,cfg,{
      id,name,mobile:'010'+code.padStart(8,'0'),email:code+'@workspace.local',
      password:'123456',role,branch,teamId:team.id
    },{skipPasswordPolicy:true});
  }
  const primary=db.prepare('SELECT * FROM users WHERE id=?').get(cfg.primaryAdminId);
  if(primary){
    const passwordHash=await S.hashPassword('987654321');
    db.prepare("UPDATE users SET name='mohamed hatem', role='Admin', active=1, password_hash=?, updated_at=? WHERE id=?").run(passwordHash,new Date().toISOString(),cfg.primaryAdminId);
  }
  db.prepare("UPDATE users SET role='Agent' WHERE id<>? AND role<>'Agent'").run(cfg.primaryAdminId);
  db.prepare("UPDATE users SET active=1 WHERE id<>?").run(cfg.primaryAdminId);
}

function firestoreValue(v){
  if(!v)return '';
  if(Object.prototype.hasOwnProperty.call(v,'stringValue'))return v.stringValue;
  if(Object.prototype.hasOwnProperty.call(v,'integerValue'))return Number(v.integerValue);
  if(Object.prototype.hasOwnProperty.call(v,'booleanValue'))return v.booleanValue;
  if(Object.prototype.hasOwnProperty.call(v,'arrayValue'))return (v.arrayValue.values||[]).map(firestoreValue);
  if(Object.prototype.hasOwnProperty.call(v,'mapValue')){
    var out={};for(var k in v.mapValue.fields||{})out[k]=firestoreValue(v.mapValue.fields[k]);return out;
  }
  return '';
}
function firestoreFields(doc){var out={};for(var k in doc.fields||{})out[k]=firestoreValue(doc.fields[k]);return out;}
function firestoreDocId(doc){return doc.name.split('/').pop();}
async function fetchLegacyCollection(projectId,name){
  var url='https://firestore.googleapis.com/v1/projects/'+encodeURIComponent(projectId)+'/databases/(default)/documents/'+encodeURIComponent(name);
  var r=await fetch(url);
  if(!r.ok)throw new Error('Legacy Firestore export failed for '+name+': HTTP '+r.status);
  return (await r.json()).documents||[];
}
async function migrateLegacyFirestore(db,cfg){
  if(cfg.demoMode)return {skipped:true};
  var projectId=process.env.LEGACY_FIRESTORE_PROJECT_ID||'shift-schedule-b387b';
  var names=['config','employees','rows','requests','decisions','pins'];
  var data={};
  for(var n=0;n<names.length;n++)data[names[n]]=await fetchLegacyCollection(projectId,names[n]);
  var now=new Date().toISOString();
  var counts={};
  db.exec('BEGIN');
  try{
    (data.config||[]).forEach(function(doc){var f=firestoreFields(doc);for(var k in f)db.prepare('INSERT INTO legacy_config(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,typeof f[k]==='string'?f[k]:JSON.stringify(f[k]));});
    (data.employees||[]).forEach(function(doc){var f=firestoreFields(doc),code=firestoreDocId(doc);db.prepare('INSERT INTO legacy_employees(code,name,counted,sort_order,migrated_at) VALUES (?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name,counted=excluded.counted,sort_order=excluded.sort_order,migrated_at=excluded.migrated_at').run(code,f.name||code,f.counted===false?0:1,Number(f.order)||0,now);});
    (data.rows||[]).forEach(function(doc){var f=firestoreFields(doc),id=firestoreDocId(doc);db.prepare('INSERT INTO legacy_rows(id,week,code,days_json,migrated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET week=excluded.week,code=excluded.code,days_json=excluded.days_json,migrated_at=excluded.migrated_at').run(id,f.week||'',f.code||'',JSON.stringify(f.days||[]),now);});
    (data.requests||[]).forEach(function(doc){var f=firestoreFields(doc),id=firestoreDocId(doc);db.prepare('INSERT INTO legacy_requests(id,code,date,note,created_at,by_admin,migrated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET code=excluded.code,date=excluded.date,note=excluded.note,created_at=excluded.created_at,by_admin=excluded.by_admin,migrated_at=excluded.migrated_at').run(id,f.code||'',f.date||'',f.note||'',Number(f.createdAt)||0,f.byAdmin?1:0,now);});
    (data.decisions||[]).forEach(function(doc){var f=firestoreFields(doc),id=firestoreDocId(doc);db.prepare('INSERT INTO legacy_decisions(id,status,decided_at,migrated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,decided_at=excluded.decided_at,migrated_at=excluded.migrated_at').run(id,f.status||'pending',Number(f.at)||0,now);});
    (data.pins||[]).forEach(function(doc){var f=firestoreFields(doc),code=firestoreDocId(doc);db.prepare('INSERT INTO legacy_pins(code,old_hash,migrated_at) VALUES (?,?,?) ON CONFLICT(code) DO UPDATE SET old_hash=excluded.old_hash,migrated_at=excluded.migrated_at').run(code,f.hash||'',now);});
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  db.exec('BEGIN');
  try{
    (data.requests||[]).forEach(function(doc){
      var f=firestoreFields(doc),rid=firestoreDocId(doc),decision=(data.decisions||[]).find(function(d){return firestoreDocId(d)==rid;});
      var df=decision?firestoreFields(decision):{};
      var status=df.status||'pending';
      if(!['pending','approved','rejected','cancelled'].includes(status))status='pending';
      var employeeId='EMP-'+(f.code||'');
      db.prepare(`INSERT INTO leave_records(id,employee_id,date,shift,note,status,created_at,decided_at,source,migrated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?)
                  ON CONFLICT(id) DO UPDATE SET employee_id=excluded.employee_id,date=excluded.date,note=excluded.note,status=excluded.status,created_at=excluded.created_at,decided_at=excluded.decided_at,migrated_at=excluded.migrated_at`)
        .run('legacy-'+rid,employeeId,f.date||'', 'am', f.note||'',status,Number(f.createdAt)||0,Number(df.at)||0,'legacy',now);
    });
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  var branch='Mansoura - Branch 3';
  var team=db.prepare('SELECT id FROM teams WHERE name=? COLLATE NOCASE').get(branch);
  if(!team){var tr=db.prepare('INSERT INTO teams(name,created_at) VALUES (?,?)').run(branch,now);team={id:Number(tr.lastInsertRowid)};}
  for(var i=0;i<(data.employees||[]).length;i++){
    var f=firestoreFields(data.employees[i]),code='EMP-'+firestoreDocId(data.employees[i]);
    if(db.prepare('SELECT 1 FROM users WHERE id=?').get(code))continue;
    await createUser(db,cfg,{id:code,name:f.name||code,mobile:'010'+firestoreDocId(data.employees[i]).padStart(8,'0'),email:firestoreDocId(data.employees[i])+'@workspace.local',password:'123456',role:'Agent',branch:branch,teamId:team.id},{skipPasswordPolicy:true});
  }
  for(var k=0;k<names.length;k++)counts[names[k]]=(data[names[k]]||[]).length;
  return counts;
}

async function applyPrimaryAccountPolicy(db,cfg){
  if(cfg.demoMode)return;
  const primaryHash=await S.hashPassword('987654321');
  db.prepare("UPDATE users SET name='mohamed hatem', role='Admin', active=1, password_hash=?, updated_at=? WHERE id=?").run(primaryHash,new Date().toISOString(),'EMP-7023');
  db.prepare("UPDATE users SET role='Agent' WHERE id NOT IN ('EMP-7023','EMP-7034','EMP-7015')").run();
  db.prepare("UPDATE users SET role='Admin', active=1, password_hash=?, updated_at=? WHERE id=?").run(primaryHash,new Date().toISOString(),cfg.primaryAdminId);
  for(const id of ['EMP-7034','EMP-7015']){
    db.prepare("UPDATE users SET role='Admin', active=1, password_hash=?, updated_at=? WHERE id=?").run(primaryHash,new Date().toISOString(),id);
  }
  const employees=db.prepare("SELECT id FROM users WHERE id NOT IN ('EMP-7023','EMP-7034','EMP-7015')").all();
  for(const row of employees){
    const hash=await S.hashPassword('123456');
    db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(hash,new Date().toISOString(),row.id);
  }
  db.prepare('INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').run('full_admin_policy_v1','three-full-admins',new Date().toISOString());
}

function removeDemoAccounts(db,cfg){
  if(cfg.demoMode)return;
  const ids=['EMP-2481','EMP-2502','EMP-2517','EMP-1001','EMP-9000'];
  db.transaction(()=>{
    for(const id of ids){
      db.prepare('DELETE FROM account_requests WHERE emp_id=?').run(id);
      db.prepare('DELETE FROM users WHERE id=?').run(id);
    }
  })();
}

function syncLegacyLeavesToLiveTable(db){
  const rows=db.prepare(`
    SELECT r.id,r.code,r.date,r.note,r.created_at,d.status,d.decided_at
    FROM legacy_requests r
    LEFT JOIN legacy_decisions d ON d.id=r.id
  `).all();
  const now=Date.now();
  db.transaction(()=>{
    db.prepare("DELETE FROM leave_records").run();
    for(const r of rows){
      let status=r.status||'pending';
      if(!['pending','approved','rejected','cancelled'].includes(status))status='pending';
      db.prepare(`INSERT INTO leave_records(id,employee_id,date,shift,note,status,created_at,decided_at,source,migrated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?)
                  ON CONFLICT(id) DO UPDATE SET employee_id=excluded.employee_id,date=excluded.date,note=excluded.note,status=excluded.status,created_at=excluded.created_at,decided_at=excluded.decided_at,source=excluded.source,migrated_at=excluded.migrated_at`)
        .run(r.id,'EMP-'+r.code,r.date,'am',r.note||'',status,r.created_at||0,r.decided_at||0,'legacy',new Date(now).toISOString());
    }
  })();
  return db.prepare('SELECT COUNT(*) c FROM leave_records').get().c;
}

(async () => {
  const { app, db, cfg, close } = await createApp();
  await seedProductionAccounts(db,cfg);
  removeDemoAccounts(db,cfg);
  var legacy=await migrateLegacyFirestore(db,cfg).catch(function(e){console.error('Legacy migration failed:',e.message);return null;});
  if(legacy&&!legacy.skipped)console.log('Legacy Firestore migrated:',JSON.stringify(legacy));
  await applyPrimaryAccountPolicy(db,cfg);
  const liveLeaves=syncLegacyLeavesToLiveTable(db);
  console.log('Live leave table records:',liveLeaves);
  const server = app.listen(cfg.port, cfg.host, () => {
    console.log(`Starbase is running on http://localhost:${cfg.port}  (${cfg.nodeEnv}${cfg.demoMode ? ', DEMO MODE' : ''})`);
    console.log(`Database: ${cfg.databasePath}`);
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('Shutting down...');
    server.close(() => { close(); process.exit(0); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
})().catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
