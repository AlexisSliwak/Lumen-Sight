import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {OnvifClient} from '../services/onvif.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

const source = {cameraId: 'camera', name: 'Camera', kind: 'rtsp' as const,
  address: 'rtsp://camera.local/original'};

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-camera-binding-'));
  const store = new EdgeStore(join(directory, 'db.sqlite'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 9).toString('base64'));
  const runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
  runtime.upsertHome({id: 'home', name: 'Home'});
  const original = await runtime.connectCamera('home', source, 'initial-binding', 0);
  const originalSecret = await secrets.get(original.secretRef);
  t.after(() => { runtime.stop(); store.close(); rmSync(directory, {recursive: true, force: true}); });
  return {directory, store, secrets, runtime, original, originalSecret};
}

for (const failure of ['profiles', 'secret', 'catalog', 'receipt', 'revision'] as const) {
  test(`failed camera ${failure} replacement preserves the current binding and credential`, async t => {
    const f = await fixture(t);
    const events = f.store.pendingEvents();
    const actualSet = f.secrets.set.bind(f.secrets);
    if (failure === 'profiles') t.mock.method(OnvifClient.prototype, 'profiles', async () => {
      throw new Error('Synthetic profile rejection');
    });
    if (failure === 'secret' || failure === 'revision') t.mock.method(f.secrets, 'set', async (ref: string, value: string) => {
      await actualSet(ref, value);
      if (failure === 'secret') throw new Error('Synthetic secret publication failure');
      const home = f.store.home('home'); assert.ok(home);
      f.store.upsertHome({...home, configRevision: 1});
    });
    if (failure === 'catalog') t.mock.method(f.store, 'upsertCamera', () => { throw new Error('Synthetic catalog failure'); });
    if (failure === 'receipt') t.mock.method(f.store, 'recordCommand', () => { throw new Error('Synthetic receipt failure'); });
    const input = failure === 'profiles' ? {...source, kind: 'onvif' as const,
      address: 'http://camera.local', username: 'synthetic', password: 'rejected'} :
      {...source, address: 'rtsp://camera.local/replacement'};
    await assert.rejects(f.runtime.connectCamera('home', input, 'failed-replacement', 0));
    assert.deepEqual(f.runtime.camera('home', 'camera'), f.original);
    assert.equal(await f.secrets.get(f.original.secretRef), f.originalSecret);
    assert.deepEqual(f.store.pendingEvents(), events);
    assert.equal(f.store.commandResult('failed-replacement'), undefined);
    assert.deepEqual(readdirSync(join(f.directory, 'secrets')), [`${f.original.secretRef}.secret`]);
  });
}

test('a concurrent successful binding cannot be overwritten by an older prepared credential', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const actualSet = f.secrets.set.bind(f.secrets);
  let first = true;
  t.mock.method(f.secrets, 'set', async (ref: string, value: string) => {
    await actualSet(ref, value);
    if (first) { first = false; entered.resolve(); await release.promise; }
  });
  const older = f.runtime.connectCamera('home', {...source, address: 'rtsp://camera.local/older'}, 'older-replacement', 0);
  const rejected = assert.rejects(older, /binding changed/);
  try {
    await entered.promise;
    const newer = await f.runtime.connectCamera('home', {...source, address: 'rtsp://camera.local/newer'}, 'newer-replacement', 0);
    release.resolve(); await rejected;
    assert.deepEqual(f.runtime.camera('home', 'camera'), newer);
    assert.match(await f.secrets.get(newer.secretRef), /camera.local\/newer/);
    assert.deepEqual(readdirSync(join(f.directory, 'secrets')), [`${newer.secretRef}.secret`]);
    assert.equal(f.store.commandResult('older-replacement'), undefined);
  } finally { release.resolve(); await rejected; }
});

test('successful credential publication survives reopen and replay, with cleanup failure contained', async t => {
  const f = await fixture(t);
  t.mock.method(f.secrets, 'remove', async () => { throw new Error('Synthetic cleanup failure'); });
  const input = {...source, address: 'rtsp://camera.local/replacement'};
  const updated = await f.runtime.connectCamera('home', input, 'successful-replacement', 0);
  assert.notEqual(updated.secretRef, f.original.secretRef);
  assert.match(await f.secrets.get(updated.secretRef), /camera.local\/replacement/);
  assert.deepEqual(await f.runtime.connectCamera('home', input, 'successful-replacement', 0), updated);
  const reopened = new EdgeStore(join(f.directory, 'db.sqlite'));
  try {
    const runtime = new EdgeRuntime({edgeId: 'edge', store: reopened, secrets: f.secrets});
    assert.deepEqual(runtime.camera('home', 'camera'), updated);
    assert.deepEqual(await runtime.connectCamera('home', input, 'successful-replacement', 0), updated);
    runtime.stop();
  } finally { reopened.close(); }
});

test('camera publication waits for world preparation before retiring the old credential', async t => {
  const f = await fixture(t);
  const release = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const actualSet = f.secrets.set.bind(f.secrets);
  t.mock.method(f.secrets, 'set', async (ref: string, value: string) => {
    await actualSet(ref, value); prepared.resolve();
  });
  const synchronization = f.store.serializeWorldMutation('home', async () => {
    await release.promise;
  });
  let published = false;
  const replacement = f.runtime.connectCamera('home', {...source,
    address: 'rtsp://camera.local/replacement'}, 'after-world-rollback', 0)
    .then(value => { published = true; return value; });
  try {
    await prepared.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(published, false);
    assert.equal(await f.secrets.get(f.original.secretRef), f.originalSecret);
    release.resolve(); await synchronization;
    const updated = await replacement;
    assert.deepEqual(f.runtime.camera('home', 'camera'), updated);
    assert.match(await f.secrets.get(updated.secretRef), /camera.local\/replacement/);
  } finally { release.resolve(); await synchronization; await replacement; }
});
