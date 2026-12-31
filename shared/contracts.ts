import type {OverrideDetails} from './light-overrides.js';

export const API_VERSION = 'v2' as const;

export type HouseholdRole = 'owner' | 'manager' | 'viewer';
export type HomeLifecycle = 'draft' | 'shadow' | 'active' | 'degraded';
export type CameraState =
  | 'discovering'
  | 'connecting'
  | 'online'
  | 'degraded'
  | 'offline'
  | 'auth_error';
export type EdgeState =
  | 'unpaired'
  | 'pairing'
  | 'online'
  | 'degraded'
  | 'offline';
export type LightReportedState = 'on' | 'off' | 'unknown' | 'unavailable';
export type LightOverrideMode =
  | 'auto'
  | 'forced_on'
  | 'forced_off'
  | 'external_override';
export type ActivationReason =
  | 'direct_visibility'
  | 'blind_occupancy'
  | 'manual_override';
export type ZoneTransition = 'off' | 'turning_on' | 'on' | 'pending_off';
export type SectionKind = 'indoor' | 'outdoor_property';
export type OccupancyConfidence = 'confirmed' | 'uncertain';

/** Requested mode and controller proof are independent, including while offline. */
export interface LifecycleReceipt {
  readonly lifecycleStatus?: 'unconfirmed' | 'queued' | 'applied' | 'rejected';
  readonly appliedLifecycle?: HomeLifecycle | null;
  readonly appliedConfigRevision?: number | null;
  readonly lifecycleError?: string | null;
}

export interface HomeSummary extends LifecycleReceipt {
  readonly id: string;
  readonly householdId: string;
  readonly name: string;
  readonly role: HouseholdRole;
  readonly edgeOnline?: boolean;
  readonly lifecycle: HomeLifecycle;
  readonly worldRevision: number;
  readonly configRevision: number;
  readonly eventSequence: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ActivationExample {
  readonly code: string;
  readonly kind: 'camera' | 'light' | 'section' | 'model_camera' | 'model_fixture';
  readonly id: string;
}

/** Eligibility for an Owner to request activation. The edge revalidates before applying it. */
export interface ActivationReadiness {
  readonly homeId: string;
  readonly configRevision: number;
  readonly worldRevision: number;
  readonly activeLease: boolean;
  readonly canActivate: boolean;
  readonly blockers: readonly string[];
  /** Up to three examples per blocker. Model records may have no matching device. */
  readonly affected?: readonly ActivationExample[];
}

export interface EdgeStatus {
  readonly id: string | null;
  readonly edgeId?: string;
  readonly homeId: string;
  readonly state: EdgeState;
  readonly online?: boolean;
  readonly lastSeenAt: string | null;
  readonly lastSeen?: string | null;
  readonly leaseExpiresAt: string | null;
  readonly pairingExpiresAt?: string;
  readonly version: string | null;
  readonly architecture: string | null;
}

export interface CameraStatus {
  readonly id: string;
  readonly homeId: string;
  readonly name: string;
  readonly state: CameraState;
  readonly sourceKind: 'onvif' | 'rtsp';
  readonly discoveryId?: string;
  readonly profile: 'T' | 'S' | 'manual';
  readonly calibrated: boolean;
  readonly eyeCalibrated?: boolean | null;
  readonly reprojectionError: number | null;
  readonly cloudInferenceEnabled: boolean;
  /** Omitted or null means there is no current observation of the backend. */
  readonly cloudInferenceActive?: boolean | null;
  readonly lastHealthAt?: string | null;
  /** Cause reported with the last camera state, independent of current cloud activity. */
  readonly healthIssue?: import('./camera-health.js').CameraIssue | null;
  readonly calibrationStatus?: 'queued' | 'applied' | 'rejected';
  readonly calibrationError?: string | null;
  readonly inferenceFps: number;
  readonly lastFrameAt: string | null;
}

export interface SectionOccupancy {
  readonly sectionId: string;
  readonly homeId: string;
  readonly name: string;
  readonly kind: SectionKind;
  readonly classification: SectionKind;
  readonly count: number;
  readonly confidence: OccupancyConfidence;
  readonly uncertainCount?: number;
  readonly coverageUncertain?: boolean;
  readonly coverage?: 'covered' | 'partial' | 'blind';
  readonly inferredOccupancyEnabled: boolean;
  readonly updatedAt: string;
}

export interface OccupancyReconciliationReceipt {
  readonly homeId: string;
  readonly sectionId: string;
  readonly requestId: string;
  /** Older coordinators only confirm queue acceptance. */
  readonly correctionId?: string;
  readonly requestedCount: number;
  readonly status: 'queued';
}

export interface OccupancyCorrection {
  readonly correctionId: string;
  readonly sectionId: string;
  readonly requestedCount: number;
  readonly worldRevision: number;
  readonly status: 'queued' | 'applied' | 'rejected' | 'unconfirmed';
}

export interface ZoneRuntimeState {
  readonly id: string;
  readonly homeId: string;
  readonly name: string;
  readonly sectionId: string | null;
  readonly transition: ZoneTransition;
  readonly active: boolean;
  readonly reasons: readonly ActivationReason[];
}

export interface LightRuntimeState extends OverrideDetails {
  readonly id: string;
  readonly homeId: string;
  readonly displayName: string;
  readonly entityId: string;
  readonly classification: SectionKind;
  readonly zoneIds: readonly string[];
  readonly inferredOccupancyEligible: boolean;
  readonly managed: boolean;
  readonly desiredOn: boolean;
  readonly reportedState: LightReportedState;
  readonly connected: boolean;
  readonly overrideMode: LightOverrideMode;
  readonly lastReason: ActivationReason | null;
  readonly observedAt: string | null;
}

export interface RuntimeSnapshot extends LifecycleReceipt {
  readonly homeId: string;
  readonly worldRevision: number;
  readonly configRevision: number;
  readonly eventSequence: number;
  readonly lifecycle: HomeLifecycle;
  readonly home: HomeSummary;
  readonly edge: EdgeStatus;
  readonly cameras: readonly CameraStatus[];
  readonly occupancy: readonly SectionOccupancy[];
  readonly occupancyCorrections?: readonly OccupancyCorrection[];
  readonly zones: readonly ZoneRuntimeState[];
  readonly lights: readonly LightRuntimeState[];
}

export type RuntimeEventKind =
  | 'snapshot'
  | 'edge.changed'
  | 'camera.changed'
  | 'occupancy.changed'
  | 'zone.changed'
  | 'light.changed'
  | 'world.changed'
  | 'config.changed';

export interface RuntimeEvent<T = unknown> {
  readonly homeId: string;
  readonly sequence: number;
  readonly worldRevision: number;
  readonly configRevision: number;
  readonly kind: RuntimeEventKind;
  readonly occurredAt: string;
  readonly payload: T;
}

export interface AuthTokens {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: string;
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: string;
}

export interface CurrentUser {
  readonly id: string;
  readonly email: string;
  readonly memberships: readonly {
    readonly householdId: string;
    readonly householdName: string;
    readonly role: HouseholdRole;
  }[];
}

export interface ApiError {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

export interface IdempotentMutationResult<T> {
  readonly data: T;
  readonly replayed: boolean;
}

export interface DiscoveredCamera {
  readonly discoveryId: string;
  readonly name: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly profiles: readonly ('T' | 'S')[];
  readonly hostHint: string;
}

export interface HomeEventStreamAuthentication {
  readonly type: 'authenticate';
  readonly accessToken: string;
  readonly homeId: string;
  readonly afterSequence: number;
}

export interface HomeEventStreamReady {
  readonly type: 'ready';
  readonly homeId: string;
  readonly latestSequence: number;
  readonly reconnectAfterSeconds: 720;
}
