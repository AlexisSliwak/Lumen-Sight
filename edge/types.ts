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
  readonly sampleFps: number;
  readonly diagnostic?: string;
  readonly observedAt: number;
}

export interface EdgeLight {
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
