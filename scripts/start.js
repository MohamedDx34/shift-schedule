'use strict';

const fs = require('fs');
const path = require('path');

if (typeof process.getuid === 'function' && process.getuid() === 0) {
  const { uid, gid } = fs.statSync('/home/node');
  if (!process.env.DATABASE_URL) {
    const databasePath = process.env.DATABASE_PATH || '/data/starbase.db';
    const dataDirectory = path.dirname(databasePath);
    const directoryStat = fs.lstatSync(dataDirectory);
    if (!directoryStat.isDirectory()) throw new Error(`Database directory is not a directory: ${dataDirectory}`);
    fs.chownSync(dataDirectory, uid, gid);
    fs.chmodSync(dataDirectory, (directoryStat.mode & 0o777) | 0o700);

    for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      let fileStat;
      try {
        fileStat = fs.lstatSync(file);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!fileStat.isFile()) throw new Error(`Database file is not a regular file: ${file}`);
      fs.chownSync(file, uid, gid);
      fs.chmodSync(file, (fileStat.mode & 0o777) | 0o600);
    }
  }
  process.setgid(gid);
  process.setuid(uid);
}

require('../server');
