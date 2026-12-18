'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createPostgresDb } = require('./postgres');

// Each entry runs once, in order; PRAGMA user_version remembers how far this database got.
// Never edit an entry that has shipped: add a new one at the end instead.
const MIGRATIONS = [
  /* 1: initial schema */
  `
  CREATE TABLE teams (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE users (
    id            TEXT PRIMARY KEY,                         -- EMP-0000
    name          TEXT NOT NULL,
    mobile        TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role          TEXT NOT NULL CHECK (role IN ('Agent','Manager','Admin')),
    branch        TEXT NOT NULL DEFAULT 'Not assigned yet',
    joined        TEXT NOT NULL,                            -- YYYY-MM
    team_id       INTEGER REFERENCES teams(id) ON DELETE SET NULL,
    password_hash TEXT NOT NULL,
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX idx_users_team ON users(team_id);

  -- A sign-up is a request until a Manager of the chosen team (or the Admin) approves it.
  CREATE TABLE account_requests (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    emp_id        TEXT NOT NULL,
    name          TEXT NOT NULL,
    mobile        TEXT NOT NULL,
    email         TEXT NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    team_id       INTEGER REFERENCES teams(id) ON DELETE SET NULL,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    created_at    TEXT NOT NULL,
    decided_by    TEXT,
    decided_at    TEXT
  );
  CREATE UNIQUE INDEX idx_req_pending_emp   ON account_requests(emp_id) WHERE status = 'pending';
  CREATE UNIQUE INDEX idx_req_pending_email ON account_requests(email)  WHERE status = 'pending';
  CREATE INDEX idx_req_emp ON account_requests(emp_id);

  -- Only a SHA-256 of the cookie token is stored, so a copy of the database cannot be used to sign in.
  CREATE TABLE sessions (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    remember     INTEGER NOT NULL DEFAULT 0,
    ip           TEXT,
    user_agent   TEXT
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);
  CREATE INDEX idx_sessions_exp  ON sessions(expires_at);

  CREATE TABLE login_attempts (
    key          TEXT PRIMARY KEY,
    fails        INTEGER NOT NULL DEFAULT 0,
    lock_count   INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- agent_id has no foreign key on purpose: orders outlive the employee who made them.
  -- team_id is the agent's team (kept in step when they move), so a Manager's view is one indexed filter.
  CREATE TABLE orders (
    id             TEXT PRIMARY KEY,
    number         TEXT NOT NULL UNIQUE COLLATE NOCASE,     -- unique across ALL employees
    amount_cents   INTEGER NOT NULL CHECK (amount_cents > 0),
    customer_phone TEXT NOT NULL DEFAULT '',
    payment        TEXT NOT NULL CHECK (payment IN ('cash','insurance')),
    source         TEXT NOT NULL,
    status         TEXT NOT NULL,
    agent_id       TEXT NOT NULL,
    agent_name     TEXT NOT NULL,
    team_id        INTEGER REFERENCES teams(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT,
    completed_at   TEXT
  );
  CREATE INDEX idx_orders_agent   ON orders(agent_id, created_at);
  CREATE INDEX idx_orders_team    ON orders(team_id, created_at);
  CREATE INDEX idx_orders_created ON orders(created_at);
  CREATE INDEX idx_orders_source  ON orders(source);

  CREATE TABLE order_comments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    author_id   TEXT NOT NULL,
    author_name TEXT NOT NULL,
    text        TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX idx_comments_order ON order_comments(order_id, id);

  CREATE TABLE audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         TEXT NOT NULL,
    actor_id   TEXT,
    actor_name TEXT,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT '',
    ip         TEXT
  );
  CREATE INDEX idx_audit_at ON audit_log(at);
  `,
  /* 2: restricted shift-manager role and shared review records */
  `
  ALTER TABLE users ADD COLUMN role_override TEXT
    CHECK (role_override IS NULL OR role_override = 'Shift Manager');

  UPDATE users SET role = 'Manager', role_override = NULL
   WHERE role = 'Admin' AND id <> 'EMP-7023';
  UPDATE users SET role = 'Admin', role_override = NULL
   WHERE id = 'EMP-7023';
  UPDATE users SET role = 'Manager', role_override = 'Shift Manager'
   WHERE id IN ('EMP-7015', 'EMP-7034');
  `,
  /* 3: restore the confirmed legacy account roles without touching employee data */
  `
  UPDATE users
     SET role = CASE
       WHEN id = 'EMP-7023' THEN 'Admin'
       WHEN id IN ('EMP-7015', 'EMP-7034') THEN 'Manager'
       ELSE 'Agent'
     END,
     role_override = CASE
       WHEN id IN ('EMP-7015', 'EMP-7034') THEN 'Shift Manager'
       ELSE NULL
     END;
  `,
];

async function openDb(file, connectionString, requirePostgres = false) {
  if (connectionString) {
    const db = createPostgresDb(connectionString);
    try {
      await db.migrate();
      return db;
    } catch (error) {
      await db.close();
      throw error;
    }
  }
  if (requirePostgres) throw new Error('DATABASE_URL is required; refusing to start with a local SQLite database.');

  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.kind = 'sqlite';
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  ensureAncillarySchema(db);
  return db;
}

function ensureAncillarySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS leave_records (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      date TEXT NOT NULL,
      shift TEXT,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      created_at INTEGER NOT NULL DEFAULT 0,
      decided_at INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'legacy',
      migrated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_leave_records_employee ON leave_records(employee_id);
    CREATE INDEX IF NOT EXISTS idx_leave_records_date ON leave_records(date);
    CREATE INDEX IF NOT EXISTS idx_leave_records_status ON leave_records(status);
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      related_id TEXT,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_id, created_at);
  `);
}

function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

module.exports = { openDb };
