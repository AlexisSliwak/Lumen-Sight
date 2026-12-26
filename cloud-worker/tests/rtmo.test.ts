import assert from 'node:assert/strict';
import test from 'node:test';
import {Tensor} from 'onnxruntime-node';
import {
  decodeRtmoOutputs,
  prepareRtmoInput,
} from '../rtmo.js';

test('cloud worker uses the reviewed BGR 0..255 RTMO preprocessing', () => {
  assert.deepEqual(
    [...prepareRtmoInput(
      Uint8Array.from([
        10, 20, 30,
        40, 50, 60,
      ]),
      2,
      1,
    )],
    [
      30, 60,
      20, 50,
      10, 40,
    ],
  );
});

test('cloud worker rejects sub-threshold RTMO detections', () => {
  const outputs = {
    dets: new Tensor(
      'float32',
      Float32Array.from([0, 0, 1, 1, 0.049]),
      [1, 1, 5],
    ),
    keypoints: new Tensor(
      'float32',
      Float32Array.from([0.5, 0.5, 0.9]),
      [1, 1, 1, 3],
    ),
  };
  assert.deepEqual(decodeRtmoOutputs(outputs), []);
});

test('cloud RTMO preserves pixel coordinates at and beyond image borders', () => {
  for (const coordinate of [-0.25, 0, 0.25, 0.5, 1, 1.25, 639.5]) {
    const [detection] = decodeRtmoOutputs({
      dets: new Tensor('float32', Float32Array.from([coordinate, coordinate, 100, 200, 1]), [1, 1, 5]),
      keypoints: new Tensor('float32', Float32Array.from([coordinate, coordinate, 1]), [1, 1, 1, 3]),
    });
    assert.ok(detection);
    assert.deepEqual(detection.bounds, [coordinate, coordinate, 100, 200]);
    assert.deepEqual(detection.keypoints[0], {x: coordinate, y: coordinate, confidence: 1});
  }
});

test('cloud RTMO preserves filtering and independent output objects', () => {
  const boxes = Float32Array.from([
    1, 2, 3, 4, 0.05,
    5, 6, 7, 8, NaN,
    9, 10, 11, 12, Infinity,
    13, 14, 15, 16, 1,
  ]);
  const points = Float32Array.from([
    -0.25, 2, 1,
    99, 99, 1,
    99, 99, 1,
    3, 4, 1,
  ]);
  const output = decodeRtmoOutputs({
    boxes: new Tensor('float32', boxes, [1, 4, 5]),
    points: new Tensor('float32', points, [1, 4, 1, 3]),
  });
  assert.deepEqual(output, [
    {score: Math.fround(0.05), bounds: [1, 2, 3, 4], keypoints: [{x: -0.25, y: 2, confidence: 1}]},
    {score: 1, bounds: [13, 14, 15, 16], keypoints: [{x: 3, y: 4, confidence: 1}]},
  ]);
  boxes.fill(0); points.fill(0);
  assert.equal(output[1]?.bounds[0], 13);
  assert.equal(output[1]?.keypoints[0]?.y, 4);
});

test('cloud RTMO keeps numeric conversion for bigint and string tensors', () => {
  assert.deepEqual(decodeRtmoOutputs({
    boxes: new Tensor('int64', BigInt64Array.from([1n, 2n, 3n, 4n, 1n]), [1, 1, 5]),
    points: new Tensor('string', ['-0.25', '2', '0.9'], [1, 1, 1, 3]),
  }), [{score: 1, bounds: [1, 2, 3, 4], keypoints: [{x: -0.25, y: 2, confidence: 0.9}]}]);
});
