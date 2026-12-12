import type {CompletedCaptureFrame} from './capture.js';

type Point = readonly [number, number, number];
type Anchor = {local: Point; surveyed: Point};
type Registration =
  | {ok: true; transform: (pose: readonly number[]) => readonly number[]; residualM?: number}
  | {ok: false; reason: string};

function point(value: unknown): Point | undefined {
  if (!Array.isArray(value) || value.length !== 3 ||
      !value.every((v: unknown) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100_000)) {
    return undefined;
  }
  return [value[0], value[1], value[2]];
}

// A marker may be on a tracked RGB frame with no metric depth. Validate its
// pose here even if that particular frame never reaches the native adapter.
function cameraPosition(value: unknown): Point | undefined {
  if (!Array.isArray(value) || value.length !== 16 || !value.every(Number.isFinite)) return undefined;
  const [xx, xy, xz, xw, yx, yy, yz, yw, zx, zy, zz, zw, x, y, z, w] = value;
  const epsilon = 1e-4;
  if (Math.max(Math.abs(xw), Math.abs(yw), Math.abs(zw), Math.abs(w - 1),
    Math.abs(xx * xx + xy * xy + xz * xz - 1),
    Math.abs(yx * yx + yy * yy + yz * yz - 1),
    Math.abs(zx * zx + zy * zy + zz * zz - 1),
    Math.abs(xx * yx + xy * yy + xz * yz),
    Math.abs(xx * zx + xy * zy + xz * zz),
    Math.abs(yx * zx + yy * zy + yz * zz),
    Math.abs(xx * (yy * zz - yz * zy) - yx * (xy * zz - xz * zy) +
      zx * (xy * yz - xz * yy) - 1)) > epsilon) return undefined;
  return point([x, y, z]);
}

/**
 * Both native producers use a gravity-aligned, right-handed metric space.
 * Fit yaw and translation with A, B only. Never scale the room to fit an
 * inconsistent survey. C is an independent, off-axis validation point.
 */
export function registerPass(
  frames: readonly CompletedCaptureFrame[],
  worldRevision: number,
): Registration {
  const anchors: Anchor[] = [];
  for (const {metadata} of frames) {
    const marker = metadata.survey_anchor;
    if (marker === undefined) continue;
    if (anchors.length === 3 || !marker || typeof marker !== 'object' ||
        !('world_revision' in marker) || !('position_m' in marker)) {
      return {ok: false, reason: 'invalid_survey_anchor'};
    }
    if (marker.world_revision !== worldRevision) return {ok: false, reason: 'survey_world_changed'};
    const surveyed = point(marker.position_m);
    const local = cameraPosition(metadata.pose_transform_column_major);
    if (!surveyed) return {ok: false, reason: 'invalid_survey_anchor'};
    if (!local || typeof metadata.pose_confidence !== 'number' ||
        !Number.isFinite(metadata.pose_confidence) || metadata.pose_confidence < 0.8 ||
        metadata.pose_confidence > 1) return {ok: false, reason: 'survey_pose_unavailable'};
    anchors.push({local, surveyed});
  }
  // The first pass can establish the origin of a new, empty property.
  if (anchors.length === 0 && worldRevision === 0) return {ok: true, transform: pose => pose};
  const [a, b, check] = anchors;
  if (!a || !b || !check) return {ok: false, reason: 'survey_anchors_required'};

  const dx = b.local[0] - a.local[0], dz = b.local[2] - a.local[2];
  const ux = b.surveyed[0] - a.surveyed[0], uz = b.surveyed[2] - a.surveyed[2];
  const measured = Math.hypot(dx, dz), surveyed = Math.hypot(ux, uz);
  if (surveyed < 1 || measured < 0.95) return {ok: false, reason: 'survey_baseline_too_short'};
  if (Math.abs(measured - surveyed) > Math.max(0.03, surveyed * 0.02) ||
      Math.abs((b.local[1] - a.local[1]) - (b.surveyed[1] - a.surveyed[1])) > 0.08) {
    return {ok: false, reason: 'survey_scale_mismatch'};
  }
  const offset = Math.abs(ux * (check.surveyed[2] - a.surveyed[2]) -
    uz * (check.surveyed[0] - a.surveyed[0])) / surveyed;
  if (offset < 0.5) return {ok: false, reason: 'survey_check_too_close'};

  const cos = (dx * ux + dz * uz) / (measured * surveyed);
  const sin = (dx * uz - dz * ux) / (measured * surveyed);
  const tx = a.surveyed[0] - cos * a.local[0] + sin * a.local[2];
  const ty = a.surveyed[1] - a.local[1];
  const tz = a.surveyed[2] - sin * a.local[0] - cos * a.local[2];
  const [x, y, z] = check.local;
  const residualM = Math.hypot(
    cos * x - sin * z + tx - check.surveyed[0],
    y + ty - check.surveyed[1],
    sin * x + cos * z + tz - check.surveyed[2],
  );
  if (residualM > 0.10) return {ok: false, reason: 'survey_check_failed'};

  return {
    ok: true, residualM,
    transform(pose) {
      // Left-multiply the full camera-to-pass transform, including its basis.
      const result = [...pose];
      for (let c = 0; c < 16; c += 4) {
        const x0 = pose[c], y0 = pose[c + 1], z0 = pose[c + 2];
        if (x0 === undefined || y0 === undefined || z0 === undefined) {
          throw new Error('A camera pose must have sixteen components.');
        }
        result[c] = cos * x0 - sin * z0 + (c === 12 ? tx : 0);
        result[c + 1] = y0 + (c === 12 ? ty : 0);
        result[c + 2] = sin * x0 + cos * z0 + (c === 12 ? tz : 0);
      }
      return result;
    },
  };
}
