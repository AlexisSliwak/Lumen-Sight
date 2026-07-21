import type {PoseDetection, PoseKeypoint} from '../types.js';

export interface CalibrationCorrespondence {
  readonly imageX: number;
  readonly imageY: number;
  readonly worldX: number;
  readonly worldZ: number;
}

export interface CameraCalibration {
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
}

export function solvePlanarCalibration(
  correspondences: readonly CalibrationCorrespondence[],
  floorY: number,
  forwardWorld: readonly [number, number, number],
): CameraCalibration {
  if (correspondences.length < 4) {
    throw new Error('Camera calibration requires at least four fiducial correspondences.');
  }
  for (const point of correspondences) {
    if (!Object.values(point).every(Number.isFinite)) {
      throw new Error('Calibration correspondences must be finite.');
    }
  }
  const homography = solveHomography(
    correspondences.map((point) => [point.imageX, point.imageY] as const),
    correspondences.map((point) => [point.worldX, point.worldZ] as const),
  );
  const inverse = solveHomography(
    correspondences.map((point) => [point.worldX, point.worldZ] as const),
    correspondences.map((point) => [point.imageX, point.imageY] as const),
  );
  let squaredError = 0;
  for (const point of correspondences) {
    const projected = project(inverse, point.worldX, point.worldZ);
    squaredError +=
      (projected[0] - point.imageX) ** 2 +
      (projected[1] - point.imageY) ** 2;
  }
  const forward = normalize3(forwardWorld);
  const right = normalize3([forward[2], 0, -forward[0]]);
  return {
    homographyImageToWorld: homography,
    homographyWorldToImage: inverse,
    floorY,
    forwardWorld: forward,
    rightWorld: right,
    reprojectionErrorPixels: Math.sqrt(squaredError / correspondences.length),
  };
}

export function poseToWorld(
  cameraId: string,
  frameSequence: number,
  detectionIndex: number,
  detection: PoseDetection,
  calibration: CameraCalibration,
): WorldPoseObservation | undefined {
  const leftAnkle = confident(detection.keypoints[15]);
  const rightAnkle = confident(detection.keypoints[16]);
  const contact = averagePoints([leftAnkle, rightAnkle].filter(isPoint));
  if (!contact) return undefined;
  const [worldX, worldZ] = projectToWorld(
    calibration.homographyImageToWorld,
    contact.x,
    contact.y,
  );
  const gaze = estimateGaze(detection.keypoints, calibration);
  return {
    actorHint: `${cameraId}:${frameSequence}:${detectionIndex}`,
    position: [worldX, calibration.floorY, worldZ],
    gaze,
    confidence: Math.min(detection.score, contact.confidence),
    posture: estimatePosture(detection.keypoints),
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
  const divisor = homography[6] * x + homography[7] * y + homography[8];
  if (!Number.isFinite(divisor) || Math.abs(divisor) < 1e-9) {
    throw new Error('Calibration maps this point to infinity.');
  }
  return [
    (homography[0] * x + homography[1] * y + homography[2]) / divisor,
    (homography[3] * x + homography[4] * y + homography[5]) / divisor,
  ];
}

function confident(point: PoseKeypoint | undefined): PoseKeypoint | undefined {
  return point && point.confidence >= 0.25 ? point : undefined;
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
  const knees = averagePoints(
    [confident(points[13]), confident(points[14])].filter(isPoint),
  );
  if (!shoulders || !hips) return 'standing';
  const horizontal = Math.abs(shoulders.x - hips.x);
  const vertical = Math.abs(shoulders.y - hips.y);
  if (horizontal > vertical * 1.2) return 'lying';
  if (knees && Math.abs(knees.y - hips.y) < vertical * 0.8) return 'sitting';
  return 'standing';
}

function estimateGaze(
  points: readonly PoseKeypoint[],
  calibration: CameraCalibration,
): readonly [number, number, number] {
  const eyes = averagePoints(
    [confident(points[1]), confident(points[2])].filter(isPoint),
  );
  const nose = confident(points[0]);
  const shoulders = averagePoints(
    [confident(points[5]), confident(points[6])].filter(isPoint),
  );
  if (!eyes || !nose || !shoulders) return calibration.forwardWorld;
  const shoulderWidth = Math.max(
    Math.abs((points[5]?.x ?? shoulders.x) - (points[6]?.x ?? shoulders.x)),
    1,
  );
  const yaw = Math.max(-0.8, Math.min(0.8, (nose.x - eyes.x) / shoulderWidth * 2));
  const pitch = Math.max(-0.4, Math.min(0.4, (nose.y - eyes.y) / shoulderWidth));
  return normalize3([
    calibration.forwardWorld[0] + calibration.rightWorld[0] * yaw,
    calibration.forwardWorld[1] + pitch,
    calibration.forwardWorld[2] + calibration.rightWorld[2] * yaw,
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

function leastSquares(rows: readonly number[][], targets: readonly number[]): number[] {
  const size = 8;
  const normal = Array.from({length: size}, () => Array(size + 1).fill(0) as number[]);
  for (let row = 0; row < rows.length; row += 1) {
    for (let column = 0; column < size; column += 1) {
      for (let inner = 0; inner < size; inner += 1) {
        normal[column]![inner] =
          (normal[column]?.[inner] ?? 0) +
          (rows[row]?.[column] ?? 0) * (rows[row]?.[inner] ?? 0);
      }
      normal[column]![size] =
        (normal[column]?.[size] ?? 0) +
        (rows[row]?.[column] ?? 0) * (targets[row] ?? 0);
    }
  }
  for (let pivot = 0; pivot < size; pivot += 1) {
    let winner = pivot;
    for (let row = pivot + 1; row < size; row += 1) {
      if (Math.abs(normal[row]?.[pivot] ?? 0) > Math.abs(normal[winner]?.[pivot] ?? 0)) {
        winner = row;
      }
    }
    [normal[pivot], normal[winner]] = [normal[winner]!, normal[pivot]!];
    const divisor = normal[pivot]?.[pivot] ?? 0;
    if (Math.abs(divisor) < 1e-10) {
      throw new Error('Calibration correspondences are degenerate.');
    }
    for (let column = pivot; column <= size; column += 1) {
      normal[pivot]![column] = (normal[pivot]?.[column] ?? 0) / divisor;
    }
    for (let row = 0; row < size; row += 1) {
      if (row === pivot) continue;
      const factor = normal[row]?.[pivot] ?? 0;
      for (let column = pivot; column <= size; column += 1) {
        normal[row]![column] =
          (normal[row]?.[column] ?? 0) -
          factor * (normal[pivot]?.[column] ?? 0);
      }
    }
  }
  return normal.map((row) => row[size] ?? 0);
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
