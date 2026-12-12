import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {brotliDecompressSync} from 'node:zlib';
import {poseToWorld, solvePlanarCalibration} from '../services/calibration.js';
import {
  decodeRtmoOutputs,
  prepareRtmoInput,
  RtmoInference,
  verifyModel,
} from '../services/inference.js';

test('model verification accepts only the pinned SHA-256', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-model-'));
  const path = join(directory, 'model.onnx');
  const bytes = Buffer.from('fixture-model');
  writeFileSync(path, bytes);
  try {
    const expected = createHash('sha256').update(bytes).digest('hex');
    assert.equal(await verifyModel(path, expected), expected);
    await assert.rejects(
      verifyModel(path, '0'.repeat(64)),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('RTMO split dets/keypoints output is decoded', () => {
  const detections = decodeRtmoOutputs({
    dets: {
      dims: [1, 1, 5],
      data: Float32Array.from([64, 128, 512, 576, 0.95]),
    },
    keypoints: {
      dims: [1, 1, 3, 3],
      data: Float32Array.from([
        320, 320, 0.9,
        384, 448, 0.8,
        256, 192, 0.7,
      ]),
    },
  });
  assert.equal(detections.length, 1);
  assert.deepEqual(
    detections[0]?.bounds.map((value) => Math.round(value)),
    [64, 128, 512, 576],
  );
  assert.equal(detections[0]?.keypoints.length, 3);
});

test('RTMO input follows the reviewed BGR 0..255 SDK pipeline', () => {
  const input = prepareRtmoInput(
    Uint8Array.from([
      10, 20, 30,
      40, 50, 60,
    ]),
    2,
    1,
  );
  assert.deepEqual(
    [...input],
    [
      30, 60,
      20, 50,
      10, 40,
    ],
  );
  const independent = prepareRtmoInput(Uint8Array.from([1, 2, 3, 4, 5, 6]), 2, 1);
  assert.notEqual(independent.buffer, input.buffer);
  independent.fill(0);
  assert.equal(input[0], 30);
  assert.throws(() => prepareRtmoInput(new Uint8Array(2), 1, 1), /byte length/u);
  assert.deepEqual(
    decodeRtmoOutputs({
      dets: {
        dims: [1, 1, 5],
        data: Float32Array.from([0, 0, 1, 1, 0.049]),
      },
      keypoints: {
        dims: [1, 1, 3],
        data: Float32Array.from([0.5, 0.5, 0.9]),
      },
    }),
    [],
    'detections below the reviewed model threshold must not reach calibration',
  );
});

const pixels = 640 * 640;
const frameFor = (value: number) => ({
  cameraId: 'camera-' + value, sequence: value, capturedAtMonotonicNs: BigInt(value),
  width: 640, height: 640, rgb: Buffer.alloc(pixels * 3, value),
});
const noPeople = {combined: {dims: [1, 0, 11], data: []}};

// Inspect the real ONNX tensor's backing storage without requiring a model download.
async function controlledSession(t: TestContext, run: (data: Float32Array) => unknown) {
  const ort = await import('onnxruntime-node');
  const directory = mkdtempSync(join(tmpdir(), 'lumen-tensor-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const modelPath = join(directory, 'test.onnx');
  writeFileSync(modelPath, 'controlled session');
  t.mock.method(ort.InferenceSession, 'create', async () => ({
    inputNames: ['input'],
    run: ({input}: {input: {data: Float32Array}}) => run(input.data),
  }));
  return RtmoInference.create({modelPath, expectedSha256: createHash('sha256').update('controlled session').digest('hex')});
}

function assertWiped(data: Float32Array): void {
  assert.ok(data.every(value => value === 0), 'an input retained camera pixels after completion');
}

test('local RTMO reuses wiped inputs after success, malformed output and session failures', async t => {
  const seen = new Set<Float32Array>();
  const inference = await controlledSession(t, input => {
    seen.add(input);
    const value = input[0];
    assert.equal(input[pixels], value);
    assert.equal(input.at(-1), value);
    if (value === 2) throw new Error('synchronous failure');
    if (value === 3) return Promise.reject(new Error('asynchronous failure'));
    if (value === 4) return {};
    return noPeople;
  });
  await assert.rejects(inference.infer({...frameFor(1), width: 1}), /640x640/u);
  await assert.rejects(inference.infer({...frameFor(1), rgb: Buffer.alloc(3)}), /byte length/u);
  assert.equal(seen.size, 0);
  assert.deepEqual(await inference.infer(frameFor(1)), []);
  for (const [camera, error] of [[2, /synchronous failure/u], [3, /asynchronous failure/u],
    [4, /output tensor layout/u]] as const) {
    await assert.rejects(inference.infer(frameFor(camera)), error);
    for (const input of seen) assertWiped(input);
  }
  for (let i = 5; i < 17; ++i) assert.deepEqual(await inference.infer(frameFor(i)), []);
  assert.equal(seen.size, 1, 'sequential calls must not allocate full-size inputs per frame');
  for (const input of seen) assertWiped(input);
});

test('overlapping cameras keep private inputs through simultaneous rejection, overflow and expiry', async t => {
  const pending: Array<{input: Float32Array} & PromiseWithResolvers<unknown>> = [];
  const inference = await controlledSession(t, input => {
    const completion = Promise.withResolvers<unknown>();
    pending.push({input, ...completion});
    return completion.promise;
  });
  t.mock.timers.enable({apis: ['setTimeout']});
  const burst = (first: number) => Array.from({length: 5}, (_, i) => inference.infer(frameFor(first + i)));
  const first = burst(1);
  const active = pending.splice(0);
  const original = new Set(active.map(call => call.input));
  assert.equal(original.size, 5);
  for (const call of active.slice(0, 2)) call.reject(new Error('camera failure'));
  const errors = await Promise.allSettled(first.slice(0, 2));
  assert.deepEqual(errors.map(error => error.status), ['rejected', 'rejected']);
  for (const call of active.slice(0, 2)) assertWiped(call.input);
  for (const [i, call] of active.entries()) {
    if (i < 2) continue;
    assert.ok(call.input.every(value => value === i + 1), 'a sibling camera changed an outstanding input');
    call.resolve(noPeople);
  }
  await Promise.all(first.slice(2));
  for (const input of original) assertWiped(input);
  const second = burst(10);
  const next = pending.splice(0);
  assert.equal(new Set(next.map(call => call.input)).size, 5);
  assert.equal(next.filter(call => original.has(call.input)).length, 2, 'only two buffers can be cached');
  // An expiry while previously cached buffers are borrowed cannot clear their pixels.
  t.mock.timers.tick(30_000);
  for (const [i, call] of next.entries()) {
    assert.ok(call.input.every(value => value === i + 10));
    call.resolve(noPeople);
  }
  await Promise.all(second);
  for (const call of next) assertWiped(call.input);
  t.mock.timers.tick(30_000);
  const resumed = inference.infer(frameFor(20));
  const last = pending[0];
  assert.ok(last);
  assert.ok(next.every(call => call.input !== last.input), 'an idle session must release its buffers');
  last.resolve(noPeople);
  await resumed;
  assertWiped(last.input);
});

const goldenModelPath = process.env.LUMEN_RTMO_GOLDEN_MODEL_PATH;

test(
  'hash-pinned RTMO artifact matches the project-owned image golden',
  {skip: !goldenModelPath},
  async () => {
    assert.ok(goldenModelPath);
    const expected = JSON.parse(
      readFileSync(
        new URL(
          '../../tests/fixtures/rtmo_project_owned_person.expected.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      readonly model_sha256: string;
      readonly fixture_sha256: string;
      readonly detections: readonly [{
        readonly score: number;
        readonly bounds: readonly number[];
        readonly left_ankle: readonly number[];
        readonly right_ankle: readonly number[];
      }];
      readonly tolerance: {
        readonly score: number;
        readonly pixels: number;
        readonly keypoint_confidence: number;
      };
    };
    const frame = readP6(
      new URL(
        '../../tests/fixtures/rtmo_project_owned_person.ppm.br',
        import.meta.url,
      ),
    );
    const inference = await RtmoInference.create({
      modelPath: goldenModelPath,
      expectedSha256: expected.model_sha256,
    });
    assert.equal(frame.sha256, expected.fixture_sha256);
    const input = {
      cameraId: 'golden-camera',
      sequence: 0,
      capturedAtMonotonicNs: 0n,
      width: frame.width,
      height: frame.height,
      rgb: frame.rgb,
    };
    const detections = await inference.infer(input);
    assert.equal(detections.length, expected.detections.length);
    const [blank, repeated] = await Promise.all([
      inference.infer({...input, cameraId: 'blank-camera', rgb: Buffer.alloc(frame.rgb.length)}),
      inference.infer({...input, sequence: 1}),
    ]);
    assert.deepEqual(blank, [], 'another camera must never receive the previous person');
    assert.equal(repeated.length, detections.length);
    const actual = detections[0];
    const wanted = expected.detections[0];
    const samePerson = repeated[0];
    assert.ok(actual && wanted && samePerson);
    near(samePerson.score, wanted.score, expected.tolerance.score, 'concurrent score');
    // A virtual 640 px camera at (2, 0.8, -0.9) looks along +Z.
    // Exercise the same floor and raised-marker fit used by a property.
    const markers = [];
    for (const worldX of [1.3, 2.7]) {
      for (const worldZ of [1.5, 4.8]) {
        const scale = 900 / (worldZ + 0.9);
        for (const worldY of [0, 1.4]) {
          markers.push({worldX, worldY, worldZ,
            imageX: 320 + scale * (worldX - 2), imageY: 320 + scale * (0.8 - worldY)});
        }
      }
    }
    const calibration = solvePlanarCalibration(markers, 0, [0, 0, 1]);
    const observation = poseToWorld('golden-camera', 0, 0, actual, calibration);
    assert.equal(observation?.posture, 'standing');
    assert.ok(observation?.sight);
    assert.equal(observation.sight.mode, 'reachable');
    near(observation.sight.eye[1], 1.67, 0.03, 'eye height in the virtual survey');
    near(actual.score, wanted.score, expected.tolerance.score, 'score');
    for (let index = 0; index < 4; index += 1) {
      near(
        actual.bounds[index] ?? Number.NaN,
        wanted.bounds[index] ?? Number.NaN,
        expected.tolerance.pixels,
        `bound ${index}`,
      );
    }
    assertKeypoint(
      actual.keypoints[15],
      wanted.left_ankle,
      expected.tolerance,
      'left ankle',
    );
    assertKeypoint(
      actual.keypoints[16],
      wanted.right_ankle,
      expected.tolerance,
      'right ankle',
    );
  },
);

function near(
  actual: number,
  expected: number,
  tolerance: number,
  label: string,
): void {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

function assertKeypoint(
  actual: {readonly x: number; readonly y: number; readonly confidence: number}
    | undefined,
  expected: readonly number[],
  tolerance: {
    readonly pixels: number;
    readonly keypoint_confidence: number;
  },
  label: string,
): void {
  assert.ok(actual, `${label} is missing`);
  near(actual.x, expected[0] ?? Number.NaN, tolerance.pixels, `${label} x`);
  near(actual.y, expected[1] ?? Number.NaN, tolerance.pixels, `${label} y`);
  near(
    actual.confidence,
    expected[2] ?? Number.NaN,
    tolerance.keypoint_confidence,
    `${label} confidence`,
  );
}

function readP6(url: URL): {
  readonly width: number;
  readonly height: number;
  readonly rgb: Buffer;
  readonly sha256: string;
} {
  const bytes = brotliDecompressSync(readFileSync(url));
  let offset = 0;
  const token = (): string => {
    while (offset < bytes.length) {
      if (bytes[offset] === 35) {
        while (offset < bytes.length && bytes[offset] !== 10) offset += 1;
      } else if ((bytes[offset] ?? 0) <= 32) {
        offset += 1;
      } else {
        break;
      }
    }
    const start = offset;
    while (offset < bytes.length && (bytes[offset] ?? 0) > 32) offset += 1;
    return bytes.subarray(start, offset).toString('ascii');
  };
  assert.equal(token(), 'P6');
  const width = Number(token());
  const height = Number(token());
  assert.equal(Number(token()), 255);
  while (offset < bytes.length && (bytes[offset] ?? 0) <= 32) offset += 1;
  const rgb = bytes.subarray(offset);
  assert.equal(rgb.length, width * height * 3);
  return {
    width,
    height,
    rgb,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

test('RTMO pixel coordinates remain continuous across the one-pixel border', () => {
  for (const coordinate of [-0.25, 0, 0.25, 0.5, 1, 1.25, 639.5]) {
    const points = [coordinate, coordinate, 0.9, 10, 20, 0.8, 30, 40, 0.7];
    for (const outputs of [
      {dets: {dims: [1, 1, 5], data: [coordinate, coordinate, 100, 200, 0.95]},
        keypoints: {dims: [1, 1, 3, 3], data: points}},
      {combined: {dims: [1, 1, 14], data: [coordinate, coordinate, 100, 200, 0.95, ...points]}},
    ]) {
      const [detection] = decodeRtmoOutputs(outputs);
      assert.ok(detection);
      assert.deepEqual(detection.bounds, [coordinate, coordinate, 100, 200]);
      assert.deepEqual(detection.keypoints[0], {x: coordinate, y: coordinate, confidence: 0.9});
    }
  }
});

test('RTMO split output preserves filtering, conversion and independent results', () => {
  const boxes = [0, 1, 2, 3, '0.05', 10, 11, 12, 13, Number.NaN, 20, 21, 22, 23, '1'];
  const points = ['-0.25', 2n, '0.9', 99, 99, 99, 5n, '6.5', 1];
  const output = decodeRtmoOutputs({
    boxes: {dims: [1, 3, 5], data: boxes},
    points: {dims: [1, 3, 1, 3], data: points},
  });
  assert.deepEqual(output, [
    {score: 0.05, bounds: [0, 1, 2, 3], keypoints: [{x: -0.25, y: 2, confidence: 0.9}]},
    {score: 1, bounds: [20, 21, 22, 23], keypoints: [{x: 5, y: 6.5, confidence: 1}]},
  ]);
  boxes.fill(0);
  points.fill(0);
  assert.equal(output[1]?.bounds[0], 20);
  assert.equal(output[1]?.keypoints[0]?.y, 6.5);
});

test('RTMO combined output preserves rows and non-finite values', () => {
  const output = decodeRtmoOutputs({combined: {dims: [1, 3, 11], data: [
    1, 2, 3, 4, 0.049, 1, 2, 1, 3, 4, 1,
    5, 6, 7, 8, Infinity, 1, 2, 1, 3, 4, 1,
    '9', 10n, 11, 12, 0.05, 'bad', 2, 1, 3, 4, 0.9,
  ]}});
  assert.deepEqual(output, [{score: 0.05, bounds: [9, 10, 11, 12], keypoints: [
    {x: NaN, y: 2, confidence: 1}, {x: 3, y: 4, confidence: 0.9},
  ]}]);
});

test('RTMO output still rejects malformed split keypoint layouts', () => {
  assert.throws(() => decodeRtmoOutputs({
    boxes: {dims: [1, 1, 5], data: [0, 0, 1, 1, 1]},
    points: {dims: [1, 1, 1, 3], data: [0, 1]},
  }), /triples/);
});
