import {createHash} from 'node:crypto';
import metadata from './package.json' with {type: 'json'};
import {cameraIssue} from './generated/camera-health.js';
import {overrideWireFields} from './generated/light-overrides.js';
import {
  CameraConnectionState,
  EdgeEnvelope,
  HomeLifecycle,
  LightOverrideMode,
  ReportedLightState,
  SectionClassification,
  SectionOccupancyConfidence,
  ZoneTransitionState,
  type CameraStatus,
  type EdgeStatus,
  type LightRuntimeState,
  type RuntimeEvent,
  type RuntimeSnapshot as ProtocolRuntimeSnapshot,
  type SectionOccupancy,
  type ZoneRuntimeState,
} from './generated/lumen_v2.js';
import type {
  EdgeCamera,
  EdgeHome,
  EdgeLight,
  EdgeOccupancy,
  EdgeZone,
  OutboxEvent,
  RuntimeSnapshot,
} from './types.js';

export const EDGE_PROTOBUF_SUBPROTOCOL = 'lumen.v2.protobuf.edge';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function lifecycle(value: EdgeHome['lifecycle']): HomeLifecycle {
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

function connection(value: EdgeCamera['state']): CameraConnectionState {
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

/** Legacy JSON uses the same allowlist as binary camera telemetry. */
export function cameraTelemetry(value: EdgeCamera) {
  const healthIssue = cameraIssue(value.healthIssue);
  return {
    homeId: value.homeId,
    id: value.id,
    name: value.name,
    state: value.state,
    calibrated: value.calibrated,
    eyeCalibrated: value.calibrated && value.eyeCalibrated === true,
    cloudFallbackAllowed: value.cloudFallbackAllowed,
    cloudFallbackActive: value.cloudFallbackActive,
    observedAt: value.observedAt,
    lastFrameAt: value.lastFrameAt ?? 0,
    ...(healthIssue ? {healthIssue} : {}),
    ...(value.reprojectionErrorPixels === undefined ? {} : {reprojectionErrorPixels: value.reprojectionErrorPixels}),
  };
}

/** Re-project historical outbox rows too. Local source records never cross the edge boundary. */
export function publicEventPayload(kind: string, payload: string): unknown {
  const value: unknown = JSON.parse(payload);
  if (!kind.startsWith('camera_')) return value;
  const source = record(value);
  if (!source) return {};
  const fields = ['homeId', 'cameraId', 'id', 'name', 'state', 'calibrated', 'eyeCalibrated', 'cloudFallbackAllowed',
    'cloudFallbackActive', 'lastFrameAt', 'observedAt', 'reprojectionErrorPixels', 'allowed'];
  const telemetry = Object.fromEntries(fields.flatMap(key => {
    const field = source[key];
    return typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean'
      ? [[key, field]] : [];
  }));
  const issue = cameraIssue(source.healthIssue);
  if (issue) telemetry.healthIssue = issue;
  return telemetry;
}

function camera(value: EdgeCamera): CameraStatus {
  return {
    homeId: value.homeId,
    cameraId: value.id,
    name: value.name,
    connection: connection(value.state),
    calibrated: value.calibrated,
    eyeCalibrated: value.calibrated && value.eyeCalibrated === true,
    cloudInferenceEnabled: value.cloudFallbackAllowed,
    cloudInferenceActive: value.cloudFallbackActive,
    observedAtUnixMs: value.observedAt,
    lastFrameAtUnixMs: value.lastFrameAt ?? 0,
    diagnostic: cameraIssue(value.healthIssue) ?? '',
  };
}

function reported(value: EdgeLight['reportedState']): ReportedLightState {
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

function overrideMode(value: EdgeLight['overrideMode']): LightOverrideMode {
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

function light(value: EdgeLight): LightRuntimeState {
  return {
    ...overrideWireFields(value),
    homeId: value.homeId,
    lightId: value.id,
    name: value.name,
    desiredOn: value.desiredOn,
    reported: reported(value.reportedState),
    overrideMode: overrideMode(value.overrideMode),
    connected: value.connected,
    lastReason: value.overrideMode !== 'auto' ? 'manual_override'
      : value.lastReason === 'direct_visibility' || value.lastReason === 'blind_occupancy' ? value.lastReason : '',
    managed: value.managed,
    entityId: value.entityId,
    observedAtUnixMs: value.observedAt,
    zoneIds: [...value.zoneIds],
    outside: value.outside,
    inferredOccupancyEligible: value.allowInferredOccupancy,
  };
}

function occupancy(value: EdgeOccupancy): SectionOccupancy {
  return {
    homeId: value.homeId,
    sectionId: value.sectionId,
    name: value.name,
    count: value.count,
    confidence:
      value.confidence === 'uncertain'
        ? SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN
        : SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED,
    lastEvidenceMonotonicMs: value.lastEvidenceMonotonicMs,
    outdoorExpiryMonotonicMs: value.expiresMonotonicMs ?? 0,
    classification: value.outdoor
      ? SectionClassification.SECTION_CLASSIFICATION_OUTDOOR_PROPERTY
      : SectionClassification.SECTION_CLASSIFICATION_INDOOR,
    inferredOccupancyEnabled: value.inferredOccupancyEnabled ?? false,
    uncertainCount: value.uncertainCount,
    coverageUncertain: value.coverageUncertain,
    coverage: value.coverage,
  };
}

function zoneTransition(
  value: EdgeZone['transition'],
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

function zone(value: EdgeZone): ZoneRuntimeState {
  return {
    homeId: value.homeId,
    zoneId: value.id,
    transition: zoneTransition(value.transition),
    activationReasons: [...value.reasons],
  };
}

function edgeStatus(value: RuntimeSnapshot): EdgeStatus {
  return {
    homeId: value.home.id,
    edgeId: value.edgeId,
    connected: value.connectedToCloud,
    activeLease: value.activeLease,
    version: metadata.version,
    observedAtUnixMs: 0,
    diagnostic: value.connectedToCloud ? 'online' : 'offline_local_control',
  };
}

function runtimeSnapshot(value: RuntimeSnapshot): ProtocolRuntimeSnapshot {
  return {
    homeId: value.home.id,
    worldRevision: value.home.worldRevision,
    configRevision: value.home.configRevision,
    eventSequence: value.home.eventSequence,
    lifecycle: lifecycle(value.home.lifecycle),
    ...(value.appliedLifecycle ? {appliedLifecycle: lifecycle(value.appliedLifecycle)} : {}),
    lifecycleStatus: value.lifecycleStatus,
    appliedConfigRevision: value.appliedConfigRevision,
    edge: edgeStatus(value),
    cameras: value.cameras.map(camera),
    occupancy: value.occupancy.map(occupancy),
    occupancyCorrections: [], // Only the coordinator can attest to receipt of a command result.
    zones: value.zones.map(zone),
    lights: value.lights.map(light),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function eventPayload(value: unknown): RuntimeEvent['payload'] {
  const candidate = record(value);
  if (
    candidate &&
    typeof candidate.id === 'string' &&
    typeof candidate.state === 'string' &&
    typeof candidate.calibrated === 'boolean' &&
    typeof candidate.cloudFallbackAllowed === 'boolean'
  ) {
    return {$case: 'camera', value: camera(candidate as unknown as EdgeCamera)};
  }
  if (
    candidate &&
    typeof candidate.id === 'string' &&
    typeof candidate.transition === 'string' &&
    Array.isArray(candidate.reasons)
  ) {
    return {$case: 'zone', value: zone(candidate as unknown as EdgeZone)};
  }
  if (
    candidate &&
    typeof candidate.id === 'string' &&
    typeof candidate.reportedState === 'string' &&
    typeof candidate.desiredOn === 'boolean' &&
    Array.isArray(candidate.zoneIds)
  ) {
    return {$case: 'light', value: light(candidate as unknown as EdgeLight)};
  }
  if (
    candidate &&
    typeof candidate.sectionId === 'string' &&
    typeof candidate.count === 'number' &&
    typeof candidate.confidence === 'string'
  ) {
    return {
      $case: 'occupancy',
      value: occupancy(candidate as unknown as EdgeOccupancy),
    };
  }
  return {
    $case: 'adapterPayloadJson',
    value: textEncoder.encode(JSON.stringify(value)),
  };
}

export function encodeEdgeRuntimeEvent(
  event: OutboxEvent,
  edgeId: string,
  home: EdgeHome,
): Uint8Array {
  const value = publicEventPayload(event.kind, event.payload);
  const runtimeEvent: RuntimeEvent = {
    homeId: event.homeId,
    sequence: event.sequence,
    worldRevision: home.worldRevision,
    configRevision: home.configRevision,
    emittedAtUnixMs: event.createdAt,
    kind: event.kind,
    payload: eventPayload(value),
  };
  return EdgeEnvelope.encode({
    homeId: event.homeId,
    edgeId,
    sequence: event.sequence,
    idempotencyKey: '',
    outboxId: event.id,
    payload: {$case: 'runtimeEvent', value: runtimeEvent},
  }).finish();
}

export function encodeEdgeRuntimeSnapshot(
  value: RuntimeSnapshot,
): Uint8Array {
  return EdgeEnvelope.encode({
    homeId: value.home.id,
    edgeId: value.edgeId,
    sequence: value.home.eventSequence,
    idempotencyKey: '',
    outboxId: 0,
    payload: {$case: 'runtimeSnapshot', value: runtimeSnapshot(value)},
  }).finish();
}

export function* encodeEdgeSnapshotMessages(snapshot: RuntimeSnapshot): Generator<Uint8Array> {
  const bytes = encodeEdgeRuntimeSnapshot(snapshot);
  if (bytes.byteLength <= 64 * 1024) {
    yield bytes;
    return;
  }
  if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('Edge snapshot exceeds the 8 MiB limit.');
  const chunkBytes = 48 * 1024;
  const contentSha256 = createHash('sha256').update(bytes).digest('hex');
  const count = Math.ceil(bytes.byteLength / chunkBytes);
  for (let index = 0; index < count; ++index) {
    yield EdgeEnvelope.encode({
      homeId: snapshot.home.id, edgeId: snapshot.edgeId, sequence: snapshot.home.eventSequence,
      idempotencyKey: '', outboxId: 0,
      payload: {$case: 'snapshotChunk', value: {
        contentSha256, index, count, data: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes),
      }},
    }).finish();
  }
}

export function encodeEdgeHello(
  edgeId: string,
  homes: readonly EdgeHome[],
): Uint8Array {
  return EdgeEnvelope.encode({
    homeId: '',
    edgeId,
    sequence: 0,
    idempotencyKey: '',
    outboxId: 0,
    payload: {
      $case: 'hello',
      value: {
        edgeId,
        version: metadata.version,
        challengeSignature: new Uint8Array(),
        cachedHomeIds: homes.map((home) => home.id),
        resumeAfterSequence: Math.max(
          0,
          ...homes.map((home) => home.eventSequence),
        ),
        homes: homes.map((home) => ({
          homeId: home.id,
          eventSequence: home.eventSequence,
          worldRevision: home.worldRevision,
          configRevision: home.configRevision,
        })),
        protocolVersion: 2,
      },
    },
  }).finish();
}

function controlObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Edge control message must be an object.');
  }
  return value as Record<string, unknown>;
}

function controlString(
  value: Record<string, unknown>,
  key: string,
  fallback = '',
): string {
  const result = value[key];
  return typeof result === 'string' ? result : fallback;
}

function controlNumber(
  value: Record<string, unknown>,
  key: string,
  fallback = 0,
): number {
  const result = value[key];
  return typeof result === 'number' && Number.isSafeInteger(result)
    ? result
    : fallback;
}

export function encodeEdgeControlMessage(
  input: unknown,
  edgeId: string,
): Uint8Array {
  const value = controlObject(input);
  if (value.type !== 'command_result') {
    throw new Error('Unsupported outbound edge control message.');
  }
  const homeId = controlString(value, 'home_id');
  const idempotencyKey = controlString(value, 'idempotency_key');
  const error = value.error ? controlObject(value.error) : {};
  return EdgeEnvelope.encode({
    homeId,
    edgeId,
    sequence: controlNumber(value, 'event_sequence'),
    idempotencyKey,
    outboxId: 0,
    payload: {
      $case: 'commandResult',
      value: {
        homeId,
        idempotencyKey,
        ok: value.ok === true,
        resultJson: textEncoder.encode(JSON.stringify(value.result ?? {})),
        errorCode: controlString(error, 'code'),
        errorMessage: controlString(error, 'message'),
        configRevision: controlNumber(value, 'config_revision'),
        eventSequence: controlNumber(value, 'event_sequence'),
      },
    },
  }).finish();
}

export function decodeEdgeServerControl(
  bytes: Uint8Array,
  expectedEdgeId: string,
): Record<string, unknown> {
  const envelope = EdgeEnvelope.decode(bytes);
  if (envelope.edgeId !== expectedEdgeId) {
    throw new Error('Cloud edge envelope is scoped incorrectly.');
  }
  switch (envelope.payload?.$case) {
    case 'ready':
      if (envelope.payload.value.edgeId !== expectedEdgeId) {
        throw new Error('Cloud ready confirmation is scoped incorrectly.');
      }
      return {
        type: 'edge_ready',
        edge_id: envelope.payload.value.edgeId,
        lease_seconds: envelope.payload.value.leaseSeconds,
        homes: envelope.payload.value.homes.map((home) => ({
          home_id: home.homeId,
          expected_sequence: home.expectedSequence,
          world_revision: home.worldRevision,
          config_revision: home.configRevision,
        })),
      };
    case 'command': {
      const command = envelope.payload.value;
      if (!command.homeId || envelope.homeId !== command.homeId ||
          envelope.idempotencyKey !== command.idempotencyKey) {
        throw new Error('Cloud edge command is scoped incorrectly.');
      }
      let payload: unknown;
      try {
        payload = command.payloadJson.length > 0
          ? JSON.parse(textDecoder.decode(command.payloadJson)) as unknown
          : {};
      } catch {
        throw new Error('Cloud edge command payload is invalid.');
      }
      return {
        type: 'command',
        home_id: command.homeId,
        idempotency_key: command.idempotencyKey,
        expected_config_revision: command.expectedConfigRevision,
        command: {action: command.action, payload},
      };
    }
    case 'outboxAck':
      return {
        type: 'outbox_ack',
        outbox_ids: envelope.payload.value.outboxIds,
      };
    case 'resyncRequired':
      return {
        type: 'resync_required',
        home_id: envelope.payload.value.homeId,
        expected_sequence: envelope.payload.value.expectedSequence,
        world_revision: envelope.payload.value.worldRevision,
        config_revision: envelope.payload.value.configRevision,
        reason: envelope.payload.value.reason,
      };
    case 'leaseRevoked':
      return {
        type: 'lease_revoked',
        home_id: envelope.payload.value.homeId,
        reason: envelope.payload.value.reason,
      };
    case 'error':
      return {
        type: 'edge_error',
        code: envelope.payload.value.code,
        message: envelope.payload.value.message,
        retryable: envelope.payload.value.retryable,
        home_id: envelope.payload.value.homeId,
        expected_sequence: envelope.payload.value.expectedSequence,
      };
    case 'runtimeSnapshotAck':
      return {
        type: 'runtime_snapshot_ack',
        home_id: envelope.payload.value.homeId,
        event_sequence: envelope.payload.value.eventSequence,
      };
    default:
      throw new Error('Unsupported cloud edge control envelope.');
  }
}

export function decodeEdgeEnvelope(value: Uint8Array): EdgeEnvelope {
  return EdgeEnvelope.decode(value);
}
