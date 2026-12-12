import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import {DeviceIdentity} from '../services/device-identity.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

test('session summaries follow durable state, cancellation, expiry and capture ID reuse', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-session-'));
  const path = join(directory, 'capture.sqlite');
  const frames = join(directory, 'frames');
  let spool = new CaptureSpool(path, frames, {retentionMs: 100});
  try {
    assert.throws(() => spool.session('missing'), /Unknown capture/);
    assert.throws(() => spool.session('..'), /unsupported characters/);
    spool.start('capture', 'first', 1000);
    assert.deepEqual(spool.session('capture'), {captureId: 'capture', homeId: 'first', state: 'open'});
    spool.finish('capture', 1001);
    spool.close();
    spool = new CaptureSpool(path, frames, {retentionMs: 100});
    assert.deepEqual(spool.session('capture'), {captureId: 'capture', homeId: 'first', state: 'complete'});
    spool.purgeCompleted('capture', 1002);
    assert.throws(() => spool.session('capture'), /Unknown capture/);
    spool.start('capture', 'second', 1003);
    assert.equal(spool.session('capture').homeId, 'second');
    spool.cancel('capture', 1004);
    assert.equal(spool.session('capture').state, 'cancelled');
    assert.equal(spool.prune(1105), 1);
    assert.throws(() => spool.session('capture'), /Unknown capture/);
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('chunk admission avoids acknowledgement history while GET retains complete replay data', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-session-api-'));
  const captures = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'));
  const runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
  runtime.upsertHome({id: 'home', name: 'Home'});
  captures.start('capture', 'home');
  const api = new EdgeApi({runtime, captures,
    identity: await DeviceIdentity.loadOrCreate(secrets), bearerToken: 'test-admin', host: '127.0.0.1', port: 0});
  const address = await api.listen();
  const base = `http://${address.host}:${address.port}/api/v2/homes/home/captures/capture`;
  const data = Buffer.from('frame');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const headers = {authorization: 'Bearer test-admin'};
  const resume = t.mock.method(captures, 'resume');
  try {
    for (const sequence of [0, 1]) {
      const chunk = await fetch(`${base}/frames/frame-${sequence}/chunks/0`, {method: 'PUT',
        headers: {...headers, 'x-lumen-frame-sequence': String(sequence), 'x-lumen-chunk-sha256': sha256},
        body: data});
      assert.equal(chunk.status, 200);
      await chunk.json();
      const complete = await fetch(`${base}/frames/frame-${sequence}/complete`, {method: 'POST',
        headers: {...headers, 'content-type': 'application/json'},
        body: JSON.stringify({sequence, chunk_hashes: [sha256], metadata: {metric_depth: false}})});
      assert.equal(complete.status, 200);
      await complete.json();
    }
    assert.equal(resume.mock.callCount(), 0, 'upload admission must not materialize a growing acknowledgement history');
    const get = await fetch(base, {headers});
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), {capture_id: 'capture', home_id: 'home', state: 'open',
      acknowledged: [0, 1].map((sequence) => ({frame_id: `frame-${sequence}`, frame_sequence: sequence, chunk_indexes: [0]}))});
    assert.equal(resume.mock.callCount(), 1);
    const foreign = await fetch(base.replace('/homes/home/', '/homes/other/'), {headers});
    const absent = await fetch(base.replace('/captures/capture', '/captures/missing'), {headers});
    assert.equal(foreign.status, 404);
    assert.equal(absent.status, 404);
    assert.deepEqual(await foreign.json(), await absent.json());
    assert.equal(resume.mock.callCount(), 1);
  } finally {
    await api.close();
    runtime.stop();
    store.close();
    captures.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
