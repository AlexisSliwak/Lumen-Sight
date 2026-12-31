import {overrideDetails, overrideWireFields} from './light-overrides.js';
import type {
  CameraStatus as DomainCameraStatus,
  EdgeStatus as DomainEdgeStatus,
  LightRuntimeState as DomainLightRuntimeState,
  RuntimeEvent as DomainRuntimeEvent,
  RuntimeSnapshot as DomainRuntimeSnapshot,
  SectionOccupancy as DomainSectionOccupancy,
  ZoneRuntimeState as DomainZoneRuntimeState,
} from './contracts.js';
import {
  CameraConnectionState,
  EdgeEnvelope,
  HomeLifecycle,
  LightOverrideMode,
  LiveEnvelope,
  ReportedLightState,
  SectionClassification,
  SectionOccupancyConfidence,
  ZoneTransitionState,
  type CameraStatus,
  type LightRuntimeState,
  type RuntimeSnapshot,
  type SectionOccupancy,
  type ZoneRuntimeState,
} from './generated/lumen_v2.js';
import {fromWire, toWire} from './wire.js';
import {cameraIssue} from './camera-health.js';

export const LIVE_PROTOBUF_SUBPROTOCOL = 'lumen.v2.protobuf';
export const EDGE_PROTOBUF_SUBPROTOCOL = 'lumen.v2.protobuf.edge';

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function unixMilliseconds(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function homeLifecycle(value: DomainRuntimeSnapshot['lifecycle']): HomeLifecycle {
  switch (value) {
    case 'draft':
      return HomeLifecycle.HOME_LIFECYCLE_DRAFT;
    case 'shadow':
      return HomeLifecycle.HOME_LIFECYCLE_SHADOW;
    case 'active':
      return HomeLifecycle.HOME_LIFECYCLE_ACTIVE;
    case 'degraded':
      return HomeLifecycle.HOME_LIFECYCLE_DEGRADED;
  }
}

function cameraConnection(
  value: DomainCameraStatus['state'],
): CameraConnectionState {
  switch (value) {
    case 'discovering':
      return CameraConnectionState.CAMERA_CONNECTION_STATE_DISCOVERING;
    case 'connecting':
      return CameraConnectionState.CAMERA_CONNECTION_STATE_CONNECTING;
    case 'online':
      return CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE;
    case 'degraded':
      return CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED;
    case 'offline':
      return CameraConnectionState.CAMERA_CONNECTION_STATE_OFFLINE;
    case 'auth_error':
      return CameraConnectionState.CAMERA_CONNECTION_STATE_AUTH_ERROR;
  }
}

function reportedLight(
  value: DomainLightRuntimeState['reportedState'],
): ReportedLightState {
  switch (value) {
    case 'off':
      return ReportedLightState.REPORTED_LIGHT_STATE_OFF;
    case 'on':
      return ReportedLightState.REPORTED_LIGHT_STATE_ON;
    case 'unknown':
      return ReportedLightState.REPORTED_LIGHT_STATE_UNKNOWN;
    case 'unavailable':
      return ReportedLightState.REPORTED_LIGHT_STATE_UNAVAILABLE;
  }
}

function overrideMode(
  value: DomainLightRuntimeState['overrideMode'],
): LightOverrideMode {
  switch (value) {
    case 'auto':
      return LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO;
    case 'forced_on':
      return LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_ON;
    case 'forced_off':
      return LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_OFF;
    case 'external_override':
      return LightOverrideMode.LIGHT_OVERRIDE_MODE_EXTERNAL;
  }
}

function occupancyConfidence(
  value: DomainSectionOccupancy['confidence'],
): SectionOccupancyConfidence {
  return value === 'uncertain'
    ? SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN
    : SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED;
}

function sectionClassification(
  value: DomainSectionOccupancy['classification'],
): SectionClassification {
  return value === 'outdoor_property'
    ? SectionClassification.SECTION_CLASSIFICATION_OUTDOOR_PROPERTY
    : SectionClassification.SECTION_CLASSIFICATION_INDOOR;
}

function zoneTransition(
  value: DomainZoneRuntimeState['transition'],
): ZoneTransitionState {
  switch (value) {
    case 'off':
      return ZoneTransitionState.ZONE_TRANSITION_STATE_OFF;
    case 'turning_on':
      return ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_ON;
    case 'on':
      return ZoneTransitionState.ZONE_TRANSITION_STATE_ON;
    case 'pending_off':
      return ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_OFF;
  }
}

function edgeStatus(value: DomainEdgeStatus): import('./generated/lumen_v2.js').EdgeStatus {
  return {
    homeId: value.homeId,
    edgeId: value.edgeId ?? value.id ?? '',
    connected: value.online ?? value.state === 'online',
    activeLease: value.state === 'online' || value.state === 'degraded',
    leaseExpiresAtUnixMs: unixMilliseconds(value.leaseExpiresAt) || undefined,
    pairingExpiresAtUnixMs: unixMilliseconds(value.pairingExpiresAt ?? null) || undefined,
    version: value.version ?? '',
    observedAtUnixMs: unixMilliseconds(value.lastSeen ?? value.lastSeenAt),
    diagnostic: value.state,
  };
}

function cameraStatus(value: DomainCameraStatus): CameraStatus {
  return {
    homeId: value.homeId,
    cameraId: value.id,
    name: value.name,
    connection: cameraConnection(value.state),
    calibrated: value.calibrated,
    eyeCalibrated: value.eyeCalibrated ?? undefined,
    cloudInferenceEnabled: value.cloudInferenceEnabled,
    cloudInferenceActive: value.cloudInferenceActive ?? undefined,
    observedAtUnixMs: unixMilliseconds(value.lastHealthAt),
    lastFrameAtUnixMs: unixMilliseconds(value.lastFrameAt),
    calibrationStatus: value.calibrationStatus,
    calibrationError: value.calibrationError ?? undefined,
    diagnostic: cameraIssue(value.healthIssue) ?? '',
  };
}

function sectionOccupancy(value: DomainSectionOccupancy): SectionOccupancy {
  return {
    homeId: value.homeId,
    sectionId: value.sectionId,
    name: value.name,
    count: value.count,
    confidence: occupancyConfidence(value.confidence),
    lastEvidenceMonotonicMs: 0,
    outdoorExpiryMonotonicMs: 0,
    classification: sectionClassification(value.classification),
    inferredOccupancyEnabled: value.inferredOccupancyEnabled,
    uncertainCount: value.uncertainCount,
    coverageUncertain: value.coverageUncertain,
    coverage: value.coverage,
  };
}

function zoneRuntime(value: DomainZoneRuntimeState): ZoneRuntimeState {
  return {
    homeId: value.homeId,
    zoneId: value.id,
    transition: zoneTransition(value.transition),
    activationReasons: [...value.reasons],
  };
}

function lightRuntime(value: DomainLightRuntimeState): LightRuntimeState {
  return {
    ...overrideWireFields(value),
    homeId: value.homeId,
    lightId: value.id,
    entityId: value.entityId,
    managed: value.managed,
    name: value.displayName,
    desiredOn: value.desiredOn,
    reported: reportedLight(value.reportedState),
    overrideMode: overrideMode(value.overrideMode),
    connected: value.connected,
    lastReason: value.lastReason ?? '',
    observedAtUnixMs: unixMilliseconds(value.observedAt),
    zoneIds: [...value.zoneIds],
    outside: value.classification === 'outdoor_property',
    inferredOccupancyEligible: value.inferredOccupancyEligible,
  };
}

export function runtimeSnapshotMessage(
  value: DomainRuntimeSnapshot,
): RuntimeSnapshot {
  return {
    homeId: value.homeId,
    worldRevision: value.worldRevision,
    configRevision: value.configRevision,
    eventSequence: value.eventSequence,
    lifecycle: homeLifecycle(value.lifecycle),
    lifecycleStatus: value.lifecycleStatus ?? 'unconfirmed',
    appliedLifecycle: value.appliedLifecycle ? homeLifecycle(value.appliedLifecycle) : undefined,
    appliedConfigRevision: value.appliedConfigRevision ?? undefined,
    lifecycleError: value.lifecycleError ?? undefined,
    edge: edgeStatus(value.edge),
    cameras: value.cameras.map(cameraStatus),
    occupancy: value.occupancy.map(sectionOccupancy),
    occupancyCorrections: [...value.occupancyCorrections ?? []],
    zones: value.zones.map(zoneRuntime),
    lights: value.lights.map(lightRuntime),
  };
}

export function encodeLiveReady(
  homeId: string,
  latestSequence: number,
): Uint8Array {
  return LiveEnvelope.encode({
    homeId,
    sequence: latestSequence,
    payload: {
      $case: 'ready',
      value: {
        homeId,
        latestSequence,
        reconnectAfterSeconds: 720,
      },
    },
  }).finish();
}

export function encodeLiveSnapshot(
  snapshot: DomainRuntimeSnapshot,
): Uint8Array {
  return LiveEnvelope.encode({
    homeId: snapshot.homeId,
    sequence: snapshot.eventSequence,
    payload: {
      $case: 'runtimeSnapshot',
      value: runtimeSnapshotMessage(snapshot),
    },
  }).finish();
}

export function encodeLiveRuntimeEvent(
  event: DomainRuntimeEvent,
  snapshot: DomainRuntimeSnapshot,
): Uint8Array {
  return LiveEnvelope.encode({
    homeId: event.homeId,
    sequence: event.sequence,
    payload: {
      $case: 'runtimeEvent',
      value: {
        homeId: event.homeId,
        sequence: event.sequence,
        worldRevision: event.worldRevision,
        configRevision: event.configRevision,
        emittedAtUnixMs: unixMilliseconds(event.occurredAt),
        kind: event.kind,
        payload: {
          $case: 'snapshot',
          value: runtimeSnapshotMessage(snapshot),
        },
      },
    },
  }).finish();
}

export function encodeLiveResyncRequired(
  homeId: string,
  expectedSequence: number,
  latestSequence: number,
  reason: string,
): Uint8Array {
  return LiveEnvelope.encode({
    homeId,
    sequence: latestSequence,
    payload: {
      $case: 'resyncRequired',
      value: {homeId, expectedSequence, latestSequence, reason},
    },
  }).finish();
}

export function decodeLiveEnvelope(value: Uint8Array): LiveEnvelope {
  return LiveEnvelope.decode(value);
}

function objectValue(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected an edge control object.');
  }
  return value as Record<string, unknown>;
}

function stringValue(
  value: Record<string, unknown>,
  key: string,
  fallback = '',
): string {
  const result = value[key];
  return typeof result === 'string' ? result : fallback;
}

function numberValue(
  value: Record<string, unknown>,
  key: string,
  fallback = 0,
): number {
  const result = value[key];
  return typeof result === 'number' && Number.isSafeInteger(result)
    ? result
    : fallback;
}

function jsonBytes(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(toWire(value ?? {})));
}

export function encodeEdgeServerControl(
  input: unknown,
  edgeId: string,
): Uint8Array {
  const value = objectValue(input);
  const type = stringValue(value, 'type');
  const homeId = stringValue(value, 'homeId');
  let payload: EdgeEnvelope['payload'];
  switch (type) {
    case 'edge_ready': {
      const homes = Array.isArray(value.homes)
        ? value.homes.map((entry) => {
            const home = objectValue(entry);
            return {
              homeId: stringValue(home, 'homeId'),
              expectedSequence: numberValue(home, 'expectedSequence'),
              worldRevision: numberValue(home, 'worldRevision'),
              configRevision: numberValue(home, 'configRevision'),
            };
          })
        : [];
      payload = {
        $case: 'ready',
        value: {
          edgeId,
          leaseSeconds: numberValue(value, 'leaseSeconds'),
          homes,
        },
      };
      break;
    }
    case 'command': {
      const command = objectValue(value.command);
      payload = {
        $case: 'command',
        value: {
          homeId,
          idempotencyKey: stringValue(value, 'idempotencyKey'),
          expectedConfigRevision: numberValue(
            value,
            'expectedConfigRevision',
          ),
          action: stringValue(command, 'action'),
          payloadJson: jsonBytes(command.payload),
        },
      };
      break;
    }
    case 'outbox_ack':
      payload = {
        $case: 'outboxAck',
        value: {
          outboxIds: Array.isArray(value.outboxIds)
            ? value.outboxIds.filter(
                (entry): entry is number =>
                  typeof entry === 'number' && Number.isSafeInteger(entry),
              )
            : [],
        },
      };
      break;
    case 'resync_required':
      payload = {
        $case: 'resyncRequired',
        value: {
          homeId,
          expectedSequence: numberValue(value, 'expectedSequence'),
          worldRevision: numberValue(value, 'worldRevision'),
          configRevision: numberValue(value, 'configRevision'),
          reason: stringValue(value, 'reason'),
        },
      };
      break;
    case 'lease_revoked':
      payload = {
        $case: 'leaseRevoked',
        value: {homeId, reason: stringValue(value, 'reason')},
      };
      break;
    case 'edge_error':
      payload = {
        $case: 'error',
        value: {
          code: stringValue(value, 'code'),
          message: stringValue(value, 'message'),
          retryable: value.retryable === true,
          homeId,
          expectedSequence: numberValue(value, 'expectedSequence'),
        },
      };
      break;
    case 'runtime_snapshot_ack':
      payload = {
        $case: 'runtimeSnapshotAck',
        value: {
          homeId,
          eventSequence: numberValue(value, 'eventSequence'),
        },
      };
      break;
    default:
      throw new Error(`Unsupported edge control message: ${type}`);
  }
  return EdgeEnvelope.encode({
    homeId,
    edgeId,
    sequence:
      numberValue(value, 'eventSequence') ||
      numberValue(value, 'expectedSequence'),
    idempotencyKey: stringValue(value, 'idempotencyKey'),
    outboxId: 0,
    payload,
  }).finish();
}

function decodedCamera(value: CameraStatus): Record<string, unknown> {
  const states: Record<number, string> = {
    [CameraConnectionState.CAMERA_CONNECTION_STATE_DISCOVERING]: 'discovering',
    [CameraConnectionState.CAMERA_CONNECTION_STATE_CONNECTING]: 'connecting',
    [CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE]: 'online',
    [CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED]: 'degraded',
    [CameraConnectionState.CAMERA_CONNECTION_STATE_OFFLINE]: 'offline',
    [CameraConnectionState.CAMERA_CONNECTION_STATE_AUTH_ERROR]: 'auth_error',
  };
  return {
    homeId: value.homeId,
    id: value.cameraId,
    cameraId: value.cameraId,
    name: value.name,
    state: states[value.connection] ?? 'offline',
    calibrated: value.calibrated,
    eyeCalibrated: value.eyeCalibrated ?? null,
    cloudFallbackAllowed: value.cloudInferenceEnabled,
    cloudFallbackActive: value.cloudInferenceActive ?? null,
    healthIssue: cameraIssue(value.diagnostic),
    observedAt: value.observedAtUnixMs,
    lastFrameAt: value.lastFrameAtUnixMs,
  };
}

function decodedLight(value: LightRuntimeState): Record<string, unknown> {
  const reported: Record<number, string> = {
    [ReportedLightState.REPORTED_LIGHT_STATE_OFF]: 'off',
    [ReportedLightState.REPORTED_LIGHT_STATE_ON]: 'on',
    [ReportedLightState.REPORTED_LIGHT_STATE_UNKNOWN]: 'unknown',
    [ReportedLightState.REPORTED_LIGHT_STATE_UNAVAILABLE]: 'unavailable',
  };
  const overrides: Record<number, string> = {
    [LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO]: 'auto',
    [LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_ON]: 'forced_on',
    [LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_OFF]: 'forced_off',
    [LightOverrideMode.LIGHT_OVERRIDE_MODE_EXTERNAL]: 'external_override',
  };
  return {
    homeId: value.homeId,
    id: value.lightId,
    lightId: value.lightId,
    name: value.name,
    desiredOn: value.desiredOn,
    reportedState: reported[value.reported] ?? 'unknown',
    overrideMode: overrides[value.overrideMode] ?? 'auto',
    ...overrideDetails(value),
    connected: value.connected,
    lastReason: value.lastReason,
    observedAt: value.observedAtUnixMs,
    zoneIds: value.zoneIds,
    outside: value.outside,
    allowInferredOccupancy: value.inferredOccupancyEligible,
  };
}

function decodedOccupancy(value: SectionOccupancy): Record<string, unknown> {
  return {
    homeId: value.homeId,
    sectionId: value.sectionId,
    name: value.name,
    count: value.count,
    confidence:
      value.confidence ===
      SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN
        ? 'uncertain'
        : 'confirmed',
    outdoor:
      value.classification ===
      SectionClassification.SECTION_CLASSIFICATION_OUTDOOR_PROPERTY,
    inferredOccupancyEnabled: value.inferredOccupancyEnabled,
    uncertainCount: value.uncertainCount,
    coverageUncertain: value.coverageUncertain,
    coverage: value.coverage,
    lastEvidenceMonotonicMs: value.lastEvidenceMonotonicMs,
    expiresMonotonicMs: value.outdoorExpiryMonotonicMs || undefined,
  };
}

function decodedZone(value: ZoneRuntimeState): Record<string, unknown> {
  const transitions: Record<number, string> = {
    [ZoneTransitionState.ZONE_TRANSITION_STATE_OFF]: 'off',
    [ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_ON]: 'turning_on',
    [ZoneTransitionState.ZONE_TRANSITION_STATE_ON]: 'on',
    [ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_OFF]: 'pending_off',
  };
  return {
    homeId: value.homeId,
    id: value.zoneId,
    zoneId: value.zoneId,
    transition: transitions[value.transition] ?? 'off',
    reasons: value.activationReasons,
  };
}

function decodedEventPayload(
  value: import('./generated/lumen_v2.js').RuntimeEvent,
): unknown {
  switch (value.payload?.$case) {
    case 'camera':
      return decodedCamera(value.payload.value);
    case 'light':
      return decodedLight(value.payload.value);
    case 'occupancy':
      return decodedOccupancy(value.payload.value);
    case 'zone':
      return decodedZone(value.payload.value);
    case 'adapterPayloadJson':
      try {
        return JSON.parse(textDecoder.decode(value.payload.value)) as unknown;
      } catch {
        return undefined;
      }
    default:
      return undefined;
  }
}

function decodedRuntimeSnapshot(value: RuntimeSnapshot): Record<string, unknown> {
  return {
    ...(value.lifecycleStatus === 'local_pause' &&
        value.appliedLifecycle === HomeLifecycle.HOME_LIFECYCLE_SHADOW
      ? {lifecycleStatus: 'local_pause', appliedLifecycle: 'shadow',
        appliedConfigRevision: value.appliedConfigRevision}
      : {}),
    cameras: value.cameras.map(decodedCamera),
    lights: value.lights.map(decodedLight),
    occupancy: value.occupancy.map(decodedOccupancy),
    zones: value.zones.map(decodedZone),
  };
}

export function edgeEnvelopeToControlMessage(
  input: Uint8Array | EdgeEnvelope,
  expectedEdgeId: string,
): Record<string, unknown> {
  const envelope = input instanceof Uint8Array ? EdgeEnvelope.decode(input) : input;
  if (envelope.edgeId !== expectedEdgeId) {
    throw new Error('Binary edge envelope is scoped incorrectly.');
  }
  if (envelope.payload?.$case === 'hello') {
    const hello = envelope.payload.value;
    if (hello.edgeId !== expectedEdgeId || hello.protocolVersion !== 2) {
      throw new Error('Binary edge hello is invalid.');
    }
    return {
      type: 'edge_hello',
      edgeId: hello.edgeId,
      protocolVersion: hello.protocolVersion,
      homes: hello.homes.map((home) => ({
        homeId: home.homeId,
        eventSequence: home.eventSequence,
        worldRevision: home.worldRevision,
        configRevision: home.configRevision,
      })),
    };
  }
  if (envelope.payload?.$case === 'runtimeEvent') {
    const event = envelope.payload.value;
    if (
      event.homeId !== envelope.homeId ||
      event.sequence !== envelope.sequence ||
      envelope.outboxId <= 0
    ) {
      throw new Error('Binary edge runtime event metadata is inconsistent.');
    }
    const raw = decodedEventPayload(event);
    // Check both spellings before normalizing the JSON adapter's fields.
    if (raw && typeof raw === 'object' &&
        (('homeId' in raw && raw.homeId !== envelope.homeId) ||
         ('home_id' in raw && raw.home_id !== envelope.homeId))) {
      throw new Error('Binary edge event payload is scoped incorrectly.');
    }
    const payload = event.payload?.$case === 'adapterPayloadJson' ? fromWire(raw) : raw;
    return {
      type: 'runtime_events',
      events: [
        {
          outboxId: envelope.outboxId,
          homeId: envelope.homeId,
          eventSequence: event.sequence,
          eventType: event.kind,
          payload,
          observedAt: event.emittedAtUnixMs,
        },
      ],
    };
  }
  if (envelope.payload?.$case === 'runtimeSnapshot') {
    const snapshot = envelope.payload.value;
    if (
      snapshot.homeId !== envelope.homeId ||
      snapshot.eventSequence !== envelope.sequence ||
      (snapshot.edge && (snapshot.edge.homeId !== envelope.homeId ||
        snapshot.edge.edgeId !== expectedEdgeId)) ||
      [snapshot.cameras, snapshot.lights, snapshot.occupancy, snapshot.zones]
        .some((rows) => rows.some((row) => row.homeId !== envelope.homeId))
    ) {
      throw new Error('Binary edge runtime snapshot metadata is inconsistent.');
    }
    return {
      type: 'runtime_snapshot',
      homeId: envelope.homeId,
      eventSequence: snapshot.eventSequence,
      worldRevision: snapshot.worldRevision,
      configRevision: snapshot.configRevision,
      snapshot: decodedRuntimeSnapshot(snapshot),
    };
  }
  if (envelope.payload?.$case === 'commandResult') {
    const result = envelope.payload.value;
    if (
      !result.homeId ||
      result.homeId !== envelope.homeId ||
      result.idempotencyKey !== envelope.idempotencyKey
    ) {
      throw new Error('Binary edge command result metadata is inconsistent.');
    }
    let decodedResult: unknown;
    try {
      decodedResult = result.resultJson.length > 0
        ? JSON.parse(textDecoder.decode(result.resultJson)) as unknown
        : {};
    } catch {
      throw new Error('Binary edge command result JSON is invalid.');
    }
    return {
      type: 'command_result',
      homeId: result.homeId,
      idempotencyKey: result.idempotencyKey,
      ok: result.ok,
      result: decodedResult,
      error: {
        code: result.errorCode,
        message: result.errorMessage,
      },
      configRevision: result.configRevision,
      eventSequence: result.eventSequence,
    };
  }
  throw new Error('Unsupported binary edge envelope payload.');
}
