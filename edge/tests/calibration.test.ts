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

test('posture compares matched leg joints before lengthening a zone delay', () => {
  const calibration = solvePlanarCalibration([
    {imageX: 0, imageY: 0, worldX: 0, worldZ: 0},
    {imageX: 640, imageY: 0, worldX: 6, worldZ: 0},
    {imageX: 640, imageY: 640, worldX: 6, worldZ: 6},
    {imageX: 0, imageY: 640, worldX: 0, worldZ: 6},
  ], 0, [0, 0, 1]);
  const joint = (x: number, y: number, confidence = 0.95) => ({x, y, confidence});
  const points = Array.from({length: 17}, () => ({x: 0, y: 0, confidence: 0}));
  const posture = () => poseToWorld('camera', 1, 0, {
    score: 0.99, bounds: [0, 0, 640, 640], keypoints: points,
  }, calibration)?.posture;
  for (const side of [0, 1]) {
    const x = 270 + side * 80;
    points[5 + side] = joint(x, 140);
    points[11 + side] = joint(x, 313);
    points[13 + side] = joint(x, 443);
    points[15 + side] = joint(x, 563);
  }
  assert.equal(posture(), 'standing', 'a long torso does not imply sitting');
  points[13] = joint(270, 342);
  assert.equal(posture(), 'standing', 'one raised knee during a step');
  points[14] = joint(350, 342);
  assert.equal(posture(), 'sitting');
  points[14] = joint(350, 362);
  points[16] = joint(350, 460);
  assert.equal(posture(), 'standing', 'a thigh half the projected shin length is ambiguous');
  points[14] = joint(350, 361);
  assert.equal(posture(), 'sitting');
  points[14] = joint(350, 361, 0.1);
  assert.equal(posture(), 'sitting', 'one complete bent leg');
  points[15] = joint(270, 563, 0.1);
  assert.equal(posture(), 'standing', 'do not combine opposite knees and ankles');
  points[5] = joint(100, 310);
  points[6] = joint(125, 310);
  assert.equal(posture(), 'lying');
});

test('pose projection rejects unusable geometry while explicit projection stays strict', () => {
  const calibration = solvePlanarCalibration([
    {imageX: 0, imageY: 0, worldX: 0, worldZ: 0},
    {imageX: 100, imageY: 0, worldX: 100, worldZ: 0},
    {imageX: 0, imageY: 100, worldX: 0, worldZ: 100},
    {imageX: 100, imageY: 100, worldX: 100, worldZ: 100},
  ], 0, [0, 0, 1]);
  for (const invalid of [NaN, Infinity, -Infinity, 1e308]) {
    const keypoints = Array.from({length: 17}, () => ({x: invalid, y: 1, confidence: 1}));
    assert.equal(poseToWorld('camera', 0, 0, {score: 1, bounds: [0, 0, 1, 1], keypoints}, calibration), undefined);
  }
  assert.throws(() => projectToWorld([1, 0, 0, 0, 1, 0, 0, -1, 1], 1, 1), /infinity/u);
  assert.throws(() => projectToWorld([1e308, 0, 0, 0, 1, 0, 0, 0, 1], 2, 1), /infinity/u);
});

test('missing shoulders or unmeasured height never supply a trusted eye ray', () => {
  const calibration = solvePlanarCalibration([
    {imageX: 0, imageY: 0, worldX: 0, worldZ: 0},
    {imageX: 100, imageY: 0, worldX: 1, worldZ: 0},
    {imageX: 100, imageY: 100, worldX: 1, worldZ: 1},
    {imageX: 0, imageY: 100, worldX: 0, worldZ: 1},
  ], 0, [0, 0, 1]);
  const keypoints = Array.from({length: 17}, () => ({x: 10, y: 20, confidence: 1}));
  keypoints[0] = {x: 15, y: 22, confidence: 1};
  keypoints[1] = {x: 10, y: 20, confidence: 1};
  keypoints[2] = {x: 16, y: 20, confidence: 1};
  keypoints[6] = {x: 30, y: 20, confidence: 1};
  const detection = {score: 1, bounds: [0, 0, 50, 50] as const, keypoints};
  const observed = () => poseToWorld('cam', 0, 0, detection, calibration);
  assert.ok((observed()?.gaze[0] ?? 0) > 0);
  for (const joint of [5, 6]) {
    const original = keypoints[joint]!;
    for (const bad of [{x: NaN, y: 20, confidence: 1}, {x: 500, y: 20, confidence: 0}]) {
      keypoints[joint] = bad;
      assert.deepEqual(observed()?.gaze, [0, 0, 0]);
      assert.equal(observed()?.sight, undefined);
    }
    keypoints[joint] = original;
  }
});

const survey = [
  [1, 0, 1], [3, 0, 1], [3, 0, 3], [1, 0, 3],
  [1, 1, 1], [3, 1, 1], [1, 1, 3],
] as const;
const originalMarkers = survey.map(([worldX, worldY, worldZ]) => ({
  imageX: 300 * worldX,
  imageY: 180 + 300 * (worldZ - worldY),
  worldX, worldY, worldZ,
}));
function person() {
  const points = Array.from({length: 17}, () => ({x: 200, y: 300, confidence: 0.9}));
  for (const [id, x, y] of [
    [0, 200, 247], [1, 193, 240], [2, 207, 240], [5, 180, 260], [6, 220, 260],
    [11, 190, 330], [12, 210, 330], [15, 190, 400], [16, 210, 400],
  ] as const) points[id] = {x, y, confidence: 0.95};
  return {score: 0.95, keypoints: points, bounds: [140, 220, 255, 405] as const};
}
const original = {imageSpace: 'source' as const, imageWidth: 1920, imageHeight: 1080};

test('a measured vertical axis and 16:9 letterbox recover eyes independently of floor position', () => {
  const fit = solvePlanarCalibration(originalMarkers, 0, [0, 0, 1], original);
  const detection = person();
  const observation = poseToWorld('cam', 1, 0, detection, fit);
  assert.ok(observation?.sight);
  assert.equal(observation.sight.mode, 'reachable');
  assert.ok(Math.abs(observation.position[0] - 2) < 1e-8);
  assert.ok(Math.abs(observation.position[2] - 2) < 1e-8);
  assert.equal(observation.position[1], 0);
  assert.ok(Math.abs(observation.sight.eye[1] - 1.6) < 1e-8);
  assert.ok(observation.sight.errorM > 0 && observation.sight.errorM < 0.25);
  detection.keypoints[0] = {x: 0, y: 0, confidence: 0};
  assert.equal(poseToWorld('cam', 1, 0, detection, fit)?.sight?.mode, 'reachable',
    'reachability uses eye position independently of gaze');
  detection.keypoints[1] = {x: 0, y: 0, confidence: 0};
  const unseen = poseToWorld('cam', 1, 0, detection, fit);
  assert.ok(unseen);
  assert.equal(unseen.sight, undefined);
  assert.deepEqual(unseen.gaze, [0, 0, 0]);
});

test('an in-view policy refuses untrusted directions or excessive projection error', () => {
  const fit = solvePlanarCalibration(originalMarkers, 0, [0, 0, 1], {...original, sightPolicy: 'in_view'});
  const valid = poseToWorld('cam', 1, 0, person(), fit);
  assert.equal(valid?.sight?.mode, 'in_view');
  assert.ok(valid && valid.gaze[2] < 0);
  for (const keypoint of [0, 1, 2, 5, 6, 15, 16]) {
    const detection = person();
    detection.keypoints[keypoint] = {x: 0, y: 0, confidence: 0.1};
    assert.equal(poseToWorld('cam', 1, 0, detection, fit)?.sight, undefined);
  }
  const shifted = person();
  shifted.keypoints[1] = {x: 273, y: 240, confidence: 1};
  shifted.keypoints[2] = {x: 287, y: 240, confidence: 1};
  const reachable = {...fit, sightPolicy: 'reachable' as const};
  assert.equal(poseToWorld('cam', 1, 0, shifted, reachable)?.sight, undefined);
  const groundOnly = solvePlanarCalibration(originalMarkers.slice(0, 4), 0, [0, 0, 1], original);
  assert.equal(poseToWorld('cam', 1, 0, person(), groundOnly)?.sight, undefined);
});

test('calibration rejects wrong spaces, underspecified heights, degenerate points and gross outliers', () => {
  const solve = (points: typeof originalMarkers) => solvePlanarCalibration(points, 0, [0, 0, 1], original);
  assert.throws(() => solvePlanarCalibration(originalMarkers, 0, [0, 0, 1]), /declared image/u);
  assert.throws(() => solve(originalMarkers.slice(0, 5)), /three surveyed/u);
  assert.throws(() => solve(originalMarkers.map(point => ({...point, imageX: 0}))), /degenerate/u);
  assert.throws(() => solve(originalMarkers.map((point, i) => i === 6
    ? {...point, imageY: point.imageY + 50} : point)), /reprojection/u);
  assert.throws(() => solvePlanarCalibration(originalMarkers, 0, [0, 0, 1],
    {...original, imageWidth: Number.NaN}), /declared image/u);
});
