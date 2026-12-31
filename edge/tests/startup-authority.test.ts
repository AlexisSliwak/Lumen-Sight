import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {fnv1a64} from '../managed-records.js';
import {worldHomeKey} from '../services/active-world.js';
import {EdgeStore} from '../services/store.js';

const managed = {LUMEN_EDGE_ID: 'synthetic-edge', LUMEN_EDGE_SESSION_TOKEN: 'synthetic-session',
  LUMEN_CLOUD_EDGE_URL: 'wss://controller.invalid/api/v2/events'};

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lumen-startup-authority-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const directory = join(root, 'data');
  const seed = join(root, 'seed');
  await mkdir(seed);
  const records = Buffer.from('property 1 0 3 1 3 0 0 0 5 0 0 0 0 5\n');
  await writeFile(join(seed, 'managed.lmc'), records);
  await writeFile(join(seed, 'manifest.json'), JSON.stringify({
    schema_version: 3, checksums: {'managed.lmc': fnv1a64(records)},
  }));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('LUMEN_')));
  const start = async (variables: NodeJS.ProcessEnv) => {
    const {stdout} = await promisify(execFile)(process.execPath, [
      '--import', new URL('./fixtures/startup-ports.js', import.meta.url).href,
      fileURLToPath(new URL('../main.js', import.meta.url)),
    ], {windowsHide: true, timeout: 10_000, env: {
      ...environment, LUMEN_EDGE_DATA_DIR: directory, LUMEN_EDGE_SIMULATION: 'true',
      LUMEN_EDGE_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'), LUMEN_EDGE_LOCAL_TOKEN: 'fixture',
      ...variables,
    }});
    assert.match(stdout, /listening on/u);
  };
  const inspect = () => {
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    try {
      return {homes: store.listHomes(), leased: store.activeLease()};
    } finally {
      store.close();
    }
  };
  return {start, inspect, directory, seed: {LUMEN_EDGE_HOME_ID: 'home', LUMEN_WORLD_PATH: seed}};
}

test('the emergency lease setting survives coordinator readiness, reconnect and restart', async t => {
  const {start, inspect} = await setup(t);
  await start(managed);
  assert.equal(inspect().leased, true);
  for (let attempt = 0; attempt < 2; attempt++) {
    await start({...managed, LUMEN_EDGE_ACTIVE_LEASE: 'false'});
    assert.equal(inspect().leased, false);
  }
  await start(managed);
  assert.equal(inspect().leased, true);
});

test('a misspelled emergency setting cannot silently start with an active controller lease', async t => {
  const {start, inspect} = await setup(t);
  for (const lease of ['flase', '0', 'TRUE', 'false ']) {
    await assert.rejects(start({...managed, LUMEN_EDGE_ACTIVE_LEASE: lease}), /LUMEN_EDGE_ACTIVE_LEASE/u);
  }
  await start({...managed, LUMEN_EDGE_ACTIVE_LEASE: ''});
  assert.equal(inspect().leased, true);
});

test('a standalone seed initializes one Shadow property after validation and preserves it on restart', async t => {
  const {start, inspect, seed} = await setup(t);
  await start(seed);
  const first = inspect();
  assert.equal(first.leased, false);
  assert.equal(first.homes.length, 1);
  assert.equal(first.homes[0]?.id, 'home');
  assert.equal(first.homes[0]?.lifecycle, 'shadow');
  assert.equal(first.homes[0]?.worldRevision, 0);
  assert.equal(first.homes[0]?.configRevision, 0);
  await start(seed);
  assert.deepEqual(inspect(), first);
});

test('an invalid seed cannot leave a property behind or replace a managed home', async t => {
  const {start, inspect, seed} = await setup(t);
  await assert.rejects(start({...managed, ...seed}), /standalone/u);
  assert.deepEqual(inspect().homes, []);
  await writeFile(join(seed.LUMEN_WORLD_PATH, 'managed.lmc'), 'invalid');
  await assert.rejects(start(seed), /checksum/u);
  assert.deepEqual(inspect().homes, []);
  await start(managed);
  assert.deepEqual(inspect().homes, []);
});

test('startup accepts a forced lease only in explicit simulation', async t => {
  const {start, inspect} = await setup(t);
  await assert.rejects(start({LUMEN_EDGE_ACTIVE_LEASE: 'true', LUMEN_EDGE_SIMULATION: 'false'}), /simulation-only/u);
  assert.equal(inspect().leased, false);
  await start({LUMEN_EDGE_ACTIVE_LEASE: 'true'});
  assert.equal(inspect().leased, true);
});

test('a partial seed or mixed pairing request fails before accepting any claim', async t => {
  const {start, inspect, seed} = await setup(t);
  await assert.rejects(start({LUMEN_WORLD_PATH: seed.LUMEN_WORLD_PATH}), /requires both/u);
  await assert.rejects(start({LUMEN_EDGE_HOME_ID: seed.LUMEN_EDGE_HOME_ID}), /requires both/u);
  await assert.rejects(start({...seed, LUMEN_EDGE_PAIRING_CODE: 'fixture'}), /standalone/u);
  assert.deepEqual(inspect().homes, []);
});

test('a saved local revision takes precedence over its original standalone seed', async t => {
  const {start, inspect, seed, directory} = await setup(t);
  await start(seed);
  const digest = 'a'.repeat(64);
  const cached = join(directory, 'worlds', digest);
  await cp(seed.LUMEN_WORLD_PATH, cached, {recursive: true});
  await writeFile(join(cached, 'marker'), 'saved');
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  try {
    const home = store.home('home');
    assert.ok(home);
    store.upsertHome({...home, name: 'Renamed', worldRevision: 1});
    store.setWorldDigest('home', digest);
  } finally {
    store.close();
  }
  await writeFile(join(seed.LUMEN_WORLD_PATH, 'managed.lmc'), 'seed no longer valid');
  await start(seed);
  const current = inspect();
  assert.equal(current.homes[0]?.worldRevision, 1);
  assert.equal(current.homes[0]?.name, 'Renamed');
  assert.equal(await readFile(join(directory, 'active-worlds', worldHomeKey('home'), 'marker'), 'utf8'), 'saved');
});
