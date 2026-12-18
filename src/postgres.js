'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');

function parseInt8(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : value;
}

const pgTypes = {
  getTypeParser(oid, format) {
    if (oid === 20 && format === 'text') return parseInt8;
    return types.getTypeParser(oid, format);
  },
};

function bind(sql, params) {
  const values = [];
  let index = 0;
  let quote = null;
  let out = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote && sql[i + 1] === quote) out += sql[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      values.push(params[index++]);
      out += `$${values.length}`;
    } else {
      out += ch;
    }
  }

  if (index !== params.length) throw new Error('SQL parameter count does not match.');
  return { text: out, values };
}

function bindNamed(sql, params) {
  if (Array.isArray(params) && params.length === 1 && params[0] && typeof params[0] === 'object'
      && !Array.isArray(params[0]) && !Buffer.isBuffer(params[0])) {
    params = params[0];
  }
  if (!params || Array.isArray(params)) return bind(sql, params || []);
  const values = [];
  const positions = new Map();
  let quote = null;
  let text = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      text += ch;
      if (ch === quote && sql[i + 1] === quote) text += sql[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      text += ch;
      continue;
    }
    if (ch === '@') {
      const match = /^@([a-zA-Z_][a-zA-Z0-9_]*)/.exec(sql.slice(i));
      if (match) {
        const name = match[1];
        if (!Object.prototype.hasOwnProperty.call(params, name)) throw new Error(`Missing SQL parameter: ${name}`);
        if (!positions.has(name)) {
          values.push(params[name]);
          positions.set(name, values.length);
        }
        text += `$${positions.get(name)}`;
        i += match[0].length - 1;
        continue;
      }
    }
    text += ch;
  }

  return { text, values };
}

function normalizeSql(sql) {
  return sql
    .replace(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s+COLLATE\s+NOCASE\b/gi, 'lower($1)')
    .replace(/\bIS\s+\?/gi, 'IS NOT DISTINCT FROM ?');
}

function withReturningId(sql) {
  if (/^\s*INSERT\s+INTO\s+(teams|account_requests|order_comments|audit_log|notifications)\b/i.test(sql)
      && !/\bRETURNING\b/i.test(sql)) {
    return `${sql.trimEnd()} RETURNING id`;
  }
  return sql;
}

function createPostgresDb(connectionString, { poolMax = 5, migrationsDir } = {}) {
  if (!connectionString) throw new Error('DATABASE_URL is required for PostgreSQL.');
  const pool = new Pool({ connectionString, max: poolMax, connectionTimeoutMillis: 10_000, types: pgTypes });

  async function query(client, sql, params = []) {
    const normalized = normalizeSql(sql);
    const bound = bindNamed(normalized, params);
    return bound.values.length ? client.query(bound.text, bound.values) : client.query(bound.text);
  }

  const db = {
    kind: 'postgres',
    async get(sql, ...params) {
      const result = await query(pool, sql, params);
      return result.rows[0];
    },
    async all(sql, ...params) {
      const result = await query(pool, sql, params);
      return result.rows;
    },
    async run(sql, ...params) {
      const result = await query(pool, withReturningId(sql), params);
      return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id };
    },
    async transaction(callback) {
      const client = await pool.connect();
      const tx = {
        kind: 'postgres',
        get: async (sql, ...params) => (await query(client, sql, params)).rows[0],
        all: async (sql, ...params) => (await query(client, sql, params)).rows,
        run: async (sql, ...params) => {
          const result = await query(client, withReturningId(sql), params);
          return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id };
        },
      };
      try {
        await client.query('BEGIN');
        const value = await callback(tx);
        await client.query('COMMIT');
        return value;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async migrate(directory = migrationsDir || path.join(__dirname, '..', 'supabase', 'migrations')) {
      const client = await pool.connect();
      try {
        await client.query('CREATE SCHEMA IF NOT EXISTS private');
        await client.query(`
          CREATE TABLE IF NOT EXISTS private.schema_migrations (
            name text PRIMARY KEY,
            checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT now()
          )`);
        await client.query('REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated');
        await client.query('GRANT USAGE ON SCHEMA private TO service_role');
        await client.query('GRANT SELECT, INSERT, UPDATE, DELETE ON private.schema_migrations TO service_role');

        const files = fs.readdirSync(directory).filter((name) => name.endsWith('.sql')).sort();
        for (const name of files) {
          const source = fs.readFileSync(path.join(directory, name), 'utf8');
          const checksum = crypto.createHash('sha256').update(source).digest('hex');
          await client.query('BEGIN');
          try {
            await client.query('SELECT pg_advisory_xact_lock(938247, 1)');
            const existing = (await query(client, 'SELECT checksum FROM private.schema_migrations WHERE name = ?', [name])).rows[0];
            if (existing) {
              if (existing.checksum !== checksum) throw new Error(`Applied migration was changed: ${name}`);
              await client.query('COMMIT');
              continue;
            }
            await query(client, source);
            await query(client, 'INSERT INTO private.schema_migrations (name, checksum) VALUES (?, ?)', [name, checksum]);
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        }
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };

  return db;
}

module.exports = { createPostgresDb, bind, bindNamed, normalizeSql, parseInt8 };
