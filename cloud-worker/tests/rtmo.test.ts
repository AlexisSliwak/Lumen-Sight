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
  assert.deepEqual(decodeRtmoOutputs(outputs, 640, 640), []);
});
