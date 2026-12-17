'use strict';
const fs=require('fs');
const path=require('path');
const {buildConfig}=require('../src/config');
const {openDb}=require('../src/db');
const {createUser}=require('../src/bootstrap');

function val(v){
  if(!v)return '';
  if(Object.prototype.hasOwnProperty.call(v,'stringValue'))return v.stringValue;
  if(Object.prototype.hasOwnProperty.call(v,'integerValue'))return Number(v.integerValue);
  if(Object.prototype.hasOwnProperty.call(v,'booleanValue'))return v.booleanValue;
  if(Object.prototype.hasOwnProperty.call(v,'arrayValue'))return (v.arrayValue.values||[]).map(val);
  if(Object.prototype.hasOwnProperty.call(v,'mapValue')){var o={};for(var k in v.mapValue.fields||{})o[k]=val(v.mapValue.fields[k]);return o;}
  return '';
}
function fields(doc){var o={};for(var k in doc.fields||{})o[k]=val(doc.fields[k]);return o;}
function id(doc){return doc.name.split('/').pop();}
function load(dir,name){var p=path.join(dir,name+'.json');if(!fs.existsSync(p))return {documents:[]};var text=fs.readFileSync(p,'utf8').replace(/^\uFEFF/,'');return JSON.parse(text);}
async function main(){
  var dir=process.argv[2];
  if(!dir)throw new Error('Usage: node scripts/migrate-legacy-firestore.js <export-directory> [database-path]');
  var dbPath=process.argv[3]||path.join(__dirname,'..','data','starbase.production.db');
  var cfg=buildConfig({databasePath:dbPath,quiet:true});
  var db=openDb(dbPath);
  var now=new Date().toISOString();
  var config=load(dir,'config'),employees=load(dir,'employees'),rows=load(dir,'rows'),requests=load(dir,'requests'),decisions=load(dir,'decisions'),pins=load(dir,'pins');
  db.exec('BEGIN');
  try{
    (config.documents||[]).forEach(function(doc){var f=fields(doc);for(var k in f)db.prepare('INSERT INTO legacy_config(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,typeof f[k]==='string'?f[k]:JSON.stringify(f[k]));});
    (pins.documents||[]).forEach(function(doc){db.prepare('INSERT INTO legacy_pins(code,old_hash,migrated_at) VALUES (?,?,?) ON CONFLICT(code) DO UPDATE SET old_hash=excluded.old_hash,migrated_at=excluded.migrated_at').run(id(doc),fields(doc).hash||'',now);});
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  for(var i=0;i<(employees.documents||[]).length;i++){
    var doc=employees.documents[i],f=fields(doc),code=id(doc);
    db.prepare('INSERT INTO legacy_employees(code,name,counted,sort_order,migrated_at) VALUES (?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name,counted=excluded.counted,sort_order=excluded.sort_order,migrated_at=excluded.migrated_at')
      .run(code,f.name||code,f.counted===false?0:1,Number(f.order)||0,now);
  }
  var branch='Mansoura - Branch 3';
  var team=db.prepare('SELECT id FROM teams WHERE name=? COLLATE NOCASE').get(branch);
  if(!team){var tr=db.prepare('INSERT INTO teams(name,created_at) VALUES (?,?)').run(branch,now);team={id:Number(tr.lastInsertRowid)};}
  for(var j=0;j<(employees.documents||[]).length;j++){
    var ed=employees.documents[j],ef=fields(ed),code='EMP-'+id(ed);
    if(db.prepare('SELECT 1 FROM users WHERE id=?').get(code))continue;
    await createUser(db,cfg,{id:code,name:ef.name||id(ed),mobile:'010'+id(ed).padStart(8,'0'),email:id(ed)+'@workspace.local',password:'123456',role:'Agent',branch:branch,teamId:team.id},{skipPasswordPolicy:true});
  }
  db.exec('BEGIN');
  try{
    (rows.documents||[]).forEach(function(doc){var f=fields(doc),rid=id(doc);db.prepare('INSERT INTO legacy_rows(id,week,code,days_json,migrated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET week=excluded.week,code=excluded.code,days_json=excluded.days_json,migrated_at=excluded.migrated_at').run(rid,f.week||'',f.code||'',JSON.stringify(f.days||[]),now);});
    (requests.documents||[]).forEach(function(doc){var f=fields(doc),rid=id(doc);db.prepare('INSERT INTO legacy_requests(id,code,date,note,created_at,by_admin,migrated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET code=excluded.code,date=excluded.date,note=excluded.note,created_at=excluded.created_at,by_admin=excluded.by_admin,migrated_at=excluded.migrated_at').run(rid,f.code||'',f.date||'',f.note||'',Number(f.createdAt)||0,f.byAdmin?1:0,now);});
    (decisions.documents||[]).forEach(function(doc){var f=fields(doc),rid=id(doc);db.prepare('INSERT INTO legacy_decisions(id,status,decided_at,migrated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,decided_at=excluded.decided_at,migrated_at=excluded.migrated_at').run(rid,f.status||'pending',Number(f.at)||0,now);});
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  var report={
    config:(config.documents||[]).length,
    employees:(employees.documents||[]).length,
    rows:(rows.documents||[]).length,
    requests:(requests.documents||[]).length,
    decisions:(decisions.documents||[]).length,
    pins:(pins.documents||[]).length
  };
  console.log(JSON.stringify(report,null,2));
  db.close();
}
main().catch(function(e){console.error(e.message);process.exit(1);});
