// Generated from shared/camera-health.ts by pnpm run protocol:generate.
// Only these codes can leave a controller. Decoder errors may contain private URLs.
const advice = {
  source_unbound: {
    label: 'Camera binding unavailable',
    action: 'Check the local source and credentials in Studio. Bind this camera ID if needed, then check calibration.',
  },
  authentication_failed: {
    label: 'Camera sign-in failed',
    action: 'Check the camera account and stream permissions. Update the local binding in Studio if credentials changed.',
  },
  stream_failed: {
    label: 'Stream unavailable',
    action: 'Check that the controller can reach the camera and open its selected stream.',
  },
  no_frames: {
    label: 'Frames stopped',
    action: 'Check camera power and the local network. The controller retries automatically.',
  },
  calibration_missing: {
    label: 'Calibration unavailable',
    action: 'Review the source and calibration points in Studio before calibrating again.',
  },
  inference_failed: {
    label: 'Local inference failed',
    action: 'Check the RTMO model and available memory on the controller.',
  },
  cloud_failed: {
    label: 'Cloud fallback failed',
    action: 'Check local inference first, then the controller’s connection to the cloud worker.',
  },
  late_frame: {
    label: 'Late frame skipped',
    action: 'If this repeats, check stream latency and controller load.',
  },
  processing_busy: {
    label: 'Processing backlog',
    action: 'The controller dropped an older frame. Check its CPU and memory use if this repeats.',
  },
  frame_rejected: {
    label: 'Frame rejected',
    action: 'Check the controller’s processing service and the active model before relying on this camera.',
  },
};

export type CameraIssue = keyof typeof advice;
export const cameraIssues = Object.keys(advice);

function recognized(value: unknown): value is CameraIssue {
  return typeof value === 'string' && Object.hasOwn(advice, value);
}

export function cameraIssue(value: unknown): CameraIssue | null {
  return recognized(value) ? value : null;
}

export function cameraAdvice(value: unknown) {
  return recognized(value) ? advice[value] : undefined;
}
