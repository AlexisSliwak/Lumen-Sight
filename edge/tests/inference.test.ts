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
import test from 'node:test';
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
    const detections = await inference.infer({
      cameraId: 'golden-camera',
      sequence: 0,
      capturedAtMonotonicNs: 0n,
      width: frame.width,
      height: frame.height,
      rgb: frame.rgb,
    });
    assert.equal(detections.length, expected.detections.length);
    const actual = detections[0];
    const wanted = expected.detections[0];
    assert.ok(actual && wanted);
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
