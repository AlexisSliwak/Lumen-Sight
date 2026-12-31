import {ApiError} from './api';
import {PairingRequired} from './pairing';
import {CaptureIntegrityError, type PassSummary} from './spool';
import {boolean, choice, integer, list, object, string, type Json} from './validation';

export interface SurveyMarker {
  world_revision: number;
  position_m: [number, number, number];
}
export interface CapturePreview {
  captureId: string;
  home: string;
  digest: string;
  base: number;
  frames: number;
  voxels: number;
  errorM: number | null;
  points: [number, number, number][];
}
export function mappingStatus(raw: Json, home: string) {
  if (raw.home_id !== home) throw new Error('Another property returned this mapping status.');
  return {
    worldRevision: integer(raw.world_revision),
    fallback: boolean(raw.rgb_depth_fallback),
    registrationRequired: boolean(raw.registration_required),
    activeLease: boolean(raw.active_lease),
  };
}

export function checkCheckpoint(start: Json, pass: PassSummary): void {
  if (start.home_id !== pass.home_id || start.capture_id !== pass.capture_id ||
      (start.state !== 'open' && start.state !== 'complete'))
    throw new Error('Capture response does not match this pass.');
  if (start.next_sequence === undefined) {
    throw new ApiError(409, 'Update the controller to verify upload continuity.', 'capture_version');
  }
  const prefix = pass.next_sequence - pass.pending_frames;
  const next = integer(start.next_sequence);
  const count = start.frame_count === undefined ? next : integer(start.frame_count);
  // The most recent frame may have been finalized before its ACK was lost.
  // Resend that frame and require a full matching ACK again before deletion.
  if (next < prefix || count < next || count > pass.next_sequence || count > prefix + 1 ||
      (start.state === 'complete' && (pass.pending_frames > 0 || pass.state === 'active'))) {
    throw new ApiError(409, 'Capture history differs. Keep this pass and verify the controller.', 'capture_gap');
  }
}

export function readPreview(pass: PassSummary, result: Json): CapturePreview {
  const data = object(result.reconstruction);
  const digest = string(data.review_digest);
  const points = list(data.preview_points);
  const base = integer(data.world_revision);
  const frames = integer(data.qualified_frames);
  const voxels = integer(data.voxel_count);
  if (data.decision !== 'pending' || !/^[0-9a-f]{64}$/.test(digest) ||
      !frames || frames > pass.next_sequence || !voxels || !points.length || points.length > 512)
    throw new Error('Invalid mapping preview.');
  const error = data.registration_error_m;
  if ((base > 0 && error === undefined) ||
      (error !== undefined && (typeof error !== 'number' || !Number.isFinite(error) || error < 0 || error > 0.10)))
    throw new Error('Invalid survey result.');
  return {
    captureId: pass.capture_id, home: pass.home_id, digest,
    base, frames, voxels, errorM: error ?? null,
    points: points.map(point => {
      const position = list(point);
      const [x, y, z] = position;
      if (position.length !== 3 || typeof x !== 'number' || typeof y !== 'number' ||
          typeof z !== 'number' || !position.every(value =>
            typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000))
        throw new Error('Invalid preview point.');
      return [x, y, z];
    }),
  };
}

export function uploadProblem(error: unknown): string {
  if (error instanceof CaptureIntegrityError)
    return 'A stored capture chunk failed its integrity check.';
  if (error instanceof PairingRequired) return error.message;
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403)
      return 'The controller could not verify access. Pair this phone again if the problem continues.';
    if (error.code || error.status >= 500) return error.message;
  }
  return 'Retry when the local edge is reachable.';
}

// Advisory copy mirrors PatchPolicy. Only the controller qualifies uploaded frames.
export const minimumFrames = 30;
export const minimumSpanSeconds = 3;
export const captureMinimum = `The controller needs ${minimumFrames} qualified frames spanning at least ${minimumSpanSeconds} seconds.`;
const steadyTracking = 'Move slowly in good light and keep textured surfaces in view for steady tracking.';
const overlappingViews = 'Move between viewpoints with overlapping views of the same surfaces.';
const quality: Readonly<Record<string, string>> = {
  insufficient_frames: captureMinimum,
  insufficient_evidence_span: captureMinimum,
  unstable_pose: steadyTracking,
  confidence_below_threshold: steadyTracking,
  empty_patch: 'Keep walls and floors in view so the camera can measure depth.',
  needs_multiple_viewpoints_or_metric_depth: overlappingViews,
  rgb_pose_quality_insufficient: 'Use a phone with pose tracking and wait for a steady pose before moving.',
  rgb_depth_inference_failed: 'Check depth estimation on the controller or use a phone with metric depth.',
  rgb_multiview_baseline_insufficient: overlappingViews,
  rgb_multiview_scale_quality_failed: overlappingViews,
  rgb_multiview_scale_unavailable: overlappingViews,
  rgb_photometric_consistency_failed: 'Keep lighting steady and avoid reflections and moving subjects.',
  metric_depth_unavailable: 'Use a phone with metric depth or enable controller depth estimation for a phone with pose tracking.',
};

const repair: Readonly<Record<string, string>> = {
  survey_anchors_required: 'Mark three surveyed camera positions during a new pass.',
  survey_world_changed: 'Refresh the current model and survey again.',
  invalid_survey_anchor: 'Use exactly three valid surveyed positions.',
  survey_pose_unavailable: 'Wait for steady pose tracking before marking each point.',
  survey_baseline_too_short: 'Separate the first two surveyed positions by at least 1 m.',
  survey_scale_mismatch: 'Check the measured baseline and camera heights.',
  survey_check_too_close: 'Place the third point at least 0.5 m away from the first survey line.',
  survey_check_failed: 'The independent survey check missed by over 10 cm. Check the room and marker order.',
};

export function completionDetail(result: Json): string {
  if (result.reconstruction === undefined)
    return 'Pass uploaded. The edge did not report a reconstruction result.';
  const reconstruction = object(result.reconstruction),
    decision = choice(reconstruction.decision, ['commit', 'pending', 'reject']),
    reasons = list(reconstruction.reasons).slice(0, 8).map(string);
  if (decision === 'commit') {
    const revision = integer(reconstruction.world_revision),
      sync = choice(reconstruction.cloud_sync, ['queued', 'complete', 'not_required']);
    return `World updated to revision ${revision}. ${sync === 'queued'
      ? 'Cloud synchronization queued.'
      : sync === 'complete' ? 'Cloud synchronization complete.' : 'Cloud synchronization not required.'}`;
  }
  for (const reason of reasons) {
    if (Object.hasOwn(repair, reason)) return `World unchanged. ${repair[reason]}`;
  }
  const advice = new Set<string>();
  for (const reason of reasons) {
    const step = Object.hasOwn(quality, reason) && quality[reason];
    if (step) advice.add(step);
  }
  if (advice.size) return 'World unchanged. Start a new pass. ' + [...advice].join(' ');
  const issue = decision === 'pending' ? 'More mapping data required' : 'Mapping rejected';
  const codes = reasons.filter(reason => /^[a-z_0-9]{1,80}$/.test(reason));
  return `World unchanged. ${issue}${codes.length ? ': ' + codes.join(', ') : ''}.`;
}
