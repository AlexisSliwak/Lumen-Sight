import type {OverrideDetails} from './generated/light-overrides.js';

export type HomeLifecycle = 'draft' | 'shadow' | 'active' | 'degraded';
export type CameraConnectionState =
  | 'discovering'
  | 'connecting'
  | 'online'
  | 'degraded'
  | 'offline'
  | 'auth_error';
export type ReportedLightState = 'on' | 'off' | 'unknown' | 'unavailable';
export type LightOverrideMode =
  | 'auto'
  | 'forced_on'
  | 'forced_off'
  | 'external_override';

export function parseHomeLifecycle(value: unknown): HomeLifecycle {
  if (value === 'draft' || value === 'shadow' || value === 'active' || value === 'degraded') return value;
  throw new Error('Home lifecycle must be draft, shadow, active, or degraded.');
}

export function parseManualLightMode(value: unknown): Exclude<LightOverrideMode, 'external_override'> {
  if (value === 'auto' || value === 'forced_on' || value === 'forced_off') return value;
  throw new Error('Manual light mode must be auto, forced_on, or forced_off.');
}

export interface EdgeCamera {
  readonly homeId: string;
  readonly id: string;
  readonly name: string;
  readonly sourceKind: 'onvif' | 'rtsp';
  readonly sourceAddress: string;
  readonly secretRef: string;
  readonly profileToken?: string;
  readonly state: CameraConnectionState;
  readonly calibrated: boolean;
  readonly cloudFallbackAllowed: boolean;
  readonly cloudFallbackActive: boolean;
  /** Changes whenever an accepted calibration or consent is replaced. */
  readonly calibrationId?: string;
  readonly eyeCalibrated?: boolean;
  readonly sightPolicy?: 'reachable' | 'in_view';
  readonly consentRevision?: number;
  readonly reprojectionErrorPixels?: number;
  readonly lastFrameAt?: number;
  readonly sampleFps: number;
  readonly healthIssue?: import('./generated/camera-health.js').CameraIssue | null;
  readonly diagnostic?: string;
  readonly observedAt: number;
}

export interface EdgeLight extends OverrideDetails {
  readonly homeId: string;
  readonly id: string;
  readonly name: string;
  readonly entityId: string;
  readonly zoneIds: readonly string[];
  readonly outside: boolean;
  readonly allowInferredOccupancy: boolean;
  readonly managed: boolean;
  readonly desiredOn: boolean;
  readonly reportedState: ReportedLightState;
  readonly overrideMode: LightOverrideMode;
  readonly connected: boolean;
  readonly lastReason: string;
  readonly observedAt: number;
}

export interface EdgeOccupancy {
  readonly homeId: string;
  readonly sectionId: string;
  readonly name: string;
  readonly count: number;
  readonly confidence: 'confirmed' | 'uncertain';
  readonly uncertainCount?: number;
  readonly coverageUncertain?: boolean;
  readonly coverage?: 'covered' | 'partial' | 'blind';
  readonly inferredOccupancyEnabled?: boolean;
  readonly outdoor: boolean;
  readonly lastEvidenceMonotonicMs: number;
  readonly expiresMonotonicMs?: number;
}

export type EdgeZoneTransition = 'off' | 'turning_on' | 'on' | 'pending_off';

export interface EdgeZone {
  readonly homeId: string;
  readonly id: string;
  readonly transition: EdgeZoneTransition;
  readonly active: boolean;
  readonly reasons: readonly (
    | 'direct_visibility'
    | 'blind_occupancy'
    | 'manual_override'
  )[];
}

export interface EdgeHome {
  readonly id: string;
  readonly name: string;
  readonly lifecycle: HomeLifecycle;
  readonly worldRevision: number;
  readonly configRevision: number;
  readonly eventSequence: number;
}

export interface RuntimeSnapshot {
  readonly home: EdgeHome;
  readonly appliedLifecycle?: HomeLifecycle;
  readonly lifecycleStatus?: 'local_pause';
  readonly appliedConfigRevision?: number;
  readonly edgeId: string;
  readonly connectedToCloud: boolean;
  readonly activeLease: boolean;
  readonly cameras: readonly EdgeCamera[];
  readonly lights: readonly EdgeLight[];
  readonly occupancy: readonly EdgeOccupancy[];
  readonly zones: readonly EdgeZone[];
}

export interface OutboxEvent {
  readonly id: number;
  readonly homeId: string;
  readonly sequence: number;
  readonly kind: string;
  readonly payload: string;
  readonly createdAt: number;
}

export interface DiscoveredCamera {
  readonly endpointReference: string;
  readonly xaddrs: readonly string[];
  readonly scopes: readonly string[];
}

export interface RawVideoFrame {
  readonly cameraId: string;
  readonly sequence: number;
  readonly capturedAtMonotonicNs: bigint;
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

export interface PoseKeypoint {
  readonly x: number;
  readonly y: number;
  readonly confidence: number;
}

export interface PoseDetection {
  readonly score: number;
  readonly bounds: readonly [number, number, number, number];
  readonly keypoints: readonly PoseKeypoint[];
}
