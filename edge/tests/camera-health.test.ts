import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EdgeStore} from '../services/store.js';
import {SecretStore} from '../services/secret-store.js';
import {CameraSupervisor, type CoreObservationFrame} from '../services/camera-supervisor.js';
import {CloudInferenceClient} from '../services/cloud-inference.js';
import type {PoseDetection, RawVideoFrame} from '../types.js';
import type {CameraCalibration} from '../services/calibration.js';

function deferred<T>() {
  let resolve: (value: T) => void = () => {throw new Error('Uninitialized deferred.');};
  let reject: (error: Error) => void = () => {throw new Error('Uninitialized deferred.');};
  const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const calibration: CameraCalibration = {homographyImageToWorld: [1,0,0,0,1,0,0,0,1],
  homographyWorldToImage: [1,0,0,0,1,0,0,0,1], floorY: 0,
  forwardWorld: [0,0,1], rightWorld: [1,0,0], reprojectionErrorPixels: 0};

async function fixture(t: TestContext, cloud = false) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-camera-health-'));
  const store = new EdgeStore(join(directory, 'db'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'));
  const secretRef = 'camera-source';
  await secrets.set(secretRef, JSON.stringify({stream_uri: 'rtsp://127.0.0.1/synthetic'}));
  const runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
  runtime.upsertHome({id: 'home', name: 'Home'});
  store.upsertCamera({homeId: 'home', id: 'camera', name: 'Camera', sourceKind: 'rtsp',
    sourceAddress: '', secretRef, state: 'offline', calibrated: true,
    cloudFallbackAllowed: cloud, cloudFallbackActive: false, sampleFps: 5, observedAt: 0});
  let next = deferred<RawVideoFrame>(), now = 0, inferenceCalls = 0;
  const ready = deferred<void>();
  let infer: () => Promise<readonly PoseDetection[]> = async () => [];
  let submit: (value: CoreObservationFrame) => Promise<void> = async () => {};
  const worker = generateKeyPairSync('x25519');
  const pem = worker.publicKey.export({format: 'pem', type: 'spki'});
  const cloudInference = new CloudInferenceClient({endpoint: 'https://worker.invalid/infer',
    workerPublicKeyPem: String(pem), accessToken: 'fixture', edgeId: 'edge'});
  t.mock.method(cloudInference, 'infer', async () => []);
  const stateWrites = t.mock.method(runtime, 'updateCameraState');
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  const supervisor = new CameraSupervisor({runtime, secrets, homeId: 'home',
    cloudInference, calibrations: {calibration: async () => calibration},
    inference: {infer: async () => {inferenceCalls++; return await infer();}},
    nowMonotonicMs: () => now, sink: {submit: async (value) => await submit(value)},
    decoderFactory: () => {ready.resolve(); return {frames: async function* (signal) {
      while (!signal?.aborted) {const value = await next.promise; next = deferred<RawVideoFrame>(); yield value;}
    }};},
  });
  supervisor.start();
  await ready.promise;
  await settle();
  t.after(async () => {
    supervisor.stop(); next.resolve(frame(now)); await settle(); runtime.stop(); store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  function frame(ms: number): RawVideoFrame {
    return {cameraId: 'camera', sequence: ms, capturedAtMonotonicNs: BigInt(ms) * 1_000_000n,
      width: 640, height: 640, rgb: new Uint8Array(0)};
  }
  return {runtime, store, supervisor, stateWrites, cloudInference,
    current: () => runtime.camera('home', 'camera'),
    calls: () => inferenceCalls,
    infer: (value: typeof infer) => {infer = value;},
    submit: (value: typeof submit) => {submit = value;},
    advance: async (ms: number) => {now = ms; t.mock.timers.tick(200); await settle();},
    send: async (ms: number) => {now = ms; next.resolve(frame(ms)); await settle(); t.mock.timers.tick(200); await settle();},
  };
}

test('camera stays connecting without data, recovers after fresh local delivery and skips stale inference', async (t) => {
  const value = await fixture(t);
  assert.equal(value.current()?.state, 'connecting');
  await value.send(200);
  assert.equal(value.current()?.state, 'online');
  await value.send(200);
  assert.equal(value.current()?.state, 'degraded');
  assert.equal(value.calls(), 1);
  await value.send(600);
  assert.equal(value.current()?.state, 'online');
  assert.match(value.current()?.diagnostic ?? '', /restored/u);
  const writes = value.stateWrites.mock.callCount();
  await value.send(800);
  assert.equal(value.stateWrites.mock.callCount(), writes);
});

test('failed core A degrades with B already queued, then successful B restores', async (t) => {
  const value = await fixture(t), first = deferred<void>(), second = deferred<void>();
  value.submit(async (frame) => await (frame.monotonicMs === 200 ? first.promise : second.promise));
  await value.send(200); await value.send(400);
  first.reject(new Error('core failure')); await settle();
  assert.equal(value.current()?.state, 'degraded');
  second.resolve(); await settle();
  assert.equal(value.current()?.state, 'online');
});

test('old core success cannot erase a newer inference failure or stop', async (t) => {
  const value = await fixture(t), first = deferred<void>();
  value.submit(async () => await first.promise);
  await value.send(200);
  value.infer(async () => {throw new Error('local model failed');});
  await value.send(400);
  assert.equal(value.current()?.state, 'degraded');
  first.resolve(); await settle();
  assert.equal(value.current()?.state, 'degraded');
  assert.match(value.current()?.diagnostic ?? '', /local model failed/u);
  value.supervisor.stop();
});

test('older local success preserves newer cloud fallback until a new local delivery succeeds', async (t) => {
  const value = await fixture(t, true), first = deferred<void>(), local = deferred<void>();
  value.submit(async (frame) => {if (frame.monotonicMs === 200) await first.promise;
    if (frame.monotonicMs === 600) await local.promise;});
  await value.send(200);
  value.infer(async () => {throw new Error('local unavailable');});
  await value.send(400);
  first.resolve(); await settle();
  assert.equal(value.current()?.state, 'degraded');
  assert.equal(value.current()?.cloudFallbackActive, true);
  value.infer(async () => []); await value.send(600);
  assert.equal(value.current()?.state, 'degraded');
  local.resolve(); await settle();
  assert.equal(value.current()?.state, 'online');
  assert.equal(value.current()?.cloudFallbackActive, false);
});

test('stop fences a pending successful delivery from changing camera health', async (t) => {
  const value = await fixture(t), pending = deferred<void>();
  value.submit(async () => await pending.promise); await value.send(200);
  value.supervisor.stop(); const writes = value.stateWrites.mock.callCount();
  pending.resolve(); await settle();
  assert.equal(value.stateWrites.mock.callCount(), writes);
});

test('a frame that becomes stale during inference is still rejected after await', async (t) => {
  const value = await fixture(t), inference = deferred<readonly PoseDetection[]>();
  const submitted: number[] = [];
  value.infer(async () => await inference.promise);
  value.submit(async (frame) => {submitted.push(frame.monotonicMs);});
  await value.send(200);
  await value.advance(1600);
  inference.resolve([]); await settle();
  assert.deepEqual(submitted, [1400]);
  assert.equal(value.current()?.state, 'degraded');
});

test('silence marks a stalled decoder offline without inventing a frame time', async t => {
  const value = await fixture(t);
  const frames: CoreObservationFrame[] = [];
  value.submit(async frame => {frames.push(frame);});
  assert.equal(value.current()?.lastFrameAt, undefined);
  await value.send(200);
  const lastFrame = value.current()?.lastFrameAt;
  assert.ok(lastFrame && lastFrame > 0);
  assert.equal(frames[0]?.coverage, undefined);
  await value.advance(3_199);
  assert.equal(value.current()?.state, 'online');
  await value.advance(3_200);
  assert.equal(value.current()?.state, 'offline');
  assert.equal(value.current()?.lastFrameAt, lastFrame);
  assert.equal(value.current()?.cloudFallbackActive, false);
  assert.equal(frames.at(-1)?.coverage, 'missing');
  const writes = value.stateWrites.mock.callCount();
  await value.advance(3_600);
  assert.equal(value.stateWrites.mock.callCount(), writes);
});

test('steady camera reports use a bounded heartbeat instead of a durable write per frame', async t => {
  const value = await fixture(t);
  await value.send(200);
  const initial = value.stateWrites.mock.callCount();
  for (let at = 400; at <= 10_000; at += 200) await value.send(at);
  assert.equal(value.stateWrites.mock.callCount(), initial);
  await value.send(10_200);
  assert.equal(value.stateWrites.mock.callCount(), initial + 1);
  assert.equal(value.store.camera('home', 'camera')?.lastFrameAt, value.current()?.lastFrameAt);
});

for (const restore of [false, true]) {
  test(`a late cloud reply cannot survive consent revocation (reapproved=${restore})`, async t => {
    const value = await fixture(t, true);
    const pending = deferred<readonly PoseDetection[]>();
    const requested = deferred<AbortSignal>();
    const frames: CoreObservationFrame[] = [];
    value.submit(async frame => {frames.push(frame);});
    value.infer(async () => {throw new Error('Local model unavailable');});
    t.mock.method(value.cloudInference, 'infer', async (_home: string, _camera: string,
      _frame: RawVideoFrame, signal?: AbortSignal) => {
      assert.ok(signal);
      requested.resolve(signal);
      return await pending.promise;
    });
    await value.send(200);
    const signal = await requested.promise;
    assert.equal(value.current()?.cloudFallbackActive, true);
    await value.runtime.setCameraCloudFallback('home', 'camera', false, 'revoke-cloud', 0);
    assert.equal(signal.aborted, true);
    if (restore) await value.runtime.setCameraCloudFallback('home', 'camera', true, 'approve-again', 1);
    const after = value.current();
    pending.resolve([]);
    await settle();
    await value.advance(400);
    assert.deepEqual(value.current(), after);
    assert.equal(value.current()?.cloudFallbackActive, false);
    assert.deepEqual(frames, [], 'even an empty old result must not become absence evidence');
    value.infer(async () => []);
    await value.send(600);
    assert.equal(value.current()?.state, 'online', 'owner revocation does not prevent local recovery');
  });
}
