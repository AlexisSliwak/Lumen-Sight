import assert from 'node:assert/strict';
import test from 'node:test';
import {
  poseToWorld,
  projectToWorld,
  solvePlanarCalibration,
} from '../services/calibration.js';

test('fiducial correspondences solve a checked image-to-world calibration', () => {
  const calibration = solvePlanarCalibration([
    {imageX: 0, imageY: 0, worldX: 10, worldZ: 20},
    {imageX: 100, imageY: 0, worldX: 11, worldZ: 20},
    {imageX: 100, imageY: 100, worldX: 11, worldZ: 21},
    {imageX: 0, imageY: 100, worldX: 10, worldZ: 21},
  ], 0, [0, 0, 1]);
  const projected = projectToWorld(
    calibration.homographyImageToWorld,
    50,
    50,
  );
  assert.ok(Math.abs(projected[0] - 10.5) < 1e-6);
  assert.ok(Math.abs(projected[1] - 20.5) < 1e-6);
  assert.ok(calibration.reprojectionErrorPixels < 1e-6);
});

test('pose floor contacts become anonymous world observations', () => {
  const calibration = solvePlanarCalibration([
    {imageX: 0, imageY: 0, worldX: 0, worldZ: 0},
    {imageX: 100, imageY: 0, worldX: 1, worldZ: 0},
    {imageX: 100, imageY: 100, worldX: 1, worldZ: 1},
    {imageX: 0, imageY: 100, worldX: 0, worldZ: 1},
  ], 0, [0, 0, 1]);
  const keypoints = Array.from(
    {length: 17},
    () => ({x: 50, y: 40, confidence: 0.9}),
  );
  keypoints[15] = {x: 40, y: 80, confidence: 0.9};
  keypoints[16] = {x: 60, y: 80, confidence: 0.9};
  const observation = poseToWorld(
    'camera-1',
    5,
    0,
    {
      score: 0.95,
      bounds: [20, 10, 80, 90],
      keypoints,
    },
    calibration,
  );
  assert.ok(observation);
  assert.ok(Math.abs(observation.position[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(observation.position[2] - 0.8) < 1e-6);
  assert.equal(observation.actorHint, 'camera-1:5:0');
});
