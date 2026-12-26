import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Pool} from 'pg';

export async function runMigrations(pool: Pool, directory: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize startup replicas before inspecting either the schema or history.
    // A transaction-scoped lock is released even if the process disconnects.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [0x4c554d45, 1]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const applied = new Set(
      (await client.query<{name: string}>('SELECT name FROM schema_migrations'))
        .rows.map((row) => row.name),
    );
    for (const name of (await readdir(directory)).filter((entry) => entry.endsWith('.sql')).sort()) {
      if (applied.has(name)) continue;
      await client.query(await readFile(join(directory, name), 'utf8'));
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
