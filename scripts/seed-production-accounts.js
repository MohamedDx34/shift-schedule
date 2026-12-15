'use strict';
const path = require('path');
const { buildConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { createUser } = require('../src/bootstrap');
const S = require('../src/security');
const { nowISO } = require('../src/util');

const branch='Mansoura - Branch 3';
const password='123456';
const accounts=[
  ['7028','Ahmed Adel','Agent'],
  ['7034','Mohamed Elshahat','Agent'],
  ['7009','Omar Osaad','Agent'],
  ['7019','Ahmed Attia','Manager'],
  ['7015','Mohamed Refaai','Agent'],
  ['7036','Mohamed Salman','Agent'],
  ['7018','Eslam Mostafa','Agent'],
  ['7052','Mahmoud Essam','Agent'],
  ['7038','Ahmed Maged','Agent'],
  ['7039','Yomna Gamal','Agent'],
  ['7041','Rolan Mohammed','Agent'],
  ['7045','Zaki Nasr','Agent'],
  ['7046','Norhan Hisham','Agent'],
  ['7047','Mohamed El-Gazzar','Agent'],
  ['7049','Mohamed Taman','Agent'],
  ['7051','Mohamed Wahba','Agent'],
  ['7050','Mariam Mahmoud','Agent'],
  ['7054','Eman Sherif','Agent'],
  ['7053','Reem Mansour','Agent'],
  ['7055','Omar Wasffiy','Agent'],
  ['7056','Mostafa ALkholi','Agent']
];

async function main(){
  const cfg=buildConfig({databasePath:process.env.DATABASE_PATH||path.join(__dirname,'..','data','starbase.production.db'),quiet:true});
  const db=openDb(cfg.databasePath);
  let team=db.prepare('SELECT id FROM teams WHERE name=? COLLATE NOCASE').get(branch);
  if(!team){
    const result=db.prepare('INSERT INTO teams (name,created_at) VALUES (?,?)').run(branch,nowISO());
    team={id:result.lastInsertRowid};
  }
  for(const [code,name,role] of accounts){
    const id='EMP-'+code;
    if(db.prepare('SELECT 1 FROM users WHERE id=?').get(id))continue;
    await createUser(db,cfg,{
      id,name,
      mobile:'010'+code.padStart(8,'0'),
      email:code+'@workspace.local',
      password,
      role,
      branch,
      teamId:team.id
    },{skipPasswordPolicy:true});
  }
  const admin=db.prepare("SELECT id,name,role FROM users WHERE role='Admin'").all();
  const users=db.prepare('SELECT id,name,role FROM users ORDER BY role,id').all();
  console.log(JSON.stringify({admin,users},null,2));
  db.close();
}

main().catch(e=>{console.error(e.message);process.exit(1);});
