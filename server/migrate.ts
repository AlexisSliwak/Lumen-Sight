#!/usr/bin/env node

import {readdir, readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Pool} from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required.');

const pool = new Pool({
  connectionString: databaseUrl,
  ssl:
    process.env.NODE_ENV === 'production'
      ? {rejectUnauthorized: false}
      : undefined,
});
const directory = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
await pool.query(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`);
const applied = new Set(
  (
    await pool.query<{name: string}>('SELECT name FROM schema_migrations')
  ).rows.map((row) => row.name),
);
for (const name of (await readdir(directory))
  .filter((entry) => entry.endsWith('.sql'))
  .sort()) {
  if (applied.has(name)) continue;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(await readFile(join(directory, name), 'utf8'));
    await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    await client.query('COMMIT');
    process.stdout.write(`Applied ${name}\n`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
await pool.end();
