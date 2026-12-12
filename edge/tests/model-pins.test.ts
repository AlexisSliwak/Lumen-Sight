import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {PINNED_DEPTH_ANYTHING_MODEL_ID, PINNED_RTMO_MODEL_ID, readPinnedModelSha256} from '../model.js';
import {DEPTH_ANYTHING_V2_SMALL_BYTES, DepthAnythingV2SmallInference} from '../services/depth-anything.js';
import {RtmoInference} from '../services/inference.js';

test('edge loads the requested model pin and each factory rejects a mismatched artifact before inference', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-model-pins-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const manifest = join(dir, 'manifest.json');
  const modelPath = join(dir, 'model.onnx');
  const rtmo = {id: PINNED_RTMO_MODEL_ID, sha256: 'A'.repeat(64)};
  const depth = {id: PINNED_DEPTH_ANYTHING_MODEL_ID, sha256: 'B'.repeat(64), byte_size: DEPTH_ANYTHING_V2_SMALL_BYTES};
  const writeModels = (models: readonly unknown[]) => writeFile(manifest, JSON.stringify({models}));
  await writeModels([depth, rtmo]);
  await writeFile(modelPath, 'test artifact');
  const posePin = await readPinnedModelSha256(manifest, PINNED_RTMO_MODEL_ID);
  const depthPin = await readPinnedModelSha256(manifest, PINNED_DEPTH_ANYTHING_MODEL_ID);
  assert.equal(posePin, rtmo.sha256);
  assert.equal(depthPin, depth.sha256);
  await assert.rejects(RtmoInference.create({modelPath, expectedSha256: posePin}), /SHA-256 mismatch/u);
  await assert.rejects(DepthAnythingV2SmallInference.create(modelPath, depthPin), /artifact size mismatch/u);
  await writeModels([{...depth, byte_size: DEPTH_ANYTHING_V2_SMALL_BYTES - 1}]);
  await assert.rejects(readPinnedModelSha256(manifest, PINNED_RTMO_MODEL_ID), /no pinned SHA-256/u);
  await assert.rejects(readPinnedModelSha256(manifest, PINNED_DEPTH_ANYTHING_MODEL_ID), /no pinned byte size/u);
  await writeModels([{...rtmo, sha256: 'invalid'}, {...depth, sha256: null}]);
  for (const id of [PINNED_RTMO_MODEL_ID, PINNED_DEPTH_ANYTHING_MODEL_ID] as const) {
    await assert.rejects(readPinnedModelSha256(manifest, id), /no pinned SHA-256/u);
  }
});
