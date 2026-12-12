import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Pool} from 'pg';
import {runMigrations} from '../migration-runner.js';

// Use a dedicated local PostgreSQL instance. Each test owns only its random schema.
const databaseUrl = process.env.LUMEN_AUDIT_TEST_DATABASE_URL;
test('concurrent migrations apply exactly once and a failed batch rolls back', {
  skip: !databaseUrl,
}, async () => {
  const schema = `lumen_test_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'lumen-migrations-'));
  const administrator = new Pool({connectionString: databaseUrl});
  const first = new Pool({connectionString: databaseUrl, options: `-c search_path=${schema}`});
  const second = new Pool({connectionString: databaseUrl, options: `-c search_path=${schema}`});
  try {
    await administrator.query(`CREATE SCHEMA ${schema}`);
    await writeFile(join(directory, '001_create.sql'),
      'CREATE TABLE audit_marker(value INTEGER NOT NULL); INSERT INTO audit_marker VALUES(1);');
    await writeFile(join(directory, '002_insert.sql'),
      'SELECT pg_sleep(0.02); INSERT INTO audit_marker VALUES(2);');
    await Promise.all([runMigrations(first, directory), runMigrations(second, directory)]);
    assert.deepEqual((await first.query<{value: number}>('SELECT value FROM audit_marker ORDER BY value')).rows,
      [{value: 1}, {value: 2}]);
    assert.equal((await first.query('SELECT * FROM schema_migrations')).rowCount, 2);
    await writeFile(join(directory, '003_failure.sql'),
      'INSERT INTO audit_marker VALUES(3); SELECT * FROM missing_table;');
    await assert.rejects(runMigrations(first, directory), /missing_table/u);
    assert.equal((await second.query('SELECT * FROM audit_marker')).rowCount, 2);
    assert.equal((await second.query('SELECT * FROM schema_migrations')).rowCount, 2);
    // The failed transaction released its lock and connection for the next runner.
    await writeFile(join(directory, '003_failure.sql'), 'INSERT INTO audit_marker VALUES(3);');
    await runMigrations(second, directory);
    assert.equal((await first.query('SELECT * FROM audit_marker')).rowCount, 3);
  } finally {
    await Promise.all([first.end(), second.end()]);
    await administrator.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await administrator.end();
    await rm(directory, {recursive: true, force: true});
  }
});
