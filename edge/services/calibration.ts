import type {PoseDetection, PoseKeypoint} from '../types.js';

import {validDimension, type CalibrationOptions, type SightPolicy} from '../calibration-options.js';
export {parseCalibrationOptions, type CalibrationOptions, type SightPolicy} from '../calibration-options.js';

export interface CalibrationCorrespondence {
  readonly imageX: number;
  readonly imageY: number;
  readonly worldX: number;
  /** Omit for a surveyed ground-plane marker. */
  readonly worldY?: number;
  readonly worldZ: number;
}

export interface CameraCalibration {
  readonly calibrationId?: string;
  readonly sourceFingerprint?: string;
  readonly sightPolicy?: SightPolicy;
  /** Vertical column of the calibrated 3D projection, in padded model pixels. */
  readonly vertical?: readonly [number, number, number];
  readonly homographyImageToWorld: readonly [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
  readonly homographyWorldToImage: readonly [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
  readonly floorY: number;
  readonly forwardWorld: readonly [number, number, number];
  readonly rightWorld: readonly [number, number, number];
  readonly reprojectionErrorPixels: number;
}

export interface WorldPoseObservation {
  readonly actorHint: string;
  readonly position: readonly [number, number, number];
  readonly gaze: readonly [number, number, number];
  readonly confidence: number;
  readonly posture: 'walking' | 'standing' | 'sitting' | 'lying';
  readonly sight?: {
    readonly mode: SightPolicy;
    readonly eye: readonly [number, number, number];
    readonly errorM: number;
  };
}

export function solvePlanarCalibration(
  correspondences: readonly CalibrationCorrespondence[],
  floorY: number,
  forwardWorld: readonly [number, number, number],
  options: CalibrationOptions = {imageSpace: 'rtmo_640'},
): CameraCalibration {
  if (correspondences.length > 256 || !Number.isFinite(floorY)) {
    throw new Error('Calibration requires a finite floor and at most 256 markers.');
  }
  const points = correspondences.map(point => modelPoint(point, options));
  const ground = points.filter(point => (point.worldY ?? floorY) === floorY);
  const elevated = points.filter(point => (point.worldY ?? floorY) !== floorY);
  if (ground.length < 4) {
    throw new Error('Camera calibration requires at least four ground fiducial correspondences.');
  }
  const homography = solveHomography(
    ground.map(point => [point.imageX, point.imageY]),
    ground.map(point => [point.worldX, point.worldZ]),
  );
  const inverse = solveHomography(
    ground.map(point => [point.worldX, point.worldZ]),
    ground.map(point => [point.imageX, point.imageY]),
  );
  const vertical = elevated.length ? solveVerticalColumn(elevated, inverse, floorY) : undefined;
  let squaredError = 0;
  let maxError = 0;
  for (const point of points) {
    const projected = projectAtHeight(inverse, vertical, point.worldX, point.worldZ,
      (point.worldY ?? floorY) - floorY);
    if (!projected) throw new Error('Calibration maps a marker to infinity.');
    const error = Math.hypot(projected[0] - point.imageX, projected[1] - point.imageY);
    maxError = Math.max(maxError, error);
    squaredError += error * error;
  }
  if (maxError > 6) throw new Error('Camera calibration marker reprojection error exceeds 6 px.');
  const forward = normalize3(forwardWorld);
  const right = normalize3([forward[2], 0, -forward[0]]);
  return {
    homographyImageToWorld: homography,
    homographyWorldToImage: inverse,
    floorY,
    forwardWorld: forward,
    rightWorld: right,
    reprojectionErrorPixels: Math.sqrt(squaredError / points.length),
    sightPolicy: options.sightPolicy ?? 'reachable',
    ...(vertical ? {vertical} : {}),
  };
}

function modelPoint(point: CalibrationCorrespondence, options: CalibrationOptions): CalibrationCorrespondence {
  const width = options.imageSpace === 'source' ? options.imageWidth : 640;
  const height = options.imageSpace === 'source' ? options.imageHeight : 640;
  if (!validDimension(width) || !validDimension(height) ||
      ![point.imageX, point.imageY, point.worldX, point.worldZ].every(Number.isFinite) ||
      (point.worldY !== undefined && !Number.isFinite(point.worldY)) ||
      point.imageX < 0 || point.imageY < 0 || point.imageX > width || point.imageY > height) {
    throw new Error('Calibration requires finite points within the declared image.');
  }
  if (options.imageSpace === 'rtmo_640') return point;
  // Match FFmpeg's aspect-preserving scale, then centered integer-pixel RGB padding.
  const scale = 640 / Math.max(width, height);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  if (w < 1 || h < 1) throw new Error('Calibration image aspect ratio is unusable.');
  return {...point, imageX: point.imageX * w / width + Math.floor((640 - w) / 2),
    imageY: point.imageY * h / height + Math.floor((640 - h) / 2)};
}

/**
 * The floor homography determines columns X, Z and translation of a pinhole
 * camera. Surveyed markers at nonzero height constrain the missing Y column.
 * Ground points alone never determine eye height.
 */
function solveVerticalColumn(
  points: readonly CalibrationCorrespondence[],
  h: CameraCalibration['homographyWorldToImage'],
  floorY: number,
): readonly [number, number, number] {
  if (points.length < 3) throw new Error('Use at least three surveyed elevated markers.');
  const rows: number[][] = [];
  const targets: number[] = [];
  for (const point of points) {
    const {worldX: x, worldZ: z, imageX: u, imageY: v} = point;
    const height = (point.worldY ?? floorY) - floorY;
    if (height <= 0) throw new Error('Elevated markers must be above floor_y.');
    const d = h[6] * x + h[7] * z + h[8];
    rows.push([height, 0, -height * u], [0, height, -height * v]);
    targets.push(u * d - h[0] * x - h[1] * z - h[2], v * d - h[3] * x - h[4] * z - h[5]);
  }
  const [x, y, z] = leastSquares(rows, targets);
  if (x === undefined || y === undefined || z === undefined || Math.hypot(x, y, z) < 1e-8) {
    throw new Error('Cannot resolve the vertical calibration axis.');
  }
  return [x, y, z];
}

function projectAtHeight(
  h: CameraCalibration['homographyWorldToImage'],
  vertical: CameraCalibration['vertical'],
  x: number, z: number, height: number,
): readonly [number, number] | undefined {
  if (height === 0 || !vertical) return finiteProjection(h, x, z);
  const d = h[6] * x + h[7] * z + h[8] + height * vertical[2];
  if (!Number.isFinite(d) || Math.abs(d) < 1e-9) return undefined;
  const u = (h[0] * x + h[1] * z + h[2] + height * vertical[0]) / d;
  const v = (h[3] * x + h[4] * z + h[5] + height * vertical[1]) / d;
  return Number.isFinite(u) && Number.isFinite(v) ? [u, v] : undefined;
}

export function poseToWorld(
  cameraId: string,
  frameSequence: number,
  detectionIndex: number,
  detection: PoseDetection,
  calibration: CameraCalibration,
): WorldPoseObservation | undefined {
  if (!Number.isFinite(detection.score) || detection.score < 0 || detection.score > 1 ||
      !Array.isArray(detection.keypoints)) return undefined;
  const leftAnkle = confident(detection.keypoints[15]);
  const rightAnkle = confident(detection.keypoints[16]);
  const contact = averagePoints([leftAnkle, rightAnkle].filter(isPoint));
  if (!contact) return undefined;
  const position = finiteProjection(
    calibration.homographyImageToWorld,
    contact.x,
    contact.y,
  );
  if (!position || !Number.isFinite(calibration.floorY)) return undefined;
  const [worldX, worldZ] = position;
  const pose = estimatePosture(detection.keypoints);
  const gaze = estimateGaze(detection.keypoints, calibration);
  const mode = calibration.sightPolicy ?? 'reachable';
  const eye = pose !== 'lying' && leftAnkle && rightAnkle && detection.score >= 0.5 &&
    (mode === 'reachable' || gaze)
    ? estimateEye(detection.keypoints, calibration, contact, position)
    : undefined;
  return {
    actorHint: `${cameraId}:${frameSequence}:${detectionIndex}`,
    position: [worldX, calibration.floorY, worldZ],
    gaze: gaze ?? [0, 0, 0],
    confidence: Math.min(detection.score, contact.confidence),
    posture: pose,
    ...(eye ? {sight: {mode, ...eye}} : {}),
  };
}

export function projectToWorld(
  homography: CameraCalibration['homographyImageToWorld'],
  imageX: number,
  imageY: number,
): readonly [number, number] {
  return project(homography, imageX, imageY);
}

function project(
  homography: CameraCalibration['homographyImageToWorld'],
  x: number,
  y: number,
): readonly [number, number] {
  const result = finiteProjection(homography, x, y);
  if (!result) throw new Error('Calibration maps this point to infinity.');
  return result;
}

function finiteProjection(
  homography: CameraCalibration['homographyImageToWorld'],
  x: number,
  y: number,
): readonly [number, number] | undefined {
  const divisor = homography[6] * x + homography[7] * y + homography[8];
  if (!Number.isFinite(divisor) || Math.abs(divisor) < 1e-9) {
    return undefined;
  }
  const first = (homography[0] * x + homography[1] * y + homography[2]) / divisor;
  const second = (homography[3] * x + homography[4] * y + homography[5]) / divisor;
  return Number.isFinite(first) && Number.isFinite(second) ? [first, second] : undefined;
}

function confident(point: PoseKeypoint | undefined): PoseKeypoint | undefined {
  return point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
    point.x >= 0 && point.y >= 0 && point.x <= 640 && point.y <= 640 &&
    Number.isFinite(point.confidence) && point.confidence >= 0.25 && point.confidence <= 1
    ? point : undefined;
}

function isPoint(point: PoseKeypoint | undefined): point is PoseKeypoint {
  return point !== undefined;
}

function averagePoints(points: readonly PoseKeypoint[]): PoseKeypoint | undefined {
  if (points.length === 0) return undefined;
  return {
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
    confidence: Math.min(...points.map((point) => point.confidence)),
  };
}

function estimatePosture(
  points: readonly PoseKeypoint[],
): WorldPoseObservation['posture'] {
  const shoulders = averagePoints(
    [confident(points[5]), confident(points[6])].filter(isPoint),
  );
  const hips = averagePoints(
    [confident(points[11]), confident(points[12])].filter(isPoint),
  );
  if (!shoulders || !hips) return 'standing';
  const horizontal = Math.abs(shoulders.x - hips.x);
  const vertical = Math.abs(shoulders.y - hips.y);
  if (horizontal > vertical * 1.2) return 'lying';
  // A long torso alone can make a standing thigh look short. A seated
  // thigh also has little vertical drop compared with its own lower leg.
  // Require agreement from complete legs and never splice opposite sides.
  let bentLeg = false;
  for (const side of [0, 1]) {
    const hip = confident(points[11 + side]);
    const knee = confident(points[13 + side]);
    const ankle = confident(points[15 + side]);
    if (!hip || !knee || !ankle) continue;
    const thigh = Math.abs(knee.y - hip.y);
    if (thigh >= vertical * 0.8 || 2 * thigh >= ankle.y - knee.y) return 'standing';
    bentLeg = true;
  }
  return bentLeg ? 'sitting' : 'standing';
}

function estimateEye(
  points: readonly PoseKeypoint[],
  calibration: CameraCalibration,
  contact: PoseKeypoint,
  [x, z]: readonly [number, number],
): {eye: readonly [number, number, number]; errorM: number} | undefined {
  const vertical = calibration.vertical;
  const left = confident(points[1]);
  const right = confident(points[2]);
  if (!vertical || !left || !right || Math.min(left.confidence, right.confidence, contact.confidence) < 0.5) {
    return undefined;
  }
  if (Math.hypot(left.x - right.x, left.y - right.y) < 2) return undefined;
  const u = (left.x + right.x) / 2;
  const v = (left.y + right.y) / 2;
  const h = calibration.homographyWorldToImage;
  const d = h[6] * x + h[7] * z + h[8];
  // Intersect the observed eye ray with the vertical above measured ground contact.
  // A leaning body, a poor viewing angle or missing markers can make this ambiguous.
  const a = vertical[0] - u * vertical[2];
  const b = vertical[1] - v * vertical[2];
  const height = (a * (u * d - h[0] * x - h[1] * z - h[2]) +
    b * (v * d - h[3] * x - h[4] * z - h[5])) / (a * a + b * b);
  if (!Number.isFinite(height) || height < 0.1 || height > 2.5 || d * (d + height * vertical[2]) <= 0) {
    return undefined;
  }
  const projection = projectAtHeight(h, vertical, x, z, height);
  if (!projection) return undefined;
  const residual = Math.hypot(projection[0] - u, projection[1] - v);
  const uncertaintyPx = 1 + 4 * (1 - Math.min(left.confidence, right.confidence, contact.confidence)) +
    calibration.reprojectionErrorPixels;
  const lateral = finiteProjection(calibration.homographyImageToWorld, contact.x + uncertaintyPx, contact.y);
  const depth = finiteProjection(calibration.homographyImageToWorld, contact.x, contact.y + uncertaintyPx);
  if (!lateral || !depth) return undefined;
  const verticalScale = Math.abs(d + height * vertical[2]) / Math.hypot(a, b);
  const errorM = 0.04 + Math.hypot(
    Math.hypot(lateral[0] - x, lateral[1] - z),
    Math.hypot(depth[0] - x, depth[1] - z),
    (residual + uncertaintyPx) * verticalScale,
  );
  if (!Number.isFinite(errorM) || errorM > 0.25) return undefined;
  return {eye: [x, calibration.floorY + height, z], errorM};
}

/** Head orientation is an opt-in proxy. A camera bearing alone cannot supply gaze. */
function estimateGaze(
  points: readonly PoseKeypoint[],
  calibration: CameraCalibration,
): readonly [number, number, number] | undefined {
  const left = confident(points[1]);
  const right = confident(points[2]);
  const nose = confident(points[0]);
  const leftShoulder = confident(points[5]);
  const rightShoulder = confident(points[6]);
  if (!left || !right || !nose || !leftShoulder || !rightShoulder ||
      Math.min(left.confidence, right.confidence, nose.confidence, leftShoulder.confidence,
        rightShoulder.confidence) < 0.6) return undefined;
  const eyeWidth = Math.abs(left.x - right.x);
  const shoulderWidth = Math.abs(leftShoulder.x - rightShoulder.x);
  if (eyeWidth < 2 || shoulderWidth < eyeWidth || Math.abs(left.y - right.y) > eyeWidth * 0.6) return undefined;
  const yaw = (nose.x - (left.x + right.x) / 2) / eyeWidth;
  const pitch = (nose.y - (left.y + right.y) / 2) / eyeWidth;
  if (Math.abs(yaw) > 0.8 || pitch < -0.1 || pitch > 1.2) return undefined;
  // Front-facing eyes and nose point toward the observing camera, whose positive
  // forward axis points into the room. Do not infer pupil tracking from body pose.
  return normalize3([
    -calibration.forwardWorld[0] + calibration.rightWorld[0] * yaw,
    -calibration.forwardWorld[1] - Math.max(-0.4, Math.min(0.4, pitch - 0.5)),
    -calibration.forwardWorld[2] + calibration.rightWorld[2] * yaw,
  ]);
}

function normalize3(
  value: readonly [number, number, number],
): readonly [number, number, number] {
  const magnitude = Math.hypot(value[0], value[1], value[2]);
  if (!Number.isFinite(magnitude) || magnitude < 1e-9) {
    throw new Error('Calibration orientation vector must be non-zero and finite.');
  }
  return [value[0] / magnitude, value[1] / magnitude, value[2] / magnitude];
}

/** Small (3 or 8 columns) rank-checked QR avoids squaring the fit's condition number. */
function leastSquares(rows: readonly number[][], targets: readonly number[]): number[] {
  const size = rows[0]?.length ?? 0;
  const q: number[][] = [];
  const r: number[][] = [];
  const projected: number[] = [];
  const dot = (a: readonly number[], b: readonly number[]) =>
    a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
  for (let j = 0; j < size; ++j) {
    let v = rows.map(row => row[j] ?? 0);
    const originalLength = Math.hypot(...v);
    const column: number[] = [];
    for (const basis of q) {
      const component = dot(basis, v);
      column.push(component);
      v = v.map((entry, index) => entry - component * (basis[index] ?? 0));
    }
    const length = Math.hypot(...v);
    if (!Number.isFinite(length) || length <= 1e-10 * Math.max(1, originalLength)) {
      throw new Error('Calibration correspondences are degenerate.');
    }
    const basis = v.map(entry => entry / length);
    q.push(basis);
    r.push([...column, length]);
    projected.push(dot(basis, targets));
  }
  const x: number[] = [];
  for (let i = size - 1; i >= 0; --i) {
    let value = projected[i] ?? 0;
    for (let j = i + 1; j < size; ++j) value -= (r[j]?.[i] ?? 0) * (x[j] ?? 0);
    const entry = value / (r[i]?.[i] ?? 0);
    if (!Number.isFinite(entry)) throw new Error('Calibration fit is not finite.');
    x[i] = entry;
  }
  return x;
}

function solveHomography(
  inputs: readonly (readonly [number, number])[],
  outputs: readonly (readonly [number, number])[],
): CameraCalibration['homographyImageToWorld'] {
  const rows: number[][] = [];
  const targets: number[] = [];
  for (let index = 0; index < inputs.length; index += 1) {
    const [u, v] = inputs[index] ?? [0, 0];
    const [x, z] = outputs[index] ?? [0, 0];
    rows.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
    targets.push(x);
    rows.push([0, 0, 0, u, v, 1, -z * u, -z * v]);
    targets.push(z);
  }
  const parameters = leastSquares(rows, targets);
  return [
    parameters[0] ?? 0,
    parameters[1] ?? 0,
    parameters[2] ?? 0,
    parameters[3] ?? 0,
    parameters[4] ?? 0,
    parameters[5] ?? 0,
    parameters[6] ?? 0,
    parameters[7] ?? 0,
    1,
  ];
}
