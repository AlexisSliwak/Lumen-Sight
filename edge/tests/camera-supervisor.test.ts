import assert from 'node:assert/strict';
import test from 'node:test';
import type {EdgeRuntime} from '../runtime.js';
import type {EdgeCamera, PoseDetection, RawVideoFrame} from '../types.js';
import {CameraSupervisor, type CoreObservationFrame} from '../services/camera-supervisor.js';
import type {CameraCalibration} from '../services/calibration.js';
import {solvePlanarCalibration} from '../services/calibration.js';
import type {SecretStore} from '../services/secret-store.js';

const camera: EdgeCamera = {
  homeId: 'home-1', id: 'camera-1', name: 'Camera', sourceKind: 'rtsp',
  sourceAddress: '', secretRef: 'camera-source', state: 'offline',
  calibrated: true, cloudFallbackAllowed: false, cloudFallbackActive: false,
  sampleFps: 5, observedAt: 0,
};
const calibration: CameraCalibration = {
  homographyImageToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  homographyWorldToImage: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  floorY: 0, forwardWorld: [0, 0, 1], rightWorld: [1, 0, 0],
  reprojectionErrorPixels: 0,
};

for (const otherHome of [false, true]) {
  test(`a previous deadline cannot cut short a fresh fusion epoch (other home=${otherHome})`, async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const first = {...camera, id: 'first', homeId: otherHome ? 'remote' : camera.homeId};
    const second = {...camera, id: 'second'};
    const input = fixture([first, camera, second]);
    const submitted: CoreObservationFrame[] = [];
    const points = Array.from({length: 17}, () => ({x: 1, y: 1, confidence: 1}));
    const supervisor = new CameraSupervisor({...input,
      inference: {infer: async () => [{score: 1, bounds: [0, 0, 2, 2], keypoints: points}]},
      decoderFactory: id => ({frames: async function* () {
        yield {...frame(id), capturedAtMonotonicNs: id === first.id ? 200_000_000n : 400_000_000n};
      }}),
      sink: {submit: async value => { submitted.push(value); }},
    });
    const deliver = async (source: EdgeCamera) => {
      supervisor.startCamera(source);
      await new Promise(resolve => setImmediate(resolve));
    };
    try {
      await deliver(first);
      t.mock.timers.tick(190);
      await deliver(camera);
      t.mock.timers.tick(10);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(submitted.map(value => value.monotonicMs), [200]);
      t.mock.timers.tick(20);
      await deliver(second);
      t.mock.timers.tick(169);
      assert.equal(submitted.length, 1);
      t.mock.timers.tick(1);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(submitted.map(value => value.monotonicMs), [200, 400]);
      assert.deepEqual(submitted[1]?.observations.map(value => value.cameraId), [camera.id, second.id]);
    } finally { supervisor.stop(); }
  });
}

test('out-of-order inference drains the older batch first and stop cancels every deadline', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const older = {...camera, id: 'older'};
  const other = {...camera, id: 'other', homeId: 'other-home'};
  const input = fixture([camera, older, other]);
  const submitted: number[] = [];
  const supervisor = new CameraSupervisor({...input,
    inference: {infer: async () => []},
    decoderFactory: id => ({frames: async function* () {
      yield {...frame(id), capturedAtMonotonicNs: id === older.id ? 200_000_000n : 400_000_000n};
    }}),
    sink: {submit: async value => { submitted.push(value.monotonicMs); }},
  });
  try {
    supervisor.startCamera(camera);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
    supervisor.startCamera(older);
    supervisor.startCamera(other);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(submitted, [200, 400]);
    supervisor.stop();
    t.mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(submitted, [200, 400]);
  } finally { supervisor.stop(); }
});

for (const empty of [false, true]) {
  test(`a same-camera burst replaces its complete epoch frame (empty=${empty})`, async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const secondCamera = {...camera, id: 'camera-2'};
    const input = fixture([camera, secondCamera]);
    const submitted: CoreObservationFrame[] = [];
    const supervisor = new CameraSupervisor({...input,
      inference: {infer: async (value) => value.cameraId === camera.id && value.sequence === 1 && empty ? [] : [{
        score: 1, bounds: [0, 0, 20, 20],
        keypoints: Array.from({length: 17}, () => ({x: value.sequence === 0 ? 1 : 10, y: 1, confidence: 1})),
      }]},
      decoderFactory: (cameraId) => ({frames: async function* () {
        for (let sequence = 0; sequence < (cameraId === camera.id ? 2 : 1); sequence++) {
          yield {...frame(cameraId, sequence), capturedAtMonotonicNs: BigInt(200 + sequence) * 1_000_000n};
        }
      }}),
      sink: {submit: async (value) => {submitted.push(value);}},
    });
    try {
      supervisor.startCamera(camera);
      supervisor.startCamera(secondCamera);
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(199);
      assert.equal(submitted.length, 0, 'replacement must preserve the original flush deadline');
      t.mock.timers.tick(1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0]?.monotonicMs, 200);
      assert.deepEqual(submitted[0]?.observations.filter((value) => value.cameraId === camera.id).map((value) => value.position),
        empty ? [] : [[10, 0, 1]]);
      assert.deepEqual(submitted[0]?.observations.filter((value) => value.cameraId === secondCamera.id).map((value) => value.position), [[1, 0, 1]]);
    } finally {supervisor.stop();}
  });
}
function frame(cameraId: string, sequence = 0): RawVideoFrame {
  return {cameraId, sequence, capturedAtMonotonicNs: BigInt(sequence + 1) * 1_000_000_000n,
    width: 640, height: 640, rgb: new Uint8Array(0)};
}
function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return {promise, resolve};
}
function fixture(cameras: readonly EdgeCamera[] = [camera]) {
  const states: string[] = [];
  const runtime = {
    listHomes: () => [...new Set(cameras.map((item) => item.homeId))].map((id) => ({id})),
    cameras: (homeId: string) => cameras.filter((item) => item.homeId === homeId),
    camera: (homeId: string, cameraId: string) => cameras.find((item) =>
      item.homeId === homeId && item.id === cameraId),
    noteDecodedFrame: () => {},
    updateCameraState: async (_homeId: string, _cameraId: string, state: string) => {
      states.push(state);
      return camera;
    },
  } as unknown as EdgeRuntime;
  const secrets = {get: async () => JSON.stringify({stream_uri: 'rtsp://127.0.0.1/synthetic'})} as unknown as SecretStore;
  return {states, runtime, secrets, calibrations: {calibration: async () => calibration}};
}

test('a decoded camera row is reused only until the next asynchronous boundary', async t => {
  const cameras = [{...camera}];
  const input = fixture(cameras);
  const reads = t.mock.method(input.runtime, 'camera');
  const decoded = t.mock.method(input.runtime, 'noteDecodedFrame');
  const submitted: CoreObservationFrame[] = [];
  let initial = 0;
  let atInference = 0;
  const supervisor = new CameraSupervisor({...input,
    inference: {infer: async () => {
      atInference = reads.mock.callCount();
      cameras[0] = {...camera, secretRef: 'another-source'};
      return [];
    }},
    decoderFactory: id => ({frames: async function* () {
      initial = reads.mock.callCount();
      yield frame(id);
    }}),
    sink: {submit: async value => {submitted.push(value);}},
  });
  try {
    supervisor.startCamera(camera);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(decoded.mock.callCount(), 1);
    assert.equal(atInference - initial, 1, 'one source check should also supply the decoded camera');
    assert.ok(reads.mock.callCount() > atInference, 'inference must be followed by another source check');
    assert.deepEqual(submitted, []);
    assert.deepEqual(input.states, ['connecting']);
  } finally { supervisor.stop(); }
});

test('stopping a camera fences inference already in flight and discards pending epochs', async () => {
  const input = fixture();
  const entered = deferred<void>();
  const inference = deferred<readonly PoseDetection[]>();
  const submitted: CoreObservationFrame[] = [];
  const supervisor = new CameraSupervisor({
    ...input, epochMs: 10,
    inference: {infer: async () => { entered.resolve(); return await inference.promise; }},
    decoderFactory: () => ({frames: async function* () { yield frame(camera.id); }}),
    sink: {submit: async (value) => { submitted.push(value); }},
  });
  supervisor.startCamera(camera);
  await entered.promise;
  supervisor.stop();
  const stoppedStates = input.states.length;
  inference.resolve([]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(submitted, []);
  assert.equal(input.states.length, stoppedStates);
});

test('an old camera run cannot unregister the replacement started after stop', async () => {
  const input = fixture();
  const firstEntered = deferred<void>();
  const secondEntered = deferred<void>();
  const first = deferred<readonly PoseDetection[]>();
  const second = deferred<readonly PoseDetection[]>();
  let calls = 0;
  const supervisor = new CameraSupervisor({
    ...input,
    inference: {infer: async () => {
      calls += 1;
      if (calls === 1) { firstEntered.resolve(); return await first.promise; }
      secondEntered.resolve(); return await second.promise;
    }},
    decoderFactory: () => ({frames: async function* () { yield frame(camera.id); }}),
    sink: {submit: async () => {}},
  });
  try {
    supervisor.startCamera(camera);
    await firstEntered.promise;
    supervisor.stop();
    supervisor.startCamera(camera);
    await secondEntered.promise;
    first.resolve([]);
    await new Promise((resolve) => setImmediate(resolve));
    supervisor.startCamera(camera);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
  } finally {
    supervisor.stop();
    second.resolve([]);
  }
});

test('camera removal during inference discards the completed result', async () => {
  const cameras = [camera];
  const input = fixture(cameras);
  const entered = deferred<void>();
  const inference = deferred<readonly PoseDetection[]>();
  const submitted: CoreObservationFrame[] = [];
  const supervisor = new CameraSupervisor({...input, epochMs: 5,
    inference: {infer: async () => {entered.resolve(); return await inference.promise;}},
    decoderFactory: () => ({frames: async function* () {yield frame(camera.id);}}),
    sink: {submit: async (value) => {submitted.push(value);}},
  });
  try {
    supervisor.startCamera(camera);
    await entered.promise;
    cameras.length = 0;
    inference.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(submitted, []);
    assert.equal(input.states.includes('degraded'), false);
  } finally {supervisor.stop(); inference.resolve([]);}
});

test('camera frames use calibration refreshed after inference', async () => {
  const input = fixture();
  let current = calibration;
  const submitted = deferred<CoreObservationFrame>();
  const supervisor = new CameraSupervisor({...input, epochMs: 5,
    calibrations: {calibration: async () => current},
    inference: {infer: async () => {
      current = {...calibration, floorY: 12};
      return [{score: 1, bounds: [0, 0, 2, 2],
        keypoints: Array.from({length: 17}, () => ({x: 1, y: 1, confidence: 1}))}];
    }},
    decoderFactory: () => ({frames: async function* () {yield frame(camera.id);}}),
    sink: {submit: async (value) => {submitted.resolve(value);}},
  });
  try {
    supervisor.startCamera(camera);
    assert.equal((await submitted.promise).observations[0]?.position[1], 12);
  } finally {supervisor.stop();}
});

test('camera fusion drains idle homes and contains native sink failures', async () => {
  const cameras = [camera, {...camera, homeId: 'home-2', id: 'camera-2'}];
  const input = fixture(cameras);
  const submitted: string[] = [];
  const completed = deferred<void>();
  const supervisor = new CameraSupervisor({
    ...input, epochMs: 10, inference: {infer: async () => []},
    decoderFactory: (cameraId) => ({frames: async function* () { yield frame(cameraId); }}),
    sink: {submit: async (value) => {
      submitted.push(value.homeId);
      if (submitted.length === 2) completed.resolve();
      throw new Error('Synthetic native failure');
    }},
  });
  try {
    for (const item of cameras) supervisor.startCamera(item);
    await completed.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submitted.sort(), ['home-1', 'home-2']);
    assert.equal(input.states.filter((state) => state === 'degraded').length, 2);
  } finally {
    supervisor.stop();
  }
});

test('a property oracle starts only cameras belonging to its configured home', async () => {
  const cameras = [camera, {...camera, homeId: 'home-2', id: 'camera-2'}];
  const input = fixture(cameras);
  const decoded: string[] = [];
  const supervisor = new CameraSupervisor({
    ...input, homeId: 'home-1', inference: {infer: async () => []},
    decoderFactory: (cameraId) => ({frames: async function* () { decoded.push(cameraId); }}),
    sink: {submit: async () => {}},
  });
  try {
    supervisor.start();
    supervisor.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(decoded, ['camera-1']);
  } finally {
    supervisor.stop();
  }
});

test('the property clock advances restored state even when no camera is available', async (t) => {
  t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
  let now = 0;
  const submitted: CoreObservationFrame[] = [];
  const input = fixture([]);
  input.runtime.listHomes = () => [{id: 'home-1', name: 'Home', lifecycle: 'active',
    worldRevision: 0, configRevision: 0, eventSequence: 0}];
  const supervisor = new CameraSupervisor({...input, homeId: 'home-1',
    nowMonotonicMs: () => now, inference: {infer: async () => []},
    sink: {submit: async (value) => { submitted.push(value); }},
  });
  supervisor.start();
  now = 1000;
  t.mock.timers.tick(1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(submitted.length, 0);
  now = 1200;
  t.mock.timers.tick(200);
  await new Promise((resolve) => setImmediate(resolve));
  now = 1400;
  t.mock.timers.tick(200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(submitted.map((value) => [value.monotonicMs, value.observations]),
    [[1000, []], [1200, []]]);
  supervisor.stop();
  now = 4000;
  t.mock.timers.tick(2000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(submitted.length, 2);
});

test('normal fusion epochs preserve visibility, then silence advances in order and rejects late inference', async (t) => {
  t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
  let now = 0;
  let next = deferred<RawVideoFrame>();
  const input = fixture();
  const submitted: CoreObservationFrame[] = [];
  const points = Array.from({length: 17}, () => ({x: 1, y: 1, confidence: 1}));
  const supervisor = new CameraSupervisor({...input, homeId: 'home-1', nowMonotonicMs: () => now,
    inference: {infer: async () => [{score: 1, bounds: [0, 0, 2, 2], keypoints: points}]},
    decoderFactory: () => ({frames: async function* (signal) {
      while (!signal?.aborted) {
        const value = await next.promise;
        next = deferred<RawVideoFrame>();
        yield value;
      }
    }}),
    sink: {submit: async (value) => { submitted.push(value); }},
  });
  try {
    supervisor.start();
    for (let sequence = 0; sequence < 10; sequence += 1) {
      now = sequence * 200;
      next.resolve({...frame(camera.id, sequence), capturedAtMonotonicNs: BigInt(now) * 1_000_000n});
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(200);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(submitted.length, 10);
    assert.ok(submitted.every((value) => value.observations.length === 1),
      'normal 5 fps input must not receive empty frames that cancel delayed-on demand');
    now = 3000;
    t.mock.timers.tick(200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submitted.map((value) => value.monotonicMs),
      [0, 200, 400, 600, 800, 1000, 1200, 1400, 1600, 1800, 2800]);
    assert.deepEqual(submitted.at(-1)?.observations, []);
    next.resolve({...frame(camera.id, 10), capturedAtMonotonicNs: 2600_000_000n});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(submitted.length, 11);
    assert.equal(input.states.at(-1), 'degraded');
  } finally {
    supervisor.stop();
    next.resolve(frame(camera.id));
  }
});

test('a stalled core retains only the three newest pending fusion epochs', async (t) => {
  t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
  let now = 0;
  let next = deferred<RawVideoFrame>();
  const stalled = deferred<void>();
  const input = fixture();
  const submitted: number[] = [];
  const supervisor = new CameraSupervisor({...input, homeId: 'home-1', nowMonotonicMs: () => now,
    inference: {infer: async () => []},
    decoderFactory: () => ({frames: async function* (signal) {
      while (!signal?.aborted) {
        const value = await next.promise;
        next = deferred<RawVideoFrame>();
        yield value;
      }
    }}),
    sink: {submit: async (value) => {
      submitted.push(value.monotonicMs);
      if (submitted.length === 1) await stalled.promise;
    }},
  });
  try {
    supervisor.start();
    for (let sequence = 0; sequence < 10; sequence += 1) {
      now = sequence * 200;
      next.resolve({...frame(camera.id, sequence), capturedAtMonotonicNs: BigInt(now) * 1_000_000n});
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(200);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(submitted, [0]);
    stalled.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submitted, [0, 1400, 1600, 1800]);
    assert.equal(input.states.filter((state) => state === 'degraded').length, 6);
  } finally {
    supervisor.stop();
    stalled.resolve();
    next.resolve(frame(camera.id));
  }
});

test('ONVIF streaming retains the successful fallback media endpoint', async (context) => {
  for (const profile of ['T', 'S'] as const) {
    const selected = {...camera, sourceKind: 'onvif' as const, profileToken: 'selected'};
    const input = fixture([selected]);
    const calls: Array<{endpoint: string; operation: string}> = [];
    context.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
      const body = String(options?.body);
      const endpoint = String(url);
      const operation = body.includes('GetCapabilities') ? 'capabilities' : body.includes('GetStreamUri') ? 'stream' : 'profiles';
      calls.push({endpoint, operation});
      if (operation === 'capabilities') return new Response('<XAddr>http://camera/media1</XAddr><XAddr>http://camera/media2</XAddr>');
      if (endpoint.endsWith('media1') || (profile === 'S' && body.includes('tr2:'))) {
        return new Response('<Fault><Text>Unsupported</Text></Fault>');
      }
      if (operation === 'profiles') return new Response('<Profiles token="selected"><Name>Selected</Name></Profiles>');
      return new Response('<Uri>rtsp://camera/live</Uri>');
    });
    const decoded = deferred<string>();
    const supervisor = new CameraSupervisor({
      ...input,
      secrets: {get: async () => JSON.stringify({endpoint: 'http://camera/device', username: 'user', password: 'synthetic'})} as unknown as SecretStore,
      inference: {infer: async () => []},
      decoderFactory: (_cameraId, streamUri) => {decoded.resolve(streamUri); return {frames: async function* () {}};},
      sink: {submit: async () => {}},
    });
    try {
      supervisor.startCamera(selected);
      assert.equal(await decoded.promise, 'rtsp://user:synthetic@camera/live');
      assert.equal(calls.filter((call) => call.operation === 'capabilities').length, 1);
      assert.deepEqual(calls.filter((call) => call.operation === 'stream'), [{endpoint: 'http://camera/media2', operation: 'stream'}]);
      assert.equal(input.states.includes('degraded'), false);
    } finally {
      supervisor.stop();
      context.mock.restoreAll();
    }
  }
});

test('unprojectable detections do not interrupt healthy observations or following frames', async () => {
  const input = fixture();
  const perspective = solvePlanarCalibration([[0, 200], [100, 200], [0, 300], [100, 300]].map(([x = 0, y = 0]) => ({imageX: x, imageY: y, worldX: x / (1 - y / 100), worldZ: y / (1 - y / 100)})), 0, [0, 0, 1]);
  const detection = (y: number): PoseDetection => ({score: 1, bounds: [0, 0, 100, 300],
    keypoints: Array.from({length: 17}, () => ({x: 10, y, confidence: 1}))});
  const completed = deferred<void>();
  const submissions: CoreObservationFrame[] = [];
  let decodedFrames = 0;
  const supervisor = new CameraSupervisor({
    ...input, epochMs: 5,
    calibrations: {calibration: async () => perspective},
    inference: {infer: async () => [detection(100), detection(NaN), detection(200)]},
    decoderFactory: () => ({frames: async function* () {
      for (let sequence = 0; sequence < 2; sequence++) {decodedFrames++; yield frame(camera.id, sequence);}
    }}),
    sink: {submit: async (entry) => {submissions.push(entry); if (submissions.length === 2) completed.resolve();}},
  });
  try {
    supervisor.startCamera(camera);
    await completed.promise;
    assert.equal(decodedFrames, 2);
    assert.deepEqual(submissions.map((entry) => entry.observations.length), [1, 1]);
    assert.deepEqual(submissions.map((entry) => entry.coverage), ['partial', 'partial']);
    assert.equal(input.states.includes('degraded'), false);
  } finally {supervisor.stop();}
});

for (const stage of ['epoch', 'queued'] as const) {
  for (const action of ['stop', 'remove', 'replace'] as const) {
    test(`${action} fences a camera contribution waiting in ${stage} while preserving its peer`, async (t) => {
      t.mock.timers.enable({apis: ['setTimeout']});
      const peer = {...camera, id: 'camera-2'};
      const cameras = [camera, peer];
      const input = fixture(cameras);
      const stalled = deferred<void>();
      const submitted: CoreObservationFrame[] = [];
      const supervisor = new CameraSupervisor({...input,
        inference: {infer: async () => [{score: 1, bounds: [0, 0, 2, 2],
          keypoints: Array.from({length: 17}, () => ({x: 1, y: 1, confidence: 1}))}]},
        decoderFactory: (cameraId) => ({frames: async function* () {
          for (let sequence = 0; sequence < (stage === 'queued' ? 2 : 1); sequence++) {
            yield {...frame(cameraId, sequence), capturedAtMonotonicNs: BigInt(200 + sequence * 200) * 1_000_000n};
          }
        }}),
        sink: {submit: async (value) => {
          submitted.push(value);
          if (stage === 'queued' && submitted.length === 1) await stalled.promise;
        }},
      });
      try {
        supervisor.startCamera(camera); supervisor.startCamera(peer);
        await new Promise((resolve) => setImmediate(resolve));
        if (stage === 'queued') t.mock.timers.tick(200);
        if (action === 'stop') supervisor.stopCamera(camera.homeId, camera.id);
        if (action === 'remove') cameras.splice(0, 1);
        if (action === 'replace') cameras[0] = {...camera, secretRef: 'replacement'};
        t.mock.timers.tick(200); stalled.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        const last = submitted.at(-1);
        assert.ok(last);
        assert.deepEqual(last.observations.map((value) => value.cameraId), [peer.id]);
        assert.equal(last.coverage, 'partial');
      } finally {supervisor.stop(); stalled.resolve();}
    });
  }
}

test('a peer cannot report an empty home until all calibrated cameras contribute again', async t => {
  t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
  const peer = {...camera, id: 'camera-2'};
  const input = fixture([camera, peer, {...camera, id: 'uncalibrated', calibrated: false}]);
  const submitted: CoreObservationFrame[] = [];
  let now = 0;
  let next = deferred<number>();
  const supervisor = new CameraSupervisor({...input, nowMonotonicMs: () => now,
    inference: {infer: async () => []},
    decoderFactory: cameraId => ({frames: async function* (signal) {
      while (!signal?.aborted) {
        const sequence = await next.promise;
        if (sequence !== 1 || cameraId === camera.id) yield frame(cameraId, sequence);
      }
    }}),
    sink: {submit: async value => {submitted.push(value);}},
  });
  try {
    supervisor.start();
    await new Promise(resolve => setImmediate(resolve));
    for (let sequence = 0; sequence < 3; sequence++) {
      now = (sequence + 1) * 1000;
      next.resolve(sequence);
      next = deferred<number>();
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(200);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(submitted.map(value => value.observations), [[], [], []]);
    assert.deepEqual(submitted.map(value => value.coverage), [undefined, 'missing', undefined]);
  } finally {supervisor.stop();}
});

test('a stopped sole camera leaves a clock tick without stale observations', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const input = fixture(), submitted: CoreObservationFrame[] = [];
  const supervisor = new CameraSupervisor({...input,
    inference: {infer: async () => []},
    decoderFactory: () => ({frames: async function* () {yield frame(camera.id);}}),
    sink: {submit: async (value) => {submitted.push(value);}},
  });
  try {
    supervisor.startCamera(camera); await new Promise((resolve) => setImmediate(resolve));
    supervisor.stopCamera(camera.homeId, camera.id); t.mock.timers.tick(200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submitted, [{homeId: camera.homeId, monotonicMs: 1000, observations: [], coverage: 'missing'}]);
  } finally {supervisor.stop();}
});

for (const failure of [false, true]) {
  test(`reconciliation replaces a rebound calibrated camera while old inference is pending (failure=${failure})`, async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    const cameras = [camera], input = fixture(cameras);
    const oldInference = deferred<readonly PoseDetection[]>();
    let rejectOld: (error: Error) => void = () => {};
    const oldFailure = new Promise<readonly PoseDetection[]>((_resolve, reject) => {rejectOld = reject;});
    const sources: string[] = [], signals: AbortSignal[] = [], submitted: CoreObservationFrame[] = [];
    let inferenceCalls = 0;
    const supervisor = new CameraSupervisor({...input,
      nowMonotonicMs: () => 0,
      secrets: {get: async (reference: string) => JSON.stringify({stream_uri: `rtsp://camera/${reference}`})} as unknown as SecretStore,
      inference: {infer: async () => {
        inferenceCalls++;
        return inferenceCalls === 1 ? await (failure ? oldFailure : oldInference.promise) : [];
      }},
      decoderFactory: (_id, source) => {
        sources.push(source);
        return {frames: async function* (signal) {
          if (signal) signals.push(signal);
          yield frame(camera.id, sources.length);
        }};
      },
      sink: {submit: async (value) => {submitted.push(value);}},
    });
    try {
      supervisor.start(); await new Promise((resolve) => setImmediate(resolve));
      cameras[0] = {...camera, secretRef: 'replacement', calibrated: true};
      t.mock.timers.tick(5000); await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(sources, ['rtsp://camera/camera-source', 'rtsp://camera/replacement']);
      assert.equal(signals[0]?.aborted, true);
      const statesBefore = input.states.length;
      if (failure) rejectOld(new Error('obsolete source failed'));
      else oldInference.resolve([{score: 1, bounds: [0,0,2,2],
        keypoints: Array.from({length: 17}, () => ({x: 1,y: 1,confidence: 1}))}]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(input.states.length, statesBefore, 'obsolete completion must not write replacement health');
      t.mock.timers.tick(200); await new Promise((resolve) => setImmediate(resolve));
      assert.equal(submitted.flatMap((value) => value.observations).length, 0);
    } finally {supervisor.stop(); oldInference.resolve([]);}
  });
}
