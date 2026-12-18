'use strict';

const crypto = require('crypto');
const path = require('path');
const Database = require('better-sqlite3');
const { createPostgresDb } = require('../src/postgres');

const TABLES = [
  ['teams', ['id', 'name', 'created_at']],
  ['users', ['id', 'name', 'mobile', 'email', 'role', 'branch', 'joined', 'team_id', 'password_hash', 'active', 'created_at', 'updated_at']],
  ['account_requests', ['id', 'emp_id', 'name', 'mobile', 'email', 'password_hash', 'team_id', 'status', 'created_at', 'decided_by', 'decided_at']],
  ['orders', ['id', 'number', 'amount_cents', 'customer_phone', 'payment', 'source', 'status', 'agent_id', 'agent_name', 'team_id', 'created_at', 'updated_at', 'completed_at']],
  ['order_comments', ['id', 'order_id', 'author_id', 'author_name', 'text', 'created_at']],
  ['audit_log', ['id', 'at', 'actor_id', 'actor_name', 'action', 'detail', 'ip']],
  ['leave_records', ['id', 'employee_id', 'date', 'shift', 'note', 'status', 'created_at', 'decided_at', 'source', 'migrated_at']],
  ['settings', ['key', 'value', 'updated_at']],
  ['notifications', ['id', 'recipient_id', 'kind', 'title', 'message', 'related_id', 'created_at', 'read_at']],
];

const IDENTITY_TABLES = ['teams', 'account_requests', 'order_comments', 'audit_log', 'notifications'];

function readLegacyRows(source, table, columns) {
  return source.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${columns[0]}`).all();
}

function rowsForImport(source) {
  const rows = new Map(TABLES.map(([table, columns]) => [table, readLegacyRows(source, table, columns)]));
  const users = rows.get('users').map((row) => ({ ...row, active: Boolean(row.active) }));
  rows.set('users', users);

  const duplicateActiveLeaves = source.prepare(`
    SELECT COUNT(*) AS count
    FROM (
      SELECT employee_id, date
      FROM leave_records
      WHERE status IN ('pending', 'approved')
      GROUP BY employee_id, date
      HAVING COUNT(*) > 1
    )
  `).get().count;
  if (duplicateActiveLeaves) {
    throw new Error('Legacy database has duplicate active leave dates; resolve them before importing.');
  }

  return rows;
}

function rowCounts(rows) {
  return Object.fromEntries(TABLES.map(([table]) => [table, rows.get(table).length]));
}

async function importRows(db, rows, fingerprint) {
  await db.run(
    `CREATE TABLE IF NOT EXISTS private.legacy_imports (
      source_fingerprint text PRIMARY KEY,
      row_counts jsonb NOT NULL,
      imported_at timestamptz NOT NULL DEFAULT now()
    )`,
  );

  return db.transaction(async (tx) => {
    const priorImport = await tx.get(
      'SELECT row_counts FROM private.legacy_imports WHERE source_fingerprint = ?',
      fingerprint,
    );
    if (priorImport) return { alreadyImported: true, counts: priorImport.row_counts };

    const counts = {};
    for (const [table] of TABLES) {
      const result = await tx.get(`SELECT COUNT(*) AS count FROM public.${table}`);
      counts[table] = Number(result.count);
    }
    const occupied = Object.entries(counts).filter(([, count]) => count > 0);
    if (occupied.length) {
      throw new Error(`Target database is not empty (${occupied.map(([table]) => table).join(', ')}); refusing to merge legacy data.`);
    }

    for (const [table, columns] of TABLES) {
      const placeholders = columns.map(() => '?').join(', ');
      const statement = `INSERT INTO public.${table} (${columns.join(', ')}) VALUES (${placeholders})`;
      for (const row of rows.get(table)) {
        await tx.run(statement, ...columns.map((column) => row[column]));
      }
    }

    for (const table of IDENTITY_TABLES) {
      await tx.get(
        `SELECT setval(pg_get_serial_sequence('public.${table}', 'id'), COALESCE(MAX(id), 1), COUNT(*) > 0) FROM public.${table}`,
      );
    }

    await tx.run(
      'INSERT INTO private.legacy_imports (source_fingerprint, row_counts) VALUES (?, ?)',
      fingerprint,
      JSON.stringify(rowCounts(rows)),
    );
    return { alreadyImported: false, counts: rowCounts(rows) };
  });
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('Set DATABASE_URL to the Supabase PostgreSQL connection string before importing.');

  const sourcePath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'data', 'starbase.db'));
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  let db;
  try {
    source.exec('BEGIN');
    let rows;
    try {
      rows = rowsForImport(source);
      source.exec('COMMIT');
    } catch (error) {
      source.exec('ROLLBACK');
      throw error;
    }
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([...rows])).digest('hex');
    db = createPostgresDb(connectionString);
    await db.migrate();
    const result = await importRows(db, rows, fingerprint);
    const action = result.alreadyImported ? 'Already imported' : 'Imported';
    console.log(`${action} legacy data: ${JSON.stringify(result.counts)}`);
  } finally {
    source.close();
    if (db) await db.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const connectionString = process.env.DATABASE_URL;
    const message = connectionString ? error.message.replaceAll(connectionString, '[redacted]') : error.message;
    console.error(`Legacy import failed: ${message}`);
    process.exitCode = 1;
  });
}

module.exports = { rowsForImport, rowCounts, importRows };
