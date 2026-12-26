import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import type {EdgeCamera, EdgeLight} from '../types.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

test('device lookups stay home-scoped and fresh across replacement, removal and restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-device-lookups-'));
  const path = join(directory, 'edge.sqlite');
  let store = new EdgeStore(path);
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'));
  let runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
  const camera: EdgeCamera = {homeId: 'first', id: 'same-id', name: 'Camera',
    sourceKind: 'rtsp', sourceAddress: '', secretRef: 'source', state: 'offline',
    calibrated: false, cloudFallbackAllowed: false, cloudFallbackActive: false,
    sampleFps: 5, observedAt: 0};
  const light: EdgeLight = {homeId: 'first', id: 'same-id', name: 'Light',
    entityId: 'light.first', zoneIds: [], outside: false, allowInferredOccupancy: false,
    managed: false, desiredOn: false, reportedState: 'unknown', overrideMode: 'auto',
    connected: false, lastReason: 'none', observedAt: 0};
  try {
    for (const id of ['first', 'second']) runtime.upsertHome({id, name: id});
    store.upsertCamera(camera);
    store.upsertCamera({...camera, homeId: 'second', name: 'Other camera'});
    store.upsertLight(light);
    store.upsertLight({...light, homeId: 'second', entityId: 'light.second'});
    assert.deepEqual(runtime.camera('first', camera.id), camera);
    assert.deepEqual(runtime.cameras('first'), [camera]);
    assert.equal(runtime.camera('second', camera.id)?.name, 'Other camera');
    assert.equal(runtime.camera('first', 'missing'), undefined);
    assert.equal(store.light('second', light.id)?.entityId, 'light.second');
    assert.equal(store.light('first', 'missing'), undefined);
    assert.throws(() => runtime.camera('missing-home', camera.id), /Unknown home/);
    assert.throws(() => runtime.cameras('missing-home'), /Unknown home/);

    // Returned rows are independent values, not an adapter cache that callers can mutate.
    const detached = runtime.camera('first', camera.id);
    assert.ok(detached);
    Object.assign(detached, {name: 'not persisted'});
    assert.equal(runtime.camera('first', camera.id)?.name, 'Camera');
    store.upsertCamera({...camera, secretRef: 'replacement', calibrated: true});
    assert.equal(runtime.camera('first', camera.id)?.secretRef, 'replacement');
    await runtime.updateCameraState('first', camera.id, 'online');
    assert.equal(runtime.camera('first', camera.id)?.state, 'online');
    store.upsertLight({...light, entityId: 'light.rebound'});
    await runtime.setManualMode('first', light.id, 'forced_on', 'fresh-light-mode');
    assert.equal(store.light('first', light.id)?.entityId, 'light.rebound');
    assert.equal(store.light('first', light.id)?.desiredOn, true);
    assert.equal(store.light('second', light.id)?.desiredOn, false);

    store.close();
    store = new EdgeStore(path);
    runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
    assert.equal(runtime.camera('first', camera.id)?.secretRef, 'replacement');
    assert.equal(store.light('first', light.id)?.entityId, 'light.rebound');
    store.removeCamera('first', camera.id);
    store.removeLight('first', light.id);
    assert.equal(runtime.camera('first', camera.id), undefined);
    assert.equal(store.light('first', light.id), undefined);
    assert.throws(() => runtime.calibration('first', camera.id), /Unknown camera/);
    await assert.rejects(runtime.setManualMode('first', light.id, 'auto', 'removed-light-mode'), /Unknown light/);
    assert.equal(runtime.camera('second', camera.id)?.name, 'Other camera');
    assert.equal(store.light('second', light.id)?.entityId, 'light.second');
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
