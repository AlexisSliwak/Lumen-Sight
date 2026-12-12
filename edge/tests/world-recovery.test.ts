import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {materializeActiveWorld, prepareActiveWorld, worldHomeKey} from '../services/active-world.js';
import {EdgeStore} from '../services/store.js';
import {WorldCache} from '../services/world-cache.js';
import {pruneInterruptedWorldWrites} from '../services/world-recovery.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lumen-world-recovery-'));
  const home = 'home-1';
  const key = worldHomeKey(home);
  const store = new EdgeStore(join(root, 'edge.sqlite'));
  t.after(async () => {
    store.close();
    await rm(root, {recursive: true, force: true});
  });
  const worlds = join(root, 'worlds');
  const cache = new WorldCache(worlds, {fetchWorld: async () => assert.fail('unexpected download')});
  const current = join(root, 'valid');
  const active = join(root, 'active-worlds');
  const authored = join(root, 'world-outbox', 'authored', key);
  const reconstructed = join(root, 'reconstruction', 'world-outbox', home);
  for (const directory of [worlds, current, authored, reconstructed]) await mkdir(directory, {recursive:true});
  await writeFile(join(current, 'marker'), 'committed');
  await materializeActiveWorld(root, home, current);
  store.upsertHome({id:home, name:'Home', lifecycle:'shadow', worldRevision:2, configRevision:1, eventSequence:0});
  for (const content of ['prior', 'current']) {
    const digest = createHash('sha256').update(content).digest('hex');
    await writeFile(join(worlds, digest + '.bundle'), content);
    store.setWorldDigest(home, digest);
  }
  const prune = () => pruneInterruptedWorldWrites(root, home, store, cache);
  return {root, home, key, worlds, current, active, authored, reconstructed, store, cache, prune};
}

test('restart removes abandoned swaps and archives only for the restored home, preserving the upload queue', async t => {
  const {root, home, key, current, active, authored, reconstructed, store, cache, prune} = await fixture(t);
  const read = t.mock.method(cache, 'bundle');
  await prune();
  assert.equal(read.mock.callCount(), 0, 'a clean restart must not rehash the archives');
  const next = join(root, 'candidate');
  await mkdir(next);
  await writeFile(join(next, 'marker'), 'uncommitted');
  await prepareActiveWorld(root, home, next); // Simulate losing the process before the metadata commit.
  await materializeActiveWorld(root, home, current);
  await mkdir(join(active, key + '.next-' + randomUUID()));
  const other = worldHomeKey('home-2') + '.previous-' + randomUUID();
  const unrelated = key + '.previous-personal-copy';
  for (const name of [other, unrelated]) await mkdir(join(active, name));
  const queued = '0000000000000002-' + 'b'.repeat(64) + '.lumenworld';
  const abandoned = '0000000000000003-' + 'c'.repeat(64) + '.lumenworld';
  for (const name of [queued, abandoned, abandoned + '.tmp-42-10', 'notes']) {
    await writeFile(join(authored, name), name);
  }
  store.enqueueWorldCommit({homeId: home, baseRevision:1, worldRevision:2, archivePath:join(authored, queued)});
  await writeFile(join(reconstructed, '1.lumenworld.tar'), 'queued');
  store.enqueueWorldCommit({homeId:home, baseRevision:0, worldRevision:1,
    archivePath:join(reconstructed, '1.lumenworld.tar')});
  await writeFile(join(reconstructed, '3.lumenworld.tar.tmp-42'), 'interrupted');
  await prune();
  assert.equal(read.mock.callCount(), 2);
  await prune();
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual((await readdir(active)).sort(), [key, other, unrelated].sort());
  assert.equal(await readFile(join(active, key, 'marker'), 'utf8'), 'committed');
  assert.deepEqual((await readdir(authored)).sort(), [queued, 'notes']);
  assert.deepEqual(await readdir(reconstructed), ['1.lumenworld.tar']);
  assert.equal(store.pendingWorldCommits(home).length, 2);
  assert.equal(await readFile(join(authored, queued), 'utf8'), queued);
});

test('cleanup keeps possible recovery copies if either archive is damaged and ignores linked storage', async t => {
  const {key, home, root, active, reconstructed, store, worlds, prune} = await fixture(t);
  const backup = key + '.previous-' + randomUUID();
  await mkdir(join(active, backup));
  for (const digest of [store.worldDigest(home), store.previousWorldDigest(home)]) {
    assert.ok(digest);
    const file = join(worlds, digest + '.bundle');
    const original = await readFile(file);
    await writeFile(file, 'damaged');
    await prune();
    assert.ok((await readdir(active)).includes(backup));
    await writeFile(file, original);
  }
  const separate = join(root, 'unmanaged');
  await mkdir(separate);
  await writeFile(join(separate, '3.lumenworld.tar'), 'keep');
  await rm(reconstructed, {recursive: true});
  await symlink(separate, reconstructed, 'junction');
  const link = key + '.next-' + randomUUID();
  await symlink(separate, join(active, link), 'junction');
  await prune();
  assert.deepEqual((await readdir(active)).sort(), [key, link]);
  assert.equal(await readFile(join(separate, '3.lumenworld.tar'), 'utf8'), 'keep');
});
