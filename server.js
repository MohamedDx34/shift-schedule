'use strict';
const fs = require('fs');
const path = require('path');
const { createApp } = require('./src/app');
const { createUser } = require('./src/bootstrap');

async function seedProductionAccounts(db,cfg){
  if(cfg.demoMode)return;
  const branch='Mansoura - Branch 3';
  let team=db.prepare('SELECT id FROM teams WHERE name=? COLLATE NOCASE').get(branch);
  if(!team){
    const result=db.prepare('INSERT INTO teams (name,created_at) VALUES (?,?)').run(branch,new Date().toISOString());
    team={id:Number(result.lastInsertRowid)};
  }
  const accounts=[
    ['7028','Ahmed Adel','Agent'],['7034','Mohamed Elshahat','Agent'],['7009','Omar Osaad','Agent'],
    ['7019','Ahmed Attia','Manager'],['7015','Mohamed Refaai','Agent'],['7036','Mohamed Salman','Agent'],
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
}

(async () => {
  const { app, db, cfg, close } = await createApp();
  await seedProductionAccounts(db,cfg);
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
