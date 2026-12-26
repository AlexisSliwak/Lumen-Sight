import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {ControlRepository, PostgresStatePersistence, emptyControlState} from '../store.js';

// Each test owns a random schema on the explicitly supplied disposable database.
const databaseUrl = process.env.LUMEN_AUDIT_TEST_DATABASE_URL;
test('PostgreSQL conditional refresh returns only newer committed state across replicas', {
  skip: !databaseUrl,
}, async () => {
  const schema = `lumen_refresh_${randomUUID().replaceAll('-', '')}`;
  const administrator = new Pool({connectionString: databaseUrl});
  const pool = new Pool({connectionString: databaseUrl, options: `-c search_path=${schema}`});
  const persistence = new PostgresStatePersistence('postgresql://unused', {pool});
  try {
    await administrator.query(`CREATE SCHEMA ${schema}`);
    await persistence.initialize();
    assert.equal((await persistence.load())?.version, 0);
    assert.equal(await persistence.load(0), undefined);
    const first = new ControlRepository(persistence);
    const second = new ControlRepository(persistence);
    await Promise.all([first.initialize(), second.initialize()]);
    await first.mutate((state) => {
      state.households.push({id: 'first', name: 'First', createdAt: ''});
    });
    assert.equal((await persistence.load(0))?.version, 1);
    assert.equal(await persistence.load(1), undefined);
    await second.refresh();
    assert.equal(second.read((state) => state.households[0]?.id), 'first');
    await second.mutate((state) => {
      state.households.push({id: 'second', name: 'Second', createdAt: ''});
    });
    await first.refresh();
    assert.deepEqual(first.read((state) => state.households.map((home) => home.id)),
      ['first', 'second']);
    await assert.rejects(persistence.save(emptyControlState(), 0), /version conflict/u);
    assert.equal((await persistence.load())?.version, 2);
  } finally {
    await persistence.close();
    await administrator.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await administrator.end();
  }
});
