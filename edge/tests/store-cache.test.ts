import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {DeviceIdentity} from '../services/device-identity.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

test('EdgeStore read cache invalidates on external SQLite writers, rollbacks, and mutations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lumen-edge-cache-'));
  const dbPath = join(dir, 'edge.sqlite');
  const store = new EdgeStore(dbPath);
  const external = new DatabaseSync(dbPath);
  try {
    store.upsertHome({
      id: 'home-1',
      name: 'Alpha',
      lifecycle: 'shadow',
      worldRevision: 1,
      configRevision: 1,
      eventSequence: 0,
    });
    assert.equal(store.home('home-1')?.name, 'Alpha');

    // Mutating returned object must not pollute cached copy.
    const first = store.home('home-1');
    assert.ok(first);
    (first as {name: string}).name = 'MutatedByCaller';
    assert.equal(store.home('home-1')?.name, 'Alpha');

    // Rolled-back transaction must invalidate speculative cache entries.
    assert.throws(() => {
      store.transaction(() => {
        store.upsertCamera({
          id: 'cam-1',
          homeId: 'home-1',
          name: 'Front',
          sourceKind: 'rtsp',
          sourceAddress: 'rtsp://127.0.0.1/front',
          secretRef: 'sec-1',
          state: 'online',
          calibrated: false,
          cloudFallbackAllowed: false,
          cloudFallbackActive: false,
          sampleFps: 5,
          lastFrameAt: 1_700_000_000_000,
          observedAt: 1_700_000_000_000,
        });
        assert.equal(store.camera('home-1', 'cam-1')?.name, 'Front');
        throw new Error('force rollback');
      });
    }, /force rollback/u);
    assert.equal(store.camera('home-1', 'cam-1'), undefined);

    // External SQLite writer modifying homes must be observed immediately.
    external.prepare('UPDATE homes SET name=? WHERE id=?').run('ExternalBeta', 'home-1');
    assert.equal(store.home('home-1')?.name, 'ExternalBeta');
  } finally {
    external.close();
    store.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('DeviceIdentity caches parsed keys, raw public key, and fingerprint consistently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lumen-edge-identity-'));
  try {
    const secrets = new SecretStore(join(dir, 'secrets'), Buffer.alloc(32, 7).toString('base64'));
    const identity = await DeviceIdentity.loadOrCreate(secrets);
    const challenge = Buffer.alloc(32, 42);
    const sig1 = identity.signChallenge(challenge);
    const sig2 = identity.signChallenge(challenge);
    assert.equal(sig1, sig2);
    assert.equal(identity.rawPublicKey(), identity.rawPublicKey());
    assert.equal(identity.fingerprint(), identity.fingerprint());
    assert.equal(identity.fingerprint().length, 64);

    // Reloaded identity produces identical signature, raw key, and fingerprint.
    const reloaded = await DeviceIdentity.loadOrCreate(secrets);
    assert.equal(reloaded.signChallenge(challenge), sig1);
    assert.equal(reloaded.rawPublicKey(), identity.rawPublicKey());
    assert.equal(reloaded.fingerprint(), identity.fingerprint());
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
