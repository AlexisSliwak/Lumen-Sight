import assert from 'node:assert/strict';
import test from 'node:test';
import {registerPass} from '../services/pass-registration.js';
import type {CompletedCaptureFrame} from '../services/capture.js';

function pose(x: number, y: number, z: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

function markers(
  surveyed: number[][] = [[3, 2, -1], [3, 2, 1], [2, 2, -1]],
  confidence = 1,
): CompletedCaptureFrame[] {
  return [pose(4, 1, 5), pose(6, 1, 5), pose(4, 1, 6)].map((transform, index) => ({
    frameSequence: index,
    frameId: 'frame-' + index,
    metadata: {
      survey_anchor: {position_m: surveyed[index], world_revision: 2},
      pose_transform_column_major: transform, pose_confidence: confidence,
    },
  }));
}

test('a rotated, translated session maps camera centres and basis to the same surveyed room', () => {
  const result = registerPass(markers(), 2);
  assert.ok(result.ok);
  assert.equal(result.residualM, 0);
  assert.deepEqual(result.transform(pose(5, 1.5, 7)), [
    0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 2.5, 0, 1,
  ]);
  const otherRoom = registerPass(markers([[13, 2, -1], [13, 2, 1], [12, 2, -1]]), 2);
  assert.ok(otherRoom.ok);
  assert.deepEqual(otherRoom.transform(pose(5, 1.5, 7)).slice(12), [11, 2.5, 0, 1]);
});

test('only an empty revision can take the pass origin as its own', () => {
  const initial = registerPass([], 0);
  assert.ok(initial.ok);
  assert.deepEqual(initial.transform(pose(3, 2, 1)), pose(3, 2, 1));
  assert.deepEqual(registerPass([], 1), {ok: false, reason: 'survey_anchors_required'});
  assert.deepEqual(registerPass(markers().slice(0, 2), 2), {ok: false, reason: 'survey_anchors_required'});
  assert.deepEqual(registerPass(markers(), 3), {ok: false, reason: 'survey_world_changed'});
  assert.deepEqual(registerPass([...markers(), ...markers()], 2), {ok: false, reason: 'invalid_survey_anchor'});
});

test('gravity-aligned registration rejects a weak baseline, scale drift, uncertain pose and held-out disagreement', () => {
  const reject = (points: number[][], reason: string) =>
    assert.deepEqual(registerPass(markers(points), 2), {ok: false, reason});
  reject([[0, 0, 0], [0.25, 0, 0], [0, 0, 1]], 'survey_baseline_too_short');
  reject([[0, 0, 0], [2.2, 0, 0], [0, 0, 1]], 'survey_scale_mismatch');
  reject([[0, 0, 0], [2, 0.5, 0], [0, 0, 1]], 'survey_scale_mismatch');
  reject([[0, 0, 0], [2, 0, 0], [1, 0, 0.1]], 'survey_check_too_close');
  reject([[0, 0, 0], [2, 0, 0], [0, 0, -1]], 'survey_check_failed');
  reject([[0, 0, 0], [2, 0, 0], [0, 0.101, 1]], 'survey_check_failed');
  reject([[0, 0, 0], [2, 0, 0], [0, NaN, 1]], 'invalid_survey_anchor');
  assert.deepEqual(registerPass(markers(undefined, 0.79), 2), {ok: false, reason: 'survey_pose_unavailable'});
  const sample = markers();
  const first = sample[0];
  assert.ok(first);
  const badPose = pose(4, 1, 5);
  badPose[0] = -1;
  sample[0] = {...first, metadata: {...first.metadata, pose_transform_column_major: badPose}};
  assert.deepEqual(registerPass(sample, 2), {ok: false, reason: 'survey_pose_unavailable'});
});
