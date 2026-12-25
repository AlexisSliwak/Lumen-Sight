import {
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as verifySignature,
} from 'node:crypto';
import websocket from '@fastify/websocket';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import type WebSocket from 'ws';
import type {
  AuthTokens,
  CameraStatus,
  CurrentUser,
  DiscoveredCamera,
  HomeSummary,
  HouseholdRole,
  LightRuntimeState,
  RuntimeEvent,
  RuntimeEventKind,
  RuntimeSnapshot,
  SectionOccupancy,
  ZoneRuntimeState,
} from '../shared/contracts.js';
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  LIVE_PROTOBUF_SUBPROTOCOL,
  edgeEnvelopeToControlMessage,
  encodeEdgeServerControl,
  encodeLiveReady,
  encodeLiveResyncRequired,
  encodeLiveRuntimeEvent,
  encodeLiveSnapshot,
} from '../shared/protocol-v2.js';
import {deletionBlocked, sessionClient, type SessionClient} from '../shared/account.js';
import {accountOverview, activityPage, removeAccount} from './account.js';
import {fromWire, toWire} from '../shared/wire.js';
import {
  assertDependencyConfiguration,
  loadServerConfig,
  type ServerConfig,
} from './config.js';
import {OPENAPI_DOCUMENT} from './openapi.js';
import {
  createRecoveryCodes,
  createTotpSecret,
  constantTimeTextEqual,
  hashPassword,
  issueTokens,
  openSecret,
  randomUserCode,
  redactSecrets,
  sealSecret,
  sha256,
  verifyAccessToken,
  verifyPassword,
  verifyTotp,
} from './security.js';
import {
  ControlRepository,
  MemoryEventBus,
  MemoryRateLimiter,
  MemorySnapshotStore,
  MemoryStatePersistence,
  PostgresStatePersistence,
  RedisEventBus,
  RedisRateLimiter,
  S3SnapshotStore,
  type AuditRecord,
  type ControlState,
  type DeviceAuthorizationRecord,
  type EventBus,
  type HomeRecord,
  type RateLimiter,
  type RefreshSessionRecord,
  type SnapshotStore,
} from './store.js';
import {managedHomeTemplateBundle} from './managed-world-template.js';
import {
  inspectWorldConfiguration,
  type AuthoredLightFixture,
  type AuthoredWorldConfiguration,
} from './world-configuration.js';

const API_PREFIX = '/api/v2';
const EVENT_HISTORY_LIMIT = 2_048;
const IDEMPOTENCY_HISTORY_LIMIT = 10_000;

class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    if (details) this.details = details;
  }
}

interface AuthenticatedActor {
  readonly userId: string;
  readonly sessionId: string;
}

interface MutationOutcome<T> {
  readonly statusCode: number;
  readonly data: T;
  readonly event?: RuntimeEvent;
}

export interface CreateControlPlaneOptions {
  readonly config?: ServerConfig;
  readonly repository?: ControlRepository;
  readonly eventBus?: EventBus;
  readonly snapshots?: SnapshotStore;
  readonly rateLimiter?: RateLimiter;
  readonly logger?: boolean;
}

function objectBody(request: FastifyRequest): Record<string, unknown> {
  if (typeof request.body !== 'object' || request.body === null) {
    throw new HttpError(400, 'invalid_body', 'A JSON object body is required.');
  }
  return request.body as Record<string, unknown>;
}

function stringField(
  body: Readonly<Record<string, unknown>>,
  name: string,
  options: {readonly optional?: boolean; readonly min?: number} = {},
): string | undefined {
  const value = body[name];
  if (value === undefined && options.optional) return undefined;
  if (
    typeof value !== 'string' ||
    value.trim().length < (options.min ?? 1)
  ) {
    throw new HttpError(
      400,
      'invalid_field',
      `"${name}" must be a non-empty string.`,
    );
  }
  return value.trim();
}

function booleanField(
  body: Readonly<Record<string, unknown>>,
  name: string,
  fallback: boolean,
): boolean {
  const value = body[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'invalid_field', `"${name}" must be boolean.`);
  }
  return value;
}

function pathId(request: FastifyRequest, name: string): string {
  const params = request.params as Record<string, unknown>;
  const value = params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, 'invalid_path', `Missing path parameter ${name}.`);
  }
  return value;
}

function bearerToken(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return undefined;
  return authorization.slice('Bearer '.length);
}

function edgeToken(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Edge ')) return undefined;
  return authorization.slice('Edge '.length);
}

function edgeHomeFor(
  request: FastifyRequest,
  state: ControlState,
  edgeId: string,
): HomeRecord {
  const requestedEdgeId = request.headers['x-lumen-edge-id'];
  const token =
    edgeToken(request) ??
    (requestedEdgeId === edgeId ? bearerToken(request) : undefined);
  const credential = token
    ? state.edgeCredentials.find(
        (candidate) =>
          candidate.edgeId === edgeId &&
          candidate.credentialHash === sha256(token) &&
          candidate.revokedAt === null,
      )
    : undefined;
  if (!credential) {
    throw new HttpError(401, 'invalid_edge_credential', 'Edge authentication failed.');
  }
  const home = state.homes.find(
    (candidate) => candidate.summary.id === credential.homeId,
  );
  if (!home || home.edge.id !== edgeId) {
    throw new HttpError(401, 'invalid_edge_credential', 'Edge authentication failed.');
  }
  return home;
}

function hasActiveEdgeLease(
  home: HomeRecord,
  edgeId: string,
  now = Date.now(),
): boolean {
  const expiresAt = home.edge.leaseExpiresAt
    ? Date.parse(home.edge.leaseExpiresAt)
    : Number.NaN;
  return (
    home.edge.id === edgeId &&
    (home.edge.state === 'online' || home.edge.state === 'degraded') &&
    Number.isFinite(expiresAt) &&
    expiresAt > now
  );
}

function requireActiveEdgeLease(
  home: HomeRecord,
  edgeId: string,
): HomeRecord {
  if (!hasActiveEdgeLease(home, edgeId)) {
    throw new HttpError(
      409,
      'edge_lease_expired',
      'The property edge lease is not active. Renew it before using edge-scoped APIs.',
    );
  }
  return home;
}

function activeEdgeHomeFor(
  request: FastifyRequest,
  state: ControlState,
  edgeId: string,
): HomeRecord {
  return requireActiveEdgeLease(edgeHomeFor(request, state, edgeId), edgeId);
}

function readableWorldHome(
  request: FastifyRequest,
  state: ControlState,
  homeId: string,
  signingSecret: string,
): HomeRecord {
  const requestedEdgeId = request.headers['x-lumen-edge-id'];
  const legacyEdgeCredential = edgeToken(request);
  const derivedEdgeId =
    typeof requestedEdgeId === 'string'
      ? requestedEdgeId
      : legacyEdgeCredential
        ? state.edgeCredentials.find(
            (candidate) =>
              candidate.credentialHash === sha256(legacyEdgeCredential) &&
              candidate.revokedAt === null,
          )?.edgeId
        : undefined;
  if (derivedEdgeId) {
    const home = activeEdgeHomeFor(request, state, derivedEdgeId);
    if (home.summary.id !== homeId) {
      throw new HttpError(
        403,
        'wrong_home',
        'The edge credential is not authorized for this home.',
      );
    }
    return home;
  }
  const actor = actorFor(request, state, signingSecret);
  return requireHomeRole(state, actor.userId, homeId, 'viewer');
}

function actorFor(
  request: FastifyRequest,
  state: ControlState,
  signingSecret: string,
): AuthenticatedActor {
  const token = bearerToken(request);
  const claims = token ? verifyAccessToken(token, signingSecret) : undefined;
  if (!claims) {
    throw new HttpError(401, 'unauthorized', 'Authentication is required.');
  }
  return activeActor(state, claims);
}

function activeActor(
  state: ControlState,
  claims: {sessionId: string; subject: string},
): AuthenticatedActor {
  const session = state.refreshSessions.find(
    (candidate) =>
      candidate.id === claims.sessionId &&
      candidate.userId === claims.subject &&
      candidate.revokedAt === null,
  );
  if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
    throw new HttpError(401, 'session_revoked', 'The session is no longer valid.');
  }
  const user = state.users.find((candidate) => candidate.id === claims.subject);
  if (!user || user.disabled) {
    throw new HttpError(401, 'account_disabled', 'The account is unavailable.');
  }
  return {userId: claims.subject, sessionId: claims.sessionId};
}

function roleRank(role: HouseholdRole): number {
  return role === 'owner' ? 3 : role === 'manager' ? 2 : 1;
}

function requireHouseholdRole(
  state: ControlState,
  userId: string,
  householdId: string,
  minimum: HouseholdRole,
): HouseholdRole {
  const membership = state.memberships.find(
    (candidate) =>
      candidate.userId === userId &&
      candidate.householdId === householdId,
  );
  if (!membership || roleRank(membership.role) < roleRank(minimum)) {
    throw new HttpError(403, 'forbidden', 'This household role is not allowed.');
  }
  return membership.role;
}

function requireHomeRole(
  state: ControlState,
  userId: string,
  homeId: string,
  minimum: HouseholdRole,
): HomeRecord {
  const home = state.homes.find((candidate) => candidate.summary.id === homeId);
  if (!home) throw new HttpError(404, 'home_not_found', 'Home not found.');
  const membership = state.memberships.find(
    (candidate) =>
      candidate.userId === userId &&
      candidate.householdId === home.summary.householdId,
  );
  if (!membership || roleRank(membership.role) < roleRank(minimum)) {
    throw new HttpError(403, 'forbidden', 'This household role is not allowed.');
  }
  return home;
}

function homeSummaryFor(
  state: ControlState,
  userId: string,
  home: HomeRecord,
): HomeSummary {
  const membership = state.memberships.find(
    (candidate) =>
      candidate.userId === userId &&
      candidate.householdId === home.summary.householdId,
  );
  if (!membership) {
    throw new HttpError(403, 'forbidden', 'This household is not available.');
  }
  return {
    ...home.summary,
    role: membership.role,
    edgeOnline: effectiveEdge(home.edge).state === 'online',
  };
}

function replaceHome(state: ControlState, home: HomeRecord): void {
  const index = state.homes.findIndex(
    (candidate) => candidate.summary.id === home.summary.id,
  );
  if (index < 0) throw new HttpError(404, 'home_not_found', 'Home not found.');
  state.homes[index] = home;
}

function requireConfigRevision(
  body: Readonly<Record<string, unknown>>,
  home: HomeRecord,
): void {
  const expected = body.expectedConfigRevision;
  if (!Number.isInteger(expected)) {
    throw new HttpError(
      428,
      'revision_required',
      'expected_config_revision is required for configuration changes.',
    );
  }
  if (expected !== home.summary.configRevision) {
    throw new HttpError(409, 'revision_conflict', 'Configuration has changed.', {
      expectedConfigRevision: expected,
      currentConfigRevision: home.summary.configRevision,
    });
  }
}

function eventfulHome(
  home: HomeRecord,
  kind: RuntimeEventKind,
  payload: unknown,
  changes: Partial<Omit<HomeRecord, 'summary' | 'events'>>,
  options: {readonly config?: boolean; readonly world?: boolean} = {},
): {readonly home: HomeRecord; readonly event: RuntimeEvent} {
  const occurredAt = new Date().toISOString();
  const summary: HomeSummary = {
    ...home.summary,
    worldRevision:
      home.summary.worldRevision + (options.world === true ? 1 : 0),
    configRevision:
      home.summary.configRevision + (options.config === true ? 1 : 0),
    eventSequence: home.summary.eventSequence + 1,
    updatedAt: occurredAt,
  };
  const event: RuntimeEvent = {
    homeId: summary.id,
    sequence: summary.eventSequence,
    worldRevision: summary.worldRevision,
    configRevision: summary.configRevision,
    kind,
    occurredAt,
    payload,
  };
  return {
    home: {
      ...home,
      ...changes,
      summary,
      events: [...home.events, event].slice(-EVENT_HISTORY_LIMIT),
    },
    event,
  };
}

function runtimeSnapshot(
  home: HomeRecord,
  role: HouseholdRole = home.summary.role,
): RuntimeSnapshot {
  const edge = effectiveEdge(home.edge);
  return {
    homeId: home.summary.id,
    worldRevision: home.summary.worldRevision,
    configRevision: home.summary.configRevision,
    eventSequence: home.summary.eventSequence,
    lifecycle: home.summary.lifecycle,
    home: {
      ...home.summary,
      role,
      edgeOnline: edge.state === 'online',
    },
    edge: {
      ...edge,
      edgeId: edge.id ?? '',
      online: edge.state === 'online',
      lastSeen: edge.lastSeenAt,
    },
    cameras: home.cameras,
    occupancy: home.occupancy,
    zones: home.zones,
    lights: home.lights.map((light) => ({
      ...light,
      lightId: light.id,
      reported: light.reportedState,
    })),
  };
}

function effectiveEdge(edge: HomeRecord['edge']): HomeRecord['edge'] {
  if (
    edge.state === 'online' &&
    edge.leaseExpiresAt &&
    new Date(edge.leaseExpiresAt).getTime() <= Date.now()
  ) {
    return {...edge, state: 'offline'};
  }
  return edge;
}

function fixtureForLight(
  world: AuthoredWorldConfiguration,
  light: LightRuntimeState,
): AuthoredLightFixture | undefined {
  return world.fixtures.find(
    (fixture) =>
      fixture.id === light.id ||
      fixture.entityBindingId === light.entityId,
  );
}

function lightTopologyBlockers(
  home: HomeRecord,
  light: LightRuntimeState,
  zoneIds = light.zoneIds,
  managed = light.managed,
): string[] {
  const blockers = new Set<string>();
  if (managed && zoneIds.length === 0) blockers.add('managed_light_unassigned');
  if (zoneIds.length === 0 && !managed) return [...blockers];
  const world = home.worldConfiguration;
  if (!world) return [...blockers, 'schema_v3_world_required'];
  const fixture = fixtureForLight(world, light);
  if (!fixture) return [...blockers, 'authored_fixture_missing'];
  if (fixture.entityBindingId !== light.entityId) {
    blockers.add('fixture_binding_mismatch');
  }
  if (managed && !fixture.managed) blockers.add('authored_fixture_unmanaged');
  const zones = new Map(world.zones.map((zone) => [zone.id, zone]));
  for (const zoneId of zoneIds) {
    const zone = zones.get(zoneId);
    if (!zone) {
      blockers.add('authored_zone_missing');
      continue;
    }
    if (!zone.confirmed) blockers.add('authored_zone_unconfirmed');
    if (
      !fixture.zoneIds.includes(zoneId) ||
      !zone.fixtureIds.includes(fixture.id)
    ) {
      blockers.add('fixture_zone_mapping_mismatch');
    }
    if (
      !world.sections.some(
        (section) => section.id === zone.sectionId && section.confirmed,
      )
    ) {
      blockers.add('zone_section_unconfirmed');
    }
  }
  return [...blockers];
}

function activationBlockers(home: HomeRecord): string[] {
  const blockers = new Set<string>();
  if (!home.edge.id || !hasActiveEdgeLease(home, home.edge.id)) {
    blockers.add('edge_lease_inactive');
  }
  if (home.summary.lifecycle !== 'shadow') {
    blockers.add('shadow_review_required');
  }
  const world = home.worldConfiguration;
  if (!world) {
    blockers.add('schema_v3_world_required');
  } else {
    if (!world.propertyBoundaryConfirmed) {
      blockers.add('property_boundary_unconfirmed');
    }
    if (world.sections.some((section) => !section.confirmed)) {
      blockers.add('section_confirmation_incomplete');
    }
    const cameraOperational = (cameraId: string): boolean => {
      const authored = world.cameras.find((camera) => camera.id === cameraId);
      if (!authored || authored.calibration !== 'calibrated') return false;
      return home.cameras.some(
        (camera) =>
          camera.calibrated &&
          (camera.id === authored.id ||
            camera.id === authored.sourceBindingId),
      );
    };
    const inferredSections = world.sections.filter(
      (section) => section.occupancyPolicy === 'infer_from_portals',
    );
    for (const section of inferredSections) {
      const portals = world.portals.filter(
        (portal) =>
          portal.fromSectionId === section.id ||
          portal.toSectionId === section.id,
      );
      if (
        portals.length === 0 ||
        portals.some(
          (portal) =>
            !portal.confirmed ||
            portal.expectedCameraIds.length === 0 ||
            portal.expectedCameraIds.some(
              (cameraId) => !cameraOperational(cameraId),
            ),
        )
      ) {
        blockers.add('inferred_section_portal_coverage_incomplete');
      }
    }
    if (
      home.cameras.length === 0 ||
      home.cameras.some((camera) => {
        if (!camera.calibrated) return true;
        const authored = world.cameras.find(
          (definition) =>
            definition.id === camera.id ||
            definition.sourceBindingId === camera.id,
        );
        return !authored || authored.calibration !== 'calibrated';
      })
    ) {
      blockers.add('camera_calibration_incomplete');
    }
    for (const light of home.lights.filter((candidate) => candidate.managed)) {
      for (const blocker of lightTopologyBlockers(home, light)) {
        blockers.add(blocker);
      }
    }
    if (
      world.fixtures
        .filter((fixture) => fixture.managed)
        .some(
          (fixture) =>
            !home.lights.some(
              (light) =>
                light.managed &&
                (light.id === fixture.id ||
                  light.entityId === fixture.entityBindingId),
            ),
        )
    ) {
      blockers.add('managed_fixture_not_selected');
    }
  }
  return [...blockers].sort();
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

interface VerifiedLightCandidate {
  readonly entityId: string;
  readonly name: string;
  readonly reportedState: LightRuntimeState['reportedState'];
  readonly connected: boolean;
  readonly observedAt: string;
}

function verifiedLightCandidate(
  body: Readonly<Record<string, unknown>>,
  state: ControlState,
  home: HomeRecord,
): VerifiedLightCandidate {
  const attestation = recordValue(body.candidateAttestation);
  const encodedPayload =
    attestation && typeof attestation.payload === 'string'
      ? attestation.payload
      : undefined;
  const encodedSignature =
    attestation && typeof attestation.signature === 'string'
      ? attestation.signature
      : undefined;
  if (
    !encodedPayload ||
    encodedPayload.length > 5_500 ||
    !/^[A-Za-z0-9_-]+$/u.test(encodedPayload) ||
    !encodedSignature ||
    !/^[A-Za-z0-9_-]+$/u.test(encodedSignature)
  ) {
    throw new HttpError(
      400,
      'candidate_attestation_required',
      'Select the light from the active edge Home Assistant picker.',
    );
  }
  const payloadBytes = Buffer.from(encodedPayload, 'base64url');
  const signature = Buffer.from(encodedSignature, 'base64url');
  if (
    payloadBytes.toString('base64url') !== encodedPayload ||
    signature.length !== 64 ||
    signature.toString('base64url') !== encodedSignature
  ) {
    throw new HttpError(
      400,
      'invalid_candidate_attestation',
      'The light selection attestation is invalid.',
    );
  }
  if (!home.edge.id) {
    throw new HttpError(
      409,
      'edge_required',
      'Pair the property edge before selecting Home Assistant lights.',
    );
  }
  requireActiveEdgeLease(home, home.edge.id);
  const credential = state.edgeCredentials.find(
    (candidate) =>
      candidate.edgeId === home.edge.id &&
      candidate.homeId === home.summary.id &&
      candidate.revokedAt === null,
  );
  let signatureValid = false;
  try {
    signatureValid =
      credential !== undefined &&
      verifySignature(
        null,
        payloadBytes,
        createPublicKey(credential.publicKey),
        signature,
      );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new HttpError(
      403,
      'invalid_candidate_attestation',
      'The light selection was not signed by the active property edge.',
    );
  }
  let payload: Record<string, unknown> | undefined;
  try {
    payload = recordValue(
      fromWire(JSON.parse(payloadBytes.toString('utf8')) as unknown),
    );
  } catch {
    payload = undefined;
  }
  if (!payload || payload.version !== 1) {
    throw new HttpError(
      400,
      'invalid_candidate_attestation',
      'The light selection attestation payload is invalid.',
    );
  }
  const homeId = payload.homeId;
  const entityId = payload.entityId;
  const name = payload.name;
  const reportedState = payload.reportedState;
  const connected = payload.connected;
  const observedAt = payload.observedAt;
  const expiresAt = payload.expiresAt;
  const expiry =
    typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
  const now = Date.now();
  if (
    homeId !== home.summary.id ||
    typeof entityId !== 'string' ||
    !/^light\.[a-z0-9_]+$/u.test(entityId) ||
    typeof name !== 'string' ||
    name.trim().length === 0 ||
    name.length > 120 ||
    (reportedState !== 'on' &&
      reportedState !== 'off' &&
      reportedState !== 'unknown' &&
      reportedState !== 'unavailable') ||
    typeof connected !== 'boolean' ||
    (typeof observedAt !== 'number' && typeof observedAt !== 'string') ||
    !Number.isFinite(
      typeof observedAt === 'number' ? observedAt : Date.parse(observedAt),
    ) ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    expiry > now + 10 * 60_000
  ) {
    throw new HttpError(
      400,
      'invalid_candidate_attestation',
      'The light selection attestation is expired or malformed.',
    );
  }
  return {
    entityId,
    name: name.trim(),
    reportedState,
    connected,
    observedAt: observedIso(observedAt),
  };
}

function verifyEdgeRelease(
  body: Readonly<Record<string, unknown>>,
  state: ControlState,
  home: HomeRecord,
): string {
  const attestation = recordValue(body.releaseAttestation);
  const encodedPayload =
    attestation && typeof attestation.payload === 'string'
      ? attestation.payload
      : undefined;
  const encodedSignature =
    attestation && typeof attestation.signature === 'string'
      ? attestation.signature
      : undefined;
  if (
    !encodedPayload ||
    encodedPayload.length > 5_500 ||
    !/^[A-Za-z0-9_-]+$/u.test(encodedPayload) ||
    !encodedSignature ||
    !/^[A-Za-z0-9_-]+$/u.test(encodedSignature)
  ) {
    throw new HttpError(
      400,
      'edge_release_attestation_required',
      'Release the current edge locally before replacing it.',
    );
  }
  const payloadBytes = Buffer.from(encodedPayload, 'base64url');
  const signature = Buffer.from(encodedSignature, 'base64url');
  if (
    payloadBytes.toString('base64url') !== encodedPayload ||
    signature.length !== 64 ||
    signature.toString('base64url') !== encodedSignature ||
    !home.edge.id
  ) {
    throw new HttpError(
      400,
      'invalid_edge_release_attestation',
      'The edge release attestation is invalid.',
    );
  }
  const credential = state.edgeCredentials.find(
    (candidate) =>
      candidate.edgeId === home.edge.id &&
      candidate.homeId === home.summary.id &&
      candidate.revokedAt === null,
  );
  let signatureValid = false;
  try {
    signatureValid =
      credential !== undefined &&
      verifySignature(
        null,
        payloadBytes,
        createPublicKey(credential.publicKey),
        signature,
      );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new HttpError(
      403,
      'invalid_edge_release_attestation',
      'The release was not signed by the active property edge.',
    );
  }
  let payload: Record<string, unknown> | undefined;
  try {
    payload = recordValue(
      fromWire(JSON.parse(payloadBytes.toString('utf8')) as unknown),
    );
  } catch {
    payload = undefined;
  }
  const expiry =
    typeof payload?.expiresAt === 'string'
      ? Date.parse(payload.expiresAt)
      : Number.NaN;
  const now = Date.now();
  if (
    payload?.version !== 1 ||
    payload.action !== 'release' ||
    payload.homeId !== home.summary.id ||
    payload.edgeId !== home.edge.id ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    expiry > now + 10 * 60_000
  ) {
    throw new HttpError(
      400,
      'invalid_edge_release_attestation',
      'The edge release attestation is expired or scoped incorrectly.',
    );
  }
  return home.edge.id;
}

function parseCameraDiscoveries(value: unknown): DiscoveredCamera[] {
  const result = recordValue(fromWire(value));
  if (!result || !Array.isArray(result.cameras)) {
    throw new HttpError(
      400,
      'invalid_discoveries',
      'cameras must be an array.',
    );
  }
  if (result.cameras.length > 256) {
    throw new HttpError(
      400,
      'invalid_discoveries',
      'A discovery result may contain at most 256 cameras.',
    );
  }
  return result.cameras.map((entry) => {
    const camera = recordValue(fromWire(entry));
    if (!camera) {
      throw new HttpError(
        400,
        'invalid_discovery',
        'Camera discovery is invalid.',
      );
    }
    if (
      Object.keys(camera).some((key) =>
        /xaddr|endpoint|address|url|credential|password|secret|token/iu.test(
          key,
        ),
      )
    ) {
      throw new HttpError(
        400,
        'secret_not_allowed',
        'Discovery results may not contain device endpoints or credentials.',
      );
    }
    const profiles = Array.isArray(camera.profiles)
      ? [...new Set(camera.profiles.filter(
          (profile): profile is 'T' | 'S' =>
            profile === 'T' || profile === 'S',
        ))]
      : [];
    if (profiles.length === 0) {
      throw new HttpError(
        400,
        'invalid_discovery',
        'At least one ONVIF profile candidate is required.',
      );
    }
    const discoveryId = stringField(camera, 'discoveryId')!;
    const hostHint = stringField(camera, 'hostHint')!;
    if (
      !/^onvif-[a-f0-9]{32}$/u.test(discoveryId) ||
      !/^device-[a-f0-9]{12}$/u.test(hostHint)
    ) {
      throw new HttpError(
        400,
        'secret_not_allowed',
        'Discovery identifiers must be opaque edge-generated fingerprints.',
      );
    }
    const publicLabel = (name: 'name' | 'manufacturer' | 'model'): string => {
      const label = stringField(camera, name)!;
      if (
        label.length > 120 ||
        /[\u0000-\u001f\u007f]/u.test(label) ||
        /[a-z][a-z0-9+.-]*:\/\/|@/iu.test(label)
      ) {
        throw new HttpError(
          400,
          'secret_not_allowed',
          'Discovery labels may not contain endpoints or credentials.',
        );
      }
      return label;
    };
    return {
      discoveryId,
      name: publicLabel('name'),
      manufacturer: publicLabel('manufacturer'),
      model: publicLabel('model'),
      profiles,
      hostHint,
    };
  });
}

function observedIso(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function mergeEdgeRuntime(
  home: HomeRecord,
  kind: string,
  rawPayload: unknown,
): Pick<HomeRecord, 'cameras' | 'lights' | 'occupancy' | 'zones'> {
  const payload = recordValue(fromWire(rawPayload));
  let cameras = home.cameras;
  let lights = home.lights;
  let occupancy = home.occupancy;
  let zones = home.zones;
  if (
    payload &&
    (kind === 'camera_state' ||
      kind === 'camera_connected' ||
      kind === 'camera_calibrated')
  ) {
    const cameraId =
      typeof payload.id === 'string'
        ? payload.id
        : typeof payload.cameraId === 'string'
          ? payload.cameraId
          : undefined;
    if (cameraId) {
      cameras = cameras.map((camera) => {
        if (camera.id !== cameraId) return camera;
        const state = payload.state;
        const validState =
          state === 'discovering' ||
          state === 'connecting' ||
          state === 'online' ||
          state === 'degraded' ||
          state === 'offline' ||
          state === 'auth_error'
            ? state
            : camera.state;
        return {
          ...camera,
          state: kind === 'camera_calibrated' ? 'online' : validState,
          calibrated:
            typeof payload.calibrated === 'boolean'
              ? payload.calibrated
              : kind === 'camera_calibrated'
                ? true
                : camera.calibrated,
          reprojectionError:
            typeof payload.reprojectionErrorPixels === 'number'
              ? payload.reprojectionErrorPixels
              : camera.reprojectionError,
          // Cloud inference consent is Owner-controlled configuration. Edge
          // telemetry may report health/calibration but can never grant itself
          // permission to export encrypted frames.
          cloudInferenceEnabled: camera.cloudInferenceEnabled,
          lastFrameAt: observedIso(payload.observedAt),
        };
      });
    }
  } else if (
    payload &&
    (kind === 'light_runtime' || kind === 'light_configuration')
  ) {
    const lightId =
      typeof payload.id === 'string'
        ? payload.id
        : typeof payload.lightId === 'string'
          ? payload.lightId
          : undefined;
    if (lightId) {
      lights = lights.map((light) => {
        if (light.id !== lightId) return light;
        const reportedState =
          payload.reportedState === 'on' ||
          payload.reportedState === 'off' ||
          payload.reportedState === 'unknown' ||
          payload.reportedState === 'unavailable'
            ? payload.reportedState
            : light.reportedState;
        const overrideMode =
          payload.overrideMode === 'auto' ||
          payload.overrideMode === 'forced_on' ||
          payload.overrideMode === 'forced_off' ||
          payload.overrideMode === 'external_override'
            ? payload.overrideMode
            : light.overrideMode;
        const lastReason =
          payload.lastReason === 'direct_visibility' ||
          payload.lastReason === 'blind_occupancy' ||
          payload.lastReason === 'manual_override'
            ? payload.lastReason
            : light.lastReason;
        return {
          ...light,
          desiredOn:
            typeof payload.desiredOn === 'boolean'
              ? payload.desiredOn
              : light.desiredOn,
          reportedState,
          connected:
            typeof payload.connected === 'boolean'
              ? payload.connected
              : light.connected,
          overrideMode,
          lastReason,
          observedAt: observedIso(payload.observedAt),
        };
      });
    }
  } else if (payload && kind === 'zone_runtime') {
    const zoneId =
      typeof payload.id === 'string'
        ? payload.id
        : typeof payload.zoneId === 'string'
          ? payload.zoneId
          : undefined;
    const transition: ZoneRuntimeState['transition'] | undefined =
      payload.transition === 'off' ||
      payload.transition === 'turning_on' ||
      payload.transition === 'on' ||
      payload.transition === 'pending_off'
        ? payload.transition
        : undefined;
    if (zoneId && transition) {
      const previous = zones.find((candidate) => candidate.id === zoneId);
      const reasons = Array.isArray(payload.reasons)
        ? [...new Set(payload.reasons.filter(
            (
              reason,
            ): reason is
              | 'direct_visibility'
              | 'blind_occupancy'
              | 'manual_override' =>
              reason === 'direct_visibility' ||
              reason === 'blind_occupancy' ||
              reason === 'manual_override',
          ))]
        : previous?.reasons ?? [];
      const zone = {
        id: zoneId,
        homeId: home.summary.id,
        name: previous?.name ?? zoneId,
        sectionId: previous?.sectionId ?? null,
        transition,
        active:
          typeof payload.active === 'boolean'
            ? payload.active
            : transition !== 'off',
        reasons,
      };
      zones = [
        ...zones.filter((candidate) => candidate.id !== zoneId),
        zone,
      ];
    }
  } else if (payload && kind === 'section_occupancy') {
    const sectionId = payload.sectionId;
    const count = payload.count;
    const confidence = payload.confidence;
    if (
      typeof sectionId === 'string' &&
      typeof count === 'number' &&
      Number.isInteger(count) &&
      count >= 0 &&
      (confidence === 'confirmed' || confidence === 'uncertain')
    ) {
      const previous = occupancy.find(
        (candidate) => candidate.sectionId === sectionId,
      );
      const classification =
        payload.outdoor === true ? 'outdoor_property' : 'indoor';
      const section: SectionOccupancy = {
        sectionId,
        homeId: home.summary.id,
        name:
          typeof payload.name === 'string'
            ? payload.name
            : previous?.name ?? sectionId,
        kind: classification,
        classification,
        count,
        confidence,
        inferredOccupancyEnabled:
          previous?.inferredOccupancyEnabled ?? false,
        updatedAt: observedIso(payload.observedAt),
      };
      occupancy = [
        ...occupancy.filter(
          (candidate) => candidate.sectionId !== sectionId,
        ),
        section,
      ];
    }
  }
  return {cameras, lights, occupancy, zones};
}

function homeSyncPayload(home: HomeRecord): Readonly<Record<string, unknown>> {
  return {
    home: home.summary,
    cameras: home.cameras,
    lights: home.lights,
    occupancy: home.occupancy,
    zones: home.zones,
    snapshotDigest: home.snapshotDigest,
  };
}

function enqueueEdgeCommand(
  state: ControlState,
  home: HomeRecord,
  action: string,
  payload: unknown,
  idempotencyKey: string = randomUUID(),
  expectedConfigRevision = home.summary.configRevision,
): void {
  if (!home.edge.id) return;
  if (
    state.edgeCommands.some(
      (candidate) =>
        candidate.edgeId === home.edge.id &&
        candidate.idempotencyKey === idempotencyKey,
    )
  ) {
    return;
  }
  state.edgeCommands.push({
    edgeId: home.edge.id,
    homeId: home.summary.id,
    idempotencyKey,
    expectedConfigRevision,
    command: {action, payload: redactSecrets(payload)},
    createdAt: new Date().toISOString(),
    completedAt: null,
    result: null,
  });
}

function audit(
  state: ControlState,
  actorId: string,
  action: string,
  metadata: unknown,
  home?: HomeRecord,
): void {
  const record: AuditRecord = {
    id: randomUUID(),
    actorId,
    householdId: home?.summary.householdId ?? null,
    homeId: home?.summary.id ?? null,
    action,
    occurredAt: new Date().toISOString(),
    metadata: redactSecrets(metadata),
  };
  state.audit.push(record);
  if (state.audit.length > 100_000) state.audit.splice(0, 1_000);
}

function issueSession(
  state: ControlState,
  userId: string,
  signingSecret: string,
  client: SessionClient,
): AuthTokens {
  const sessionId = randomUUID();
  const issued = issueTokens(userId, sessionId, signingSecret);
  const session: RefreshSessionRecord = {
    id: sessionId,
    client,
    userId,
    refreshHash: issued.refreshHash,
    expiresAt: issued.tokens.refreshTokenExpiresAt,
    revokedAt: null,
    createdAt: new Date().toISOString(),
  };
  state.refreshSessions.push(session);
  return issued.tokens;
}

function currentUser(state: ControlState, userId: string): CurrentUser {
  const user = state.users.find((candidate) => candidate.id === userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'User not found.');
  return {
    id: user.id,
    email: user.email,
    memberships: state.memberships
      .filter((membership) => membership.userId === user.id)
      .map((membership) => {
        const household = state.households.find(
          (candidate) => candidate.id === membership.householdId,
        );
        return {
          householdId: membership.householdId,
          householdName: household?.name ?? 'Unknown household',
          role: membership.role,
        };
      }),
  };
}

function requireIdempotencyKey(request: FastifyRequest): string {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 200) {
    throw new HttpError(
      400,
      'idempotency_key_required',
      'Idempotency-Key must contain 8 to 200 characters.',
    );
  }
  return key;
}

function sealIdempotencyResponse(
  value: unknown,
  signingSecret: string,
): Readonly<{sealedResponseV1: string}> {
  return {
    sealedResponseV1: sealSecret(JSON.stringify(value), signingSecret),
  };
}

function openIdempotencyResponse<T>(
  value: unknown,
  signingSecret: string,
): T {
  const candidate = recordValue(value);
  if (candidate && typeof candidate.sealedResponseV1 === 'string') {
    return JSON.parse(
      openSecret(candidate.sealedResponseV1, signingSecret),
    ) as T;
  }
  // Read legacy development records once, then rewrite them on the next
  // successful mutation. New records are always encrypted at rest.
  return value as T;
}

async function idempotentMutation<T>(
  request: FastifyRequest,
  repository: ControlRepository,
  signingSecret: string,
  scope: string,
  operation: (
    state: ControlState,
    actor: AuthenticatedActor,
  ) => MutationOutcome<T> | Promise<MutationOutcome<T>>,
): Promise<MutationOutcome<T> & {readonly replayed: boolean}> {
  const key = requireIdempotencyKey(request);
  const requestHash = sha256(JSON.stringify(request.body ?? null));
  return repository.mutate(async (state) => {
    const actor = actorFor(request, state, signingSecret);
    const existing = state.idempotency.find(
      (candidate) =>
        candidate.userId === actor.userId &&
        candidate.scope === scope &&
        candidate.key === key,
    );
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new HttpError(
          409,
          'idempotency_conflict',
          'This idempotency key was used with a different request.',
        );
      }
      return {
        statusCode: existing.statusCode,
        data: openIdempotencyResponse<T>(
          existing.response,
          signingSecret,
        ),
        replayed: true,
      };
    }
    const result = await operation(state, actor);
    state.idempotency.push({
      userId: actor.userId,
      scope,
      key,
      requestHash,
      statusCode: result.statusCode,
      response: sealIdempotencyResponse(result.data, signingSecret),
      createdAt: new Date().toISOString(),
    });
    if (state.idempotency.length > IDEMPOTENCY_HISTORY_LIMIT) {
      state.idempotency.splice(0, 1_000);
    }
    return {...result, replayed: false};
  });
}

async function idempotentEdgeMutation<T>(
  request: FastifyRequest,
  repository: ControlRepository,
  edgeId: string,
  scope: string,
  operation: (
    state: ControlState,
    home: HomeRecord,
  ) => MutationOutcome<T> | Promise<MutationOutcome<T>>,
  options: {readonly requireActiveLease?: boolean} = {},
): Promise<MutationOutcome<T> & {readonly replayed: boolean}> {
  const key = requireIdempotencyKey(request);
  const requestHash = sha256(JSON.stringify(request.body ?? null));
  return repository.mutate(async (state) => {
    const authenticatedHome = edgeHomeFor(request, state, edgeId);
    const home =
      options.requireActiveLease === false
        ? authenticatedHome
        : requireActiveEdgeLease(authenticatedHome, edgeId);
    const actorId = `edge:${edgeId}`;
    const existing = state.idempotency.find(
      (candidate) =>
        candidate.userId === actorId &&
        candidate.scope === scope &&
        candidate.key === key,
    );
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new HttpError(
          409,
          'idempotency_conflict',
          'This idempotency key was used with a different request.',
        );
      }
      return {
        statusCode: existing.statusCode,
        data: existing.response as T,
        replayed: true,
      };
    }
    const result = await operation(state, home);
    state.idempotency.push({
      userId: actorId,
      scope,
      key,
      requestHash,
      statusCode: result.statusCode,
      response: result.data,
      createdAt: new Date().toISOString(),
    });
    return {...result, replayed: false};
  });
}

function sendMutation<T>(
  reply: FastifyReply,
  result: MutationOutcome<T> & {readonly replayed: boolean},
): T {
  reply.code(result.statusCode);
  reply.header('Idempotency-Replayed', String(result.replayed));
  return result.data;
}

function devicePage(): string {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Approve this computer · LumenSight</title>
<style>
  *{box-sizing:border-box}body{margin:0;background:#101114;color:#eeeeed;font:16px/1.5 system-ui}
  main{max-width:30rem;margin:7vh auto;padding:1.5rem}strong{color:#ffb855}
  h1{line-height:1.15;letter-spacing:-.03em}p{color:#bcc0c7}label{display:block;margin:1rem 0}
  input,button{font:inherit;padding:.7rem .9rem;width:100%;background:#22252b;color:inherit;border:1px solid #525760;border-radius:.45rem;margin-top:.35rem}
  button{background:#ffb855;color:#211902;font-weight:650;cursor:pointer}button:disabled{opacity:.6}
  input:focus,button:focus-visible{outline:2px solid #ffb855;outline-offset:2px}
</style>
<main><strong>LumenSight</strong><h1>Approve this computer</h1>
<p>Use the code in Home controls. Only approve a computer you are signing in to yourself.</p>
<form id="login">
  <label>Device code<input name="user_code" required autocomplete="off"></label>
  <label>Email<input name="email" type="email" autocomplete="username" required></label>
  <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
  <label>Authenticator or recovery code<input name="totp_code" autocomplete="one-time-code" required></label>
  <button>Approve computer</button>
</form><p id="result" role="status"></p></main>
<script>
const form = document.querySelector('#login'), result = document.querySelector('#result');
const post = (path, data, token) => fetch('./api/v2/auth/' + path, {
  method:'POST', redirect:'error', credentials:'omit', headers:{
    'content-type':'application/json', ...(token ? {authorization:'Bearer ' + token} : {})
  }, body:JSON.stringify(data)
});
form.onsubmit = async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  result.textContent = 'Checking your code…';
  let token;
  try {
    const values = Object.fromEntries(new FormData(form));
    const response = await post('login', {...values, client:'browser'});
    if (!response.ok) {
      result.textContent = response.status === 429 ? 'Wait a minute, then try again.' : 'Check your email, password and authenticator code.';
      return;
    }
    token = (await response.json()).access_token;
    if (!token) throw new Error();
    const approved = await post('device/approve', {user_code:values.user_code}, token);
    result.textContent = approved.ok ? 'Computer approved. Return to Home controls and choose Finish sign-in.'
      : 'Request another device code in Home controls, then try again.';
    if (approved.ok) { form.reset(); form.hidden = true; }
  } catch { result.textContent = 'Check your connection and try again.'; }
  finally {
    if (token) await post('logout', {}, token).catch(() => {});
    button.disabled = false;
  }
};
</script></html>`;
}

export async function createControlPlane(
  options: CreateControlPlaneOptions = {},
): Promise<FastifyInstance> {
  const config = options.config ?? loadServerConfig();
  assertDependencyConfiguration(config);
  const repository =
    options.repository ??
    new ControlRepository(
      config.databaseUrl
        ? new PostgresStatePersistence(config.databaseUrl)
        : new MemoryStatePersistence(),
    );
  const eventBus =
    options.eventBus ??
    (config.redisUrl
      ? new RedisEventBus(config.redisUrl)
      : new MemoryEventBus());
  const snapshots =
    options.snapshots ??
    (config.s3 ? new S3SnapshotStore(config.s3) : new MemorySnapshotStore());
  const rateLimiter =
    options.rateLimiter ??
    (config.redisUrl
      ? new RedisRateLimiter(config.redisUrl)
      : new MemoryRateLimiter());
  await Promise.all([
    repository.initialize(),
    eventBus.initialize(),
    snapshots.initialize(),
    rateLimiter.initialize(),
  ]);

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024,
    genReqId: () => randomUUID(),
  });
  await app.register(websocket, {
    options: {maxPayload: 64 * 1024},
  });
  // Closing a session must also stop an already connected live view. Never
  // disconnect sockets until the corresponding storage transaction commits.
  const sessionSockets = new Map<string, Set<WebSocket>>();
  function trackSession(id: string, socket: WebSocket): void {
    const sockets = sessionSockets.get(id) ?? new Set<WebSocket>();
    sockets.add(socket);
    sessionSockets.set(id, sockets);
    socket.once('close', () => {
      sockets.delete(socket);
      if (!sockets.size) sessionSockets.delete(id);
    });
  }
  function disconnectSession(id: string): void {
    for (const socket of sessionSockets.get(id) ?? []) socket.close(4401, 'signed out');
  }

  // Another replica may have revoked this session. Serialize each stream and
  // refresh once per event before checking its session and household access.
  const refreshes = new WeakMap<RuntimeEvent, Promise<void>>();
  function subscribeHome(socket: WebSocket, actor: AuthenticatedActor, homeId: string,
    deliver: (event: RuntimeEvent, state: ControlState) => void) {
    trackSession(actor.sessionId, socket);
    let tail = Promise.resolve();
    return eventBus.subscribe(event => {
      if (event.homeId !== homeId || socket.readyState !== socket.OPEN) return;
      tail = tail.then(async () => {
        if (socket.readyState !== socket.OPEN) return;
        const refresh = refreshes.get(event) ?? repository.refresh();
        refreshes.set(event, refresh);
        await refresh;
        if (socket.readyState !== socket.OPEN) return;
        repository.read(state => {
          activeActor(state, {sessionId: actor.sessionId, subject: actor.userId});
          requireHomeRole(state, actor.userId, homeId, 'viewer');
          deliver(event, state);
        });
      }).catch(() => socket.close(4403, 'access unavailable'));
    });
  }

  const edgeSockets = new Map<string, WebSocket>();
  const readyEdgeSockets = new Set<string>();
  const sendEdgeMessage = (
    socket: WebSocket,
    edgeId: string,
    value: unknown,
  ): void => {
    if (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL) {
      socket.send(encodeEdgeServerControl(value, edgeId), {binary: true});
    } else {
      socket.send(JSON.stringify(toWire(value)));
    }
  };
  const flushEdgeCommands = (edgeId: string) => {
    const socket = edgeSockets.get(edgeId);
    if (
      !socket ||
      !readyEdgeSockets.has(edgeId) ||
      socket.readyState !== socket.OPEN
    ) {
      return;
    }
    const leaseActive = repository.read((state) => {
      const home = state.homes.find((candidate) => candidate.edge.id === edgeId);
      return home ? hasActiveEdgeLease(home, edgeId) : false;
    });
    if (!leaseActive) {
      readyEdgeSockets.delete(edgeId);
      return;
    }
    const commands = repository.read((state) =>
      state.edgeCommands.filter(
        (candidate) =>
          candidate.edgeId === edgeId && candidate.completedAt === null,
      ),
    );
    for (const command of commands) {
      sendEdgeMessage(socket, edgeId, {
        type: 'command',
        homeId: command.homeId,
        idempotencyKey: command.idempotencyKey,
        expectedConfigRevision: command.expectedConfigRevision,
        command: command.command,
      });
    }
  };
  const stopCommandDispatch = await eventBus.subscribe((event) => {
    const edgeId = repository.read(
      (state) =>
        state.homes.find(
          (candidate) => candidate.summary.id === event.homeId,
        )?.edge.id,
    );
    if (edgeId) flushEdgeCommands(edgeId);
  });
  const attachEdgeSocket = (
    socket: WebSocket,
    request: FastifyRequest,
    edgeId: string,
  ): void => {
    try {
      repository.read((state) => edgeHomeFor(request, state, edgeId));
    } catch {
      socket.close(4403, 'forbidden');
      return;
    }
    edgeSockets.set(edgeId, socket);
    readyEdgeSockets.delete(edgeId);
    let messageChain = Promise.resolve();
    const send = (value: unknown) => {
      if (socket.readyState === socket.OPEN) {
        sendEdgeMessage(socket, edgeId, value);
      }
    };
    const sendError = (
      code: string,
      message: string,
      options: {
        readonly retryable?: boolean;
        readonly homeId?: string;
        readonly expectedSequence?: number;
      } = {},
    ) => {
      send({
        type: 'edge_error',
        code,
        message,
        retryable: options.retryable ?? false,
        ...(options.homeId ? {homeId: options.homeId} : {}),
        ...(options.expectedSequence !== undefined
          ? {expectedSequence: options.expectedSequence}
          : {}),
      });
    };
    const handle = async (raw: WebSocket.RawData, isBinary: boolean) => {
      let message: Record<string, unknown>;
      if (isBinary) {
        if (socket.protocol !== EDGE_PROTOBUF_SUBPROTOCOL) {
          sendError(
            'invalid_message',
            'Binary edge messages require protocol-v2 negotiation.',
          );
          return;
        }
        try {
          const bytes = Array.isArray(raw)
            ? Buffer.concat(raw)
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : raw;
          message = edgeEnvelopeToControlMessage(bytes, edgeId);
        } catch {
          sendError('invalid_message', 'Edge protobuf envelope is invalid.');
          return;
        }
      } else {
        if (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL) {
          sendError(
            'invalid_message',
            'Negotiated protocol-v2 edge control requires binary protobuf.',
          );
          return;
        }
        try {
          message = fromWire(
            JSON.parse(raw.toString()) as unknown,
          ) as Record<string, unknown>;
        } catch {
          sendError('invalid_message', 'Edge message must be valid JSON.');
          return;
        }
      }
      if (message.type === 'edge_hello') {
        if (message.edgeId !== edgeId || message.protocolVersion !== 2) {
          sendError('invalid_hello', 'Edge identity or protocol version is invalid.');
          socket.close(4403, 'invalid edge hello');
          return;
        }
        const connected = await repository.mutate((state) => {
          const home = edgeHomeFor(request, state, edgeId);
          const sequence =
            state.edgeSequences.find(
              (candidate) =>
                candidate.edgeId === edgeId &&
                candidate.homeId === home.summary.id,
            )?.lastSequence ?? 0;
          const now = new Date().toISOString();
          const changed = eventfulHome(
            home,
            'edge.changed',
            {state: 'online'},
            {
              edge: {
                ...home.edge,
                state: 'online',
                lastSeenAt: now,
                leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            },
          );
          replaceHome(state, changed.home);
          return {home: changed.home, sequence, event: changed.event};
        });
        await eventBus.publish(connected.event);
        const reportedHomes = Array.isArray(message.homes)
          ? message.homes
          : [];
        const reported = reportedHomes
          .map((value) => recordValue(fromWire(value)))
          .find((value) => value?.homeId === connected.home.summary.id);
        send({
          type: 'edge_ready',
          edgeId,
          leaseSeconds: 60,
          homes: [
            {
              homeId: connected.home.summary.id,
              expectedSequence: connected.sequence + 1,
              worldRevision: connected.home.summary.worldRevision,
              configRevision: connected.home.summary.configRevision,
            },
          ],
        });
        readyEdgeSockets.add(edgeId);
        if (
          reported &&
          typeof reported.eventSequence === 'number' &&
          reported.eventSequence < connected.sequence
        ) {
          send({
            type: 'resync_required',
            homeId: connected.home.summary.id,
            expectedSequence: connected.sequence + 1,
            worldRevision: connected.home.summary.worldRevision,
            configRevision: connected.home.summary.configRevision,
            reason: 'edge_sequence_reset',
          });
        }
        flushEdgeCommands(edgeId);
        return;
      }
      if (message.type === 'runtime_events') {
        const values = Array.isArray(message.events) ? message.events : [];
        const outcome = await repository.mutate((state) => {
          const original = activeEdgeHomeFor(request, state, edgeId);
          const sequenceIndex = state.edgeSequences.findIndex(
            (candidate) =>
              candidate.edgeId === edgeId &&
              candidate.homeId === original.summary.id,
          );
          let lastSequence =
            state.edgeSequences[sequenceIndex]?.lastSequence ?? 0;
          let working = original;
          const acknowledged: number[] = [];
          let accepted = 0;
          let resyncExpected: number | undefined;
          for (const rawEvent of values) {
            const edgeEvent = recordValue(fromWire(rawEvent));
            if (!edgeEvent) continue;
            const outboxId = edgeEvent.outboxId;
            const homeId = edgeEvent.homeId;
            const sequence = edgeEvent.eventSequence;
            if (
              typeof outboxId !== 'number' ||
              !Number.isSafeInteger(outboxId) ||
              typeof sequence !== 'number' ||
              !Number.isSafeInteger(sequence) ||
              homeId !== original.summary.id
            ) {
              continue;
            }
            if (sequence <= lastSequence) {
              acknowledged.push(outboxId);
              continue;
            }
            if (sequence !== lastSequence + 1) {
              resyncExpected = lastSequence + 1;
              break;
            }
            const kind =
              typeof edgeEvent.eventType === 'string'
                ? edgeEvent.eventType
                : 'unknown';
            const changes = mergeEdgeRuntime(
              working,
              kind,
              edgeEvent.payload,
            );
            working = {...working, ...changes};
            lastSequence = sequence;
            acknowledged.push(outboxId);
            accepted += 1;
          }
          const sequenceRecord = {edgeId, homeId: original.summary.id, lastSequence};
          if (sequenceIndex >= 0) state.edgeSequences[sequenceIndex] = sequenceRecord;
          else state.edgeSequences.push(sequenceRecord);
          let event: RuntimeEvent | undefined;
          if (accepted > 0) {
            const now = new Date().toISOString();
            const changed = eventfulHome(
              working,
              'snapshot',
              {source: 'edge', acceptedEvents: accepted},
              {
                edge: {
                  ...working.edge,
                  state: 'online',
                  lastSeenAt: now,
                  leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
                cameras: working.cameras,
                lights: working.lights,
                occupancy: working.occupancy,
                zones: working.zones,
              },
            );
            working = changed.home;
            event = changed.event;
            replaceHome(state, working);
          }
          return {
            acknowledged,
            accepted,
            event,
            home: working,
            resyncExpected,
          };
        });
        if (outcome.acknowledged.length > 0) {
          send({type: 'outbox_ack', outboxIds: outcome.acknowledged});
        }
        if (outcome.event) await eventBus.publish(outcome.event);
        if (outcome.resyncExpected !== undefined) {
          send({
            type: 'resync_required',
            homeId: outcome.home.summary.id,
            expectedSequence: outcome.resyncExpected,
            worldRevision: outcome.home.summary.worldRevision,
            configRevision: outcome.home.summary.configRevision,
            reason: 'event_sequence_gap',
          });
        }
        return;
      }
      if (message.type === 'runtime_snapshot') {
        const homeId = message.homeId;
        const sequence = message.eventSequence;
        const snapshot = recordValue(fromWire(message.snapshot));
        if (
          typeof homeId !== 'string' ||
          typeof sequence !== 'number' ||
          !Number.isSafeInteger(sequence) ||
          !snapshot
        ) {
          sendError('invalid_snapshot', 'Runtime snapshot is invalid.');
          return;
        }
        const outcome = await repository.mutate((state) => {
          const original = activeEdgeHomeFor(request, state, edgeId);
          if (original.summary.id !== homeId) {
            throw new HttpError(403, 'wrong_home', 'Snapshot is scoped incorrectly.');
          }
          let working = original;
          for (const camera of Array.isArray(snapshot.cameras)
            ? snapshot.cameras
            : []) {
            working = {
              ...working,
              ...mergeEdgeRuntime(working, 'camera_state', camera),
            };
          }
          for (const light of Array.isArray(snapshot.lights)
            ? snapshot.lights
            : []) {
            working = {
              ...working,
              ...mergeEdgeRuntime(working, 'light_runtime', light),
            };
          }
          for (const section of Array.isArray(snapshot.occupancy)
            ? snapshot.occupancy
            : []) {
            working = {
              ...working,
              ...mergeEdgeRuntime(working, 'section_occupancy', section),
            };
          }
          for (const zone of Array.isArray(snapshot.zones)
            ? snapshot.zones
            : []) {
            working = {
              ...working,
              ...mergeEdgeRuntime(working, 'zone_runtime', zone),
            };
          }
          const sequenceIndex = state.edgeSequences.findIndex(
            (candidate) =>
              candidate.edgeId === edgeId && candidate.homeId === homeId,
          );
          const record = {edgeId, homeId, lastSequence: sequence};
          if (sequenceIndex >= 0) state.edgeSequences[sequenceIndex] = record;
          else state.edgeSequences.push(record);
          const now = new Date().toISOString();
          const changed = eventfulHome(
            working,
            'snapshot',
            {source: 'edge_resync'},
            {
              edge: {
                ...working.edge,
                state: 'online',
                lastSeenAt: now,
                leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
              cameras: working.cameras,
              lights: working.lights,
              occupancy: working.occupancy,
              zones: working.zones,
            },
          );
          replaceHome(state, changed.home);
          return changed;
        });
        await eventBus.publish(outcome.event);
        send({type: 'runtime_snapshot_ack', homeId, eventSequence: sequence});
        return;
      }
      if (message.type === 'command_result') {
        const idempotencyKey = message.idempotencyKey;
        if (typeof idempotencyKey !== 'string') {
          sendError('invalid_command_result', 'Command result key is missing.');
          return;
        }
        const commandOutcome = await repository.mutate((state) => {
          activeEdgeHomeFor(request, state, edgeId);
          const index = state.edgeCommands.findIndex(
            (candidate) =>
              candidate.edgeId === edgeId &&
              candidate.idempotencyKey === idempotencyKey,
          );
          const command = state.edgeCommands[index];
          if (command && command.completedAt === null) {
            const home = state.homes.find(
              (candidate) => candidate.summary.id === command.homeId,
            );
            if (
              command.command.action === 'lifecycle.set' &&
              home &&
              message.ok !== true
            ) {
              const requested = recordValue(command.command.payload)?.lifecycle;
              let safeHome = home;
              let event: RuntimeEvent | undefined;
              if (requested === 'active' && home.summary.lifecycle === 'active') {
                const changed = eventfulHome(
                  home,
                  'config.changed',
                  {
                    lifecycle: 'shadow',
                    reason: 'edge_activation_rejected',
                  },
                  {},
                  {config: true},
                );
                safeHome = {
                  ...changed.home,
                  summary: {
                    ...changed.home.summary,
                    lifecycle: 'shadow',
                  },
                };
                replaceHome(state, safeHome);
                event = {
                  ...changed.event,
                  payload: {
                    lifecycle: 'shadow',
                    reason: 'edge_activation_rejected',
                  },
                };
                audit(
                  state,
                  `edge:${edgeId}`,
                  'home.activation_rolled_back',
                  {idempotencyKey},
                  safeHome,
                );
              }
              state.edgeCommands[index] = {
                ...command,
                completedAt: new Date().toISOString(),
                result: redactSecrets({
                  ok: false,
                  error: message.error,
                  safetyRollback: requested === 'active',
                }),
              };
              if (requested === 'active' || requested === 'shadow') {
                enqueueEdgeCommand(
                  state,
                  safeHome,
                  'home.sync',
                  homeSyncPayload(safeHome),
                  `lifecycle-safety-sync:${idempotencyKey}`,
                  safeHome.summary.configRevision,
                );
              }
              return {event};
            }
            if (
              command.command.action === 'camera.discover' &&
              home
            ) {
              let discoveries: DiscoveredCamera[] | undefined;
              let failureCode: string | undefined;
              if (
                message.ok === true &&
                home.summary.configRevision ===
                  command.expectedConfigRevision
              ) {
                try {
                  discoveries = parseCameraDiscoveries(message.result);
                } catch (error) {
                  failureCode =
                    error instanceof HttpError
                      ? error.code
                      : 'invalid_discoveries';
                }
              } else {
                const edgeError = recordValue(fromWire(message.error));
                const edgeErrorCode =
                  typeof edgeError?.code === 'string' &&
                  /^[a-z0-9_]{1,80}$/u.test(edgeError.code)
                    ? edgeError.code
                    : 'edge_command_failed';
                failureCode =
                  home.summary.configRevision !==
                  command.expectedConfigRevision
                    ? 'revision_conflict'
                    : edgeErrorCode;
              }
              const succeeded = discoveries !== undefined;
              state.edgeCommands[index] = {
                ...command,
                completedAt: new Date().toISOString(),
                result: succeeded
                  ? {cameras: discoveries}
                  : {
                      ok: false,
                      error: {
                        code: failureCode ?? 'edge_command_failed',
                        message: 'Camera discovery did not complete.',
                      },
                    },
              };
              const changed = eventfulHome(
                home,
                'camera.changed',
                succeeded
                  ? {discoveryState: 'complete', discoveries}
                  : {
                      discoveryState: 'failed',
                      errorCode: failureCode ?? 'edge_command_failed',
                    },
                {discoveries: discoveries ?? []},
              );
              replaceHome(state, changed.home);
              return {event: changed.event};
            }
            state.edgeCommands[index] = {
              ...command,
              completedAt: new Date().toISOString(),
              result: redactSecrets(
                message.ok === true
                  ? message.result
                  : {ok: false, error: message.error},
              ),
            };
            if (
              message.ok !== true &&
              command.command.action.startsWith('camera.')
            ) {
              const payload = recordValue(command.command.payload);
              const cameraId = payload?.cameraId;
              if (home && typeof cameraId === 'string') {
                const cameras = home.cameras.map((camera) =>
                  camera.id === cameraId
                    ? {...camera, state: 'degraded' as const}
                    : camera,
                );
                const changed = eventfulHome(
                  home,
                  'camera.changed',
                  {cameraId, state: 'degraded', commandFailed: true},
                  {cameras},
                );
                replaceHome(state, changed.home);
                return {event: changed.event};
              }
            }
          }
          return {event: undefined};
        });
        if (commandOutcome.event) await eventBus.publish(commandOutcome.event);
        flushEdgeCommands(edgeId);
        return;
      }
      sendError('unsupported_message', 'Edge message type is not supported.');
    };
    socket.on('message', (raw, isBinary) => {
      messageChain = messageChain
        .then(() => handle(raw, isBinary))
        .catch(() => {
          sendError(
            'edge_processing_failed',
            'The edge update could not be applied.',
            {retryable: true},
          );
        });
    });
    socket.on('close', () => {
      if (edgeSockets.get(edgeId) === socket) {
        edgeSockets.delete(edgeId);
        readyEdgeSockets.delete(edgeId);
      }
    });
    setTimeout(() => {
      if (socket.readyState === socket.OPEN) {
        socket.close(4000, 'scheduled reconnect');
      }
    }, 12 * 60_000).unref();
  };
  const limitAuthentication = async (request: FastifyRequest) => {
    if (await rateLimiter.limited(`authentication:${request.ip}`, 10, 60)) {
      throw new HttpError(
        429,
        'rate_limited',
        'Too many authentication attempts. Try again shortly.',
      );
    }
  };

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    if (request.url.startsWith('/device')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
    }
  });
  app.addHook('preValidation', async (request) => {
    if (
      request.body &&
      typeof request.body === 'object' &&
      !(request.body instanceof Uint8Array)
    ) {
      request.body = fromWire(request.body);
    }
  });
  app.addHook('preHandler', async (request) => {
    if (request.url === '/healthz' || request.url === '/readyz') return;
    await repository.refresh();
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith(`${API_PREFIX}/openapi.json`)) return payload;
    if (
      typeof payload === 'string' &&
      reply.getHeader('content-type')?.toString().includes('application/json')
    ) {
      try {
        return JSON.stringify(toWire(JSON.parse(payload) as unknown));
      } catch {
        return payload;
      }
    }
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    const known = error instanceof HttpError;
    const statusCode = known ? error.statusCode : 500;
    const code = known ? error.code : 'internal_error';
    const message = known ? error.message : 'An unexpected error occurred.';
    if (!known) request.log.error({err: error}, 'request failed');
    void reply.code(statusCode).send({
      error: {
        code,
        message,
        requestId: request.id,
        ...(known && error.details ? {details: error.details} : {}),
      },
    });
  });

  app.get('/healthz', async () => ({status: 'ok'}));
  app.get('/readyz', async (_request, reply) => {
    const [database, events, objects, rateLimits] = await Promise.all([
      repository.ready(),
      eventBus.ready(),
      snapshots.ready(),
      rateLimiter.ready(),
    ]);
    const durableDependencies =
      Boolean(config.databaseUrl) &&
      Boolean(config.redisUrl) &&
      Boolean(config.s3);
    const dependencyPolicy =
      durableDependencies ||
      (config.environment !== 'production' &&
        config.allowInMemoryDependencies);
    const ready =
      dependencyPolicy && database && events && objects && rateLimits;
    reply.code(ready ? 200 : 503);
    return {
      status: ready ? 'ready' : 'not_ready',
      dependencyMode: durableDependencies ? 'durable' : 'development_memory',
      database,
      events,
      objects,
      rateLimits,
    };
  });
  app.get('/device', async (_request, reply) => {
    reply.type('text/html; charset=utf-8');
    return devicePage();
  });
  app.get(`${API_PREFIX}/openapi.json`, async () => OPENAPI_DOCUMENT);
  app.post(
    `${API_PREFIX}/internal/inference/authorize`,
    async (request, reply) => {
      const workerToken = bearerToken(request);
      if (!config.inferenceWorkerSecret) {
        throw new HttpError(
          503,
          'inference_authorization_disabled',
          'Cloud inference authorization is not configured.',
        );
      }
      if (
        !workerToken ||
        !constantTimeTextEqual(workerToken, config.inferenceWorkerSecret)
      ) {
        throw new HttpError(
          401,
          'invalid_worker_credential',
          'Inference worker authentication failed.',
        );
      }
      const body = objectBody(request);
      const homeId = stringField(body, 'homeId')!;
      const cameraId = stringField(body, 'cameraId')!;
      const edgeId = stringField(body, 'edgeId')!;
      const edgeCredential = request.headers['x-lumen-edge-credential'];
      const authorized =
        typeof edgeCredential === 'string' &&
        repository.read((state) => {
          const credential = state.edgeCredentials.find(
            (candidate) =>
              candidate.edgeId === edgeId &&
              candidate.homeId === homeId &&
              candidate.credentialHash === sha256(edgeCredential) &&
              candidate.revokedAt === null,
          );
          if (!credential) return false;
          const home = state.homes.find(
            (candidate) => candidate.summary.id === homeId,
          );
          if (
            !home ||
            home.edge.id !== edgeId ||
            effectiveEdge(home.edge).state !== 'online'
          ) {
            return false;
          }
          return home.cameras.some(
            (camera) =>
              camera.id === cameraId && camera.cloudInferenceEnabled,
          );
        });
      reply.code(200);
      return {
        allowed: authorized,
        ...(authorized ? {homeId, cameraId} : {}),
      };
    },
  );

  app.post(`${API_PREFIX}/auth/register`, async (request, reply) => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password', {min: 12})!;
    const householdName = stringField(body, 'householdName')!;
    const result = await repository.mutate((state) => {
      if (state.users.some((user) => user.email === email)) {
        throw new HttpError(409, 'email_exists', 'This email is already in use.');
      }
      const now = new Date().toISOString();
      const userId = randomUUID();
      const householdId = randomUUID();
      const totpSecret = createTotpSecret();
      const recoveryCodes = createRecoveryCodes();
      state.users.push({
        id: userId,
        email,
        password: hashPassword(password),
        totpSecretCiphertext: sealSecret(totpSecret, config.signingSecret),
        totpVerified: false,
        recoveryCodeHashes: recoveryCodes.map((code) => sha256(code)),
        disabled: false,
        createdAt: now,
      });
      state.households.push({id: householdId, name: householdName, createdAt: now});
      state.memberships.push({userId, householdId, role: 'owner'});
      audit(state, userId, 'account.registered', {email}, undefined);
      return {
        userId,
        householdId,
        totpSecret,
        otpauthUri: `otpauth://totp/LumenSight:${encodeURIComponent(email)}?secret=${totpSecret}&issuer=LumenSight`,
        recoveryCodes,
      };
    });
    reply.code(201);
    return result;
  });

  app.post(`${API_PREFIX}/auth/totp/verify`, async (request) => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password')!;
    const code = stringField(body, 'code')!;
    return repository.mutate((state) => {
      const index = state.users.findIndex((user) => user.email === email);
      const user = state.users[index];
      if (
        !user ||
        !verifyPassword(password, user.password) ||
        !verifyTotp(
          openSecret(user.totpSecretCiphertext, config.signingSecret),
          code,
        )
      ) {
        throw new HttpError(401, 'invalid_credentials', 'Verification failed.');
      }
      state.users[index] = {...user, totpVerified: true};
      audit(state, user.id, 'account.totp_verified', {}, undefined);
      return issueSession(state, user.id, config.signingSecret, sessionClient(body.client));
    });
  });

  app.post(`${API_PREFIX}/auth/login`, async (request) => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password')!;
    const code =
      stringField(body, 'totpCode', {optional: true}) ??
      stringField(body, 'recoveryCode', {optional: true});
    if (!code) {
      return repository.mutate((state) => {
        const user = state.users.find((candidate) => candidate.email === email);
        if (
          !user ||
          !verifyPassword(password, user.password) ||
          !user.totpVerified
        ) {
          throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
        }
        const challenge = {
          id: randomUUID(),
          userId: user.id,
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          consumedAt: null,
        };
        state.totpChallenges.push(challenge);
        return {
          totpChallengeId: challenge.id,
          expiresAt: challenge.expiresAt,
        };
      });
    }
    return repository.mutate((state) => {
      const index = state.users.findIndex((user) => user.email === email);
      const user = state.users[index];
      if (!user || !verifyPassword(password, user.password) || !user.totpVerified) {
        throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
      }
      const recoveryHash = sha256(code);
      const recoveryIndex = user.recoveryCodeHashes.indexOf(recoveryHash);
      const secondFactorValid =
        verifyTotp(
          openSecret(user.totpSecretCiphertext, config.signingSecret),
          code,
        ) || recoveryIndex >= 0;
      if (!secondFactorValid) {
        throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
      }
      if (recoveryIndex >= 0) {
        state.users[index] = {
          ...user,
          recoveryCodeHashes: user.recoveryCodeHashes.filter(
            (_entry, candidate) => candidate !== recoveryIndex,
          ),
        };
      }
      audit(state, user.id, 'account.login', {}, undefined);
      return issueSession(state, user.id, config.signingSecret, sessionClient(body.client));
    });
  });

  app.post(`${API_PREFIX}/auth/totp`, async (request) => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const challengeId = stringField(body, 'challengeId')!;
    const code = stringField(body, 'code')!;
    return repository.mutate((state) => {
      const challengeIndex = state.totpChallenges.findIndex(
        (candidate) =>
          candidate.id === challengeId &&
          candidate.consumedAt === null &&
          new Date(candidate.expiresAt).getTime() > Date.now(),
      );
      const challenge = state.totpChallenges[challengeIndex];
      const user = challenge
        ? state.users.find((candidate) => candidate.id === challenge.userId)
        : undefined;
      if (!challenge || !user) {
        throw new HttpError(
          401,
          'invalid_totp_challenge',
          'The sign-in challenge is invalid or expired.',
        );
      }
      const recoveryHash = sha256(code);
      const recoveryIndex = user.recoveryCodeHashes.indexOf(recoveryHash);
      if (
        !verifyTotp(
          openSecret(user.totpSecretCiphertext, config.signingSecret),
          code,
        ) &&
        recoveryIndex < 0
      ) {
        throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
      }
      const userIndex = state.users.findIndex(
        (candidate) => candidate.id === user.id,
      );
      if (recoveryIndex >= 0) {
        state.users[userIndex] = {
          ...user,
          recoveryCodeHashes: user.recoveryCodeHashes.filter(
            (_entry, index) => index !== recoveryIndex,
          ),
        };
      }
      state.totpChallenges[challengeIndex] = {
        ...challenge,
        consumedAt: new Date().toISOString(),
      };
      audit(state, user.id, 'account.login', {flow: 'mobile_totp'});
      return issueSession(state, user.id, config.signingSecret, sessionClient(body.client));
    });
  });

  app.post(`${API_PREFIX}/auth/refresh`, async (request) => {
    const body = objectBody(request);
    const refreshToken = stringField(body, 'refreshToken')!;
    return repository.mutate((state) => {
      const index = state.refreshSessions.findIndex(
        (session) =>
          session.refreshHash === sha256(refreshToken) &&
          session.revokedAt === null &&
          new Date(session.expiresAt).getTime() > Date.now(),
      );
      const existing = state.refreshSessions[index];
      if (!existing) {
        throw new HttpError(401, 'invalid_refresh_token', 'Refresh token is invalid.');
      }
      const issued = issueTokens(
        existing.userId,
        existing.id,
        config.signingSecret,
      );
      state.refreshSessions[index] = {
        ...existing,
        refreshHash: issued.refreshHash,
        expiresAt: issued.tokens.refreshTokenExpiresAt,
      };
      return issued.tokens;
    });
  });

  app.post(`${API_PREFIX}/auth/logout`, async (request, reply) => {
    const data = await repository.mutate((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const index = state.refreshSessions.findIndex(
        (session) => session.id === actor.sessionId,
      );
      const session = state.refreshSessions[index];
      if (session) {
        state.refreshSessions[index] = {
          ...session,
          revokedAt: new Date().toISOString(),
        };
      }
      return actor.sessionId;
    });
    disconnectSession(data);
    reply.code(200);
    return {loggedOut: true};
  });

  app.post(`${API_PREFIX}/auth/device/start`, async (_request, reply) => {
    const deviceCode = randomBytes(32).toString('base64url');
    const userCode = randomUserCode();
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await repository.mutate((state) => {
      const record: DeviceAuthorizationRecord = {
        deviceCodeHash: sha256(deviceCode),
        userCode,
        userId: null,
        expiresAt,
        consumedAt: null,
      };
      state.deviceAuthorizations.push(record);
    });
    reply.code(201);
    return {
      deviceCode,
      userCode,
      verificationUri: `${config.publicUrl.replace(/\/$/u, '')}/device`,
      expiresIn: 600,
      interval: 3,
    };
  });

  app.post(`${API_PREFIX}/auth/device/approve`, async (request) => {
    const body = objectBody(request);
    const userCode = stringField(body, 'userCode')!.toUpperCase();
    return repository.mutate((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const index = state.deviceAuthorizations.findIndex(
        (authorization) =>
          authorization.userCode === userCode &&
          authorization.consumedAt === null &&
          new Date(authorization.expiresAt).getTime() > Date.now(),
      );
      const record = state.deviceAuthorizations[index];
      if (!record) {
        throw new HttpError(404, 'device_code_not_found', 'Device code is invalid.');
      }
      state.deviceAuthorizations[index] = {...record, userId: actor.userId};
      return {approved: true};
    });
  });

  app.post(`${API_PREFIX}/auth/device/token`, async (request) => {
    const body = objectBody(request);
    const deviceCode = stringField(body, 'deviceCode')!;
    return repository.mutate((state) => {
      const index = state.deviceAuthorizations.findIndex(
        (authorization) =>
          authorization.deviceCodeHash === sha256(deviceCode) &&
          authorization.consumedAt === null,
      );
      const record = state.deviceAuthorizations[index];
      if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
        throw new HttpError(400, 'expired_token', 'Device authorization expired.');
      }
      if (!record.userId) {
        throw new HttpError(428, 'authorization_pending', 'Authorization is pending.');
      }
      state.deviceAuthorizations[index] = {
        ...record,
        consumedAt: new Date().toISOString(),
      };
      return issueSession(state, record.userId, config.signingSecret, 'desktop');
    });
  });

  function signedInAccount(request: FastifyRequest, state: ControlState) {
    const actor = actorFor(request, state, config.signingSecret);
    const user = state.users.find(u => u.id === actor.userId);
    if (!user) throw new HttpError(401, 'account_disabled', 'The account is unavailable.');
    return {user, sessionId: actor.sessionId};
  }

  app.get(`${API_PREFIX}/auth/account`, async request =>
    repository.read(state => {
      const {user, sessionId} = signedInAccount(request, state);
      return accountOverview(state, user, sessionId, Date.now());
    }));

  app.get(`${API_PREFIX}/auth/export`, async request => {
    const before = stringField(recordValue(request.query) ?? {}, 'before', {optional: true});
    return repository.read(state => {
      const {user, sessionId} = signedInAccount(request, state);
      const page = activityPage(state, user.id, before);
      if (!page) throw new HttpError(409, 'export_changed', 'Activity changed. Start a new export.');
      const {id, review} = accountOverview(state, user, sessionId, Date.now());
      return {id, review, ...page};
    });
  });

  app.post(`${API_PREFIX}/auth/sessions/revoke`, async request => {
    const id = stringField(objectBody(request), 'sessionId')!;
    await repository.mutate(state => {
      const actor = actorFor(request, state, config.signingSecret);
      if (id === actor.sessionId) {
        throw new HttpError(409, 'current_session', 'Use Sign out on this device instead.');
      }
      const index = state.refreshSessions.findIndex(s => s.userId === actor.userId && s.id === id);
      const session = state.refreshSessions[index];
      if (!session) throw new HttpError(404, 'session_missing', 'Refresh your list of active sessions.');
      if (!session.revokedAt) {
        state.refreshSessions[index] = {...session, revokedAt: new Date().toISOString()};
        audit(state, actor.userId, 'account.session_revoked', {});
      }
    });
    disconnectSession(id);
    return {revoked: true};
  });

  app.post(`${API_PREFIX}/auth/account/delete`, async request => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password')!;
    const code = stringField(body, 'code')!;
    const review = stringField(body, 'review')!;
    const denied = new HttpError(403, 'confirmation_failed', 'Check the email, password and authenticator or recovery code.');
    const sessions = await repository.mutate(state => {
      const {user, sessionId} = signedInAccount(request, state);
      if (user.email !== email || !verifyPassword(password, user.password)) throw denied;
      const account = accountOverview(state, user, sessionId, Date.now());
      if (review !== account.review) {
        throw new HttpError(409, 'account_changed', 'Your properties changed. Reopen Account and review the impact.');
      }
      if (deletionBlocked(account)) {
        throw new HttpError(409, 'owner_required', 'Release paired edges or arrange another Owner as shown in Account.');
      }
      if (!verifyTotp(openSecret(user.totpSecretCiphertext, config.signingSecret), code) &&
          !user.recoveryCodeHashes.includes(sha256(code))) throw denied;
      const ids = state.refreshSessions.filter(s => s.userId === user.id).map(s => s.id);
      removeAccount(state, account, value => openIdempotencyResponse<unknown>(value, config.signingSecret),
        value => sealIdempotencyResponse(value, config.signingSecret));
      return ids;
    });
    for (const id of sessions) disconnectSession(id);
    return {deleted: true};
  });

  app.get(`${API_PREFIX}/auth/whoami`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      return currentUser(state, actor.userId);
    }),
  );

  app.post(
    `${API_PREFIX}/households/:householdId/invitations`,
    async (request, reply) => {
      const householdId = pathId(request, 'householdId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `households.${householdId}.invitations.create`,
        (state, actor) => {
          requireHouseholdRole(state, actor.userId, householdId, 'owner');
          const body = objectBody(request);
          const email = stringField(body, 'email')!.toLowerCase();
          const requestedRole = body.role;
          if (
            requestedRole !== 'owner' &&
            requestedRole !== 'manager' &&
            requestedRole !== 'viewer'
          ) {
            throw new HttpError(400, 'invalid_role', 'Invalid household role.');
          }
          const role: HouseholdRole = requestedRole;
          const code = randomBytes(24).toString('base64url');
          const invitation = {
            id: randomUUID(),
            householdId,
            email,
            role,
            codeHash: sha256(code),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(),
            consumedAt: null,
            createdBy: actor.userId,
            createdAt: new Date().toISOString(),
          };
          state.invitations.push(invitation);
          audit(
            state,
            actor.userId,
            'household.invitation_created',
            {email, role},
          );
          return {
            statusCode: 201,
            data: {
              invitationId: invitation.id,
              invitationCode: code,
              expiresAt: invitation.expiresAt,
              email,
              role,
            },
          };
        },
      );
      return sendMutation(reply, result);
    },
  );

  app.post(`${API_PREFIX}/invitations/accept`, async (request, reply) => {
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      'invitations.accept',
      async (state, actor) => {
        const body = objectBody(request);
        const code = stringField(body, 'invitationCode')!;
        const invitationIndex = state.invitations.findIndex(
          (candidate) =>
            candidate.codeHash === sha256(code) &&
            candidate.consumedAt === null &&
            new Date(candidate.expiresAt).getTime() > Date.now(),
        );
        const invitation = state.invitations[invitationIndex];
        const user = state.users.find((candidate) => candidate.id === actor.userId);
        if (!invitation || !user || invitation.email !== user.email) {
          throw new HttpError(
            401,
            'invalid_invitation',
            'Invitation is invalid or expired.',
          );
        }
        const membership = state.memberships.find(
          (candidate) =>
            candidate.userId === actor.userId &&
            candidate.householdId === invitation.householdId,
        );
        // Existing members explicitly accept an Owner promotion. Ordinary
        // repeat invitations retain the membership already in effect.
        const promote = membership && membership.role !== 'owner' &&
          invitation.role === 'owner' && body.acceptOwnership === true;
        const role = promote ? 'owner' : membership?.role ?? invitation.role;
        if (membership && promote) {
          state.memberships[state.memberships.indexOf(membership)] = {...membership, role};
        } else if (!membership) {
          state.memberships.push({
            userId: actor.userId,
            householdId: invitation.householdId,
            role,
          });
        }
        state.invitations[invitationIndex] = {
          ...invitation,
          consumedAt: new Date().toISOString(),
        };
        audit(
          state,
          actor.userId,
          'household.invitation_accepted',
          {role},
        );
        return {
          statusCode: 200,
          data: {
            householdId: invitation.householdId,
            role,
          },
        };
      },
    );
    return sendMutation(reply, result);
  });

  app.get(`${API_PREFIX}/homes`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const householdIds = new Set(
        state.memberships
          .filter((membership) => membership.userId === actor.userId)
          .map((membership) => membership.householdId),
      );
      return {
        homes: state.homes
          .filter((home) => householdIds.has(home.summary.householdId))
          .map((home) => homeSummaryFor(state, actor.userId, home))
          .sort((left, right) => left.name.localeCompare(right.name)),
      };
    }),
  );

  app.post(`${API_PREFIX}/homes`, async (request, reply) => {
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      'homes.create',
      async (state, actor) => {
        const body = objectBody(request);
        const name = stringField(body, 'name')!;
        const requestedHousehold = stringField(body, 'householdId', {
          optional: true,
        });
        const ownerMembership = state.memberships.find(
          (membership) =>
            membership.userId === actor.userId &&
            membership.role === 'owner' &&
            (!requestedHousehold ||
              membership.householdId === requestedHousehold),
        );
        if (!ownerMembership) {
          throw new HttpError(403, 'owner_required', 'An Owner role is required.');
        }
        if (
          body.initialLights !== undefined &&
          (!Array.isArray(body.initialLights) ||
            body.initialLights.length > 0)
        ) {
          throw new HttpError(
            400,
            'initial_lights_prohibited',
            'Create the draft, pair its edge, then select lights from the Home Assistant picker.',
          );
        }
        const now = new Date().toISOString();
        const homeId = randomUUID();
        const summary: HomeSummary = {
          id: homeId,
          householdId: ownerMembership.householdId,
          name,
          role: 'owner',
          lifecycle: 'draft',
          worldRevision: 0,
          configRevision: 1,
          eventSequence: 0,
          createdAt: now,
          updatedAt: now,
        };
        const template = managedHomeTemplateBundle();
        const templateDigest = await snapshots.put(template);
        const home: HomeRecord = {
          summary,
          snapshotDigest: templateDigest,
          worldConfiguration: inspectWorldConfiguration(template),
          edge: {
            id: null,
            homeId,
            state: 'unpaired',
            lastSeenAt: null,
            leaseExpiresAt: null,
            version: null,
            architecture: null,
          },
          cameras: [],
          occupancy: [],
          zones: [],
          lights: [],
          discoveries: [],
          events: [],
        };
        state.homes.push(home);
        audit(state, actor.userId, 'home.created', {name}, home);
        return {statusCode: 201, data: runtimeSnapshot(home)};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  });

  app.get(`${API_PREFIX}/homes/:homeId`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const home = requireHomeRole(
        state,
        actor.userId,
        pathId(request, 'homeId'),
        'viewer',
      );
      return homeSummaryFor(state, actor.userId, home);
    }),
  );

  app.get(`${API_PREFIX}/homes/:homeId/runtime`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const home = requireHomeRole(
        state,
        actor.userId,
        pathId(request, 'homeId'),
        'viewer',
      );
      return runtimeSnapshot(
        home,
        homeSummaryFor(state, actor.userId, home).role,
      );
    }),
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/lifecycle`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.lifecycle`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'owner');
          const body = objectBody(request);
          requireConfigRevision(body, home);
          const lifecycle = body.lifecycle;
          if (
            lifecycle !== 'draft' &&
            lifecycle !== 'shadow' &&
            lifecycle !== 'active'
          ) {
            throw new HttpError(400, 'invalid_lifecycle', 'Invalid home lifecycle.');
          }
          if (lifecycle === 'active') {
            const blockers = activationBlockers(home);
            if (blockers.length > 0) {
              throw new HttpError(
                409,
                'activation_not_ready',
                'Home is not ready for active automation.',
                {blockers},
              );
            }
          }
          const changed = eventfulHome(
            home,
            'config.changed',
            {lifecycle},
            {
              // The lifecycle lives in the summary and is replaced below.
            },
            {config: true},
          );
          const updated: HomeRecord = {
            ...changed.home,
            summary: {...changed.home.summary, lifecycle},
          };
          replaceHome(state, updated);
          enqueueEdgeCommand(
            state,
            updated,
            'lifecycle.set',
            {
              lifecycle,
            },
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(state, actor.userId, 'home.lifecycle_changed', {lifecycle}, updated);
          return {
            statusCode: 200,
            data: updated.summary,
            event: {...changed.event, payload: {lifecycle}},
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.post(`${API_PREFIX}/homes/:homeId/edge/pair`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      `homes.${homeId}.edge.pair`,
      (state, actor) => {
        const home = requireHomeRole(state, actor.userId, homeId, 'owner');
        const body = objectBody(request);
        requireConfigRevision(body, home);
        if (home.edge.id) {
          throw new HttpError(
            409,
            'edge_release_required',
            'Release the current edge locally before pairing a replacement.',
          );
        }
        const pairingCode = randomUserCode();
        const pairing = {
          id: randomUUID(),
          homeId,
          codeHash: sha256(pairingCode),
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          consumedAt: null,
        };
        state.edgePairings.push(pairing);
        const changed = eventfulHome(
          home,
          'edge.changed',
          {state: 'pairing'},
          {edge: {...home.edge, state: 'pairing'}},
          {config: true},
        );
        replaceHome(state, changed.home);
        audit(state, actor.userId, 'edge.pairing_created', {}, changed.home);
        return {
          statusCode: 201,
          data: {
            pairingId: pairing.id,
            pairingCode,
            expiresAt: pairing.expiresAt,
            home: changed.home.summary,
          },
          event: changed.event,
        };
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  });

  app.post(
    `${API_PREFIX}/homes/:homeId/edge/release`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      let releasedEdgeId: string | undefined;
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.edge.release`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'owner');
          const body = objectBody(request);
          requireConfigRevision(body, home);
          if (!home.edge.id) {
            throw new HttpError(
              409,
              'edge_not_paired',
              'This home does not have a paired edge.',
            );
          }
          const edgeId = verifyEdgeRelease(body, state, home);
          releasedEdgeId = edgeId;
          const now = new Date().toISOString();
          state.edgeCredentials = state.edgeCredentials.map((credential) =>
            credential.edgeId === edgeId && credential.revokedAt === null
              ? {...credential, revokedAt: now}
              : credential,
          );
          state.edgePairings = state.edgePairings.map((pairing) =>
            pairing.homeId === homeId && pairing.consumedAt === null
              ? {...pairing, consumedAt: now}
              : pairing,
          );
          state.edgeCommands = state.edgeCommands.filter(
            (command) => command.edgeId !== edgeId,
          );
          const changed = eventfulHome(
            home,
            'edge.changed',
            {state: 'unpaired', releasedEdgeId: edgeId},
            {
              edge: {
                id: null,
                homeId,
                state: 'unpaired',
                lastSeenAt: home.edge.lastSeenAt,
                leaseExpiresAt: null,
                version: null,
                architecture: null,
              },
            },
            {config: true},
          );
          replaceHome(state, changed.home);
          audit(
            state,
            actor.userId,
            'edge.released',
            {edgeId},
            changed.home,
          );
          return {
            statusCode: 200,
            data: {released: true, home: changed.home.summary},
            event: changed.event,
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      if (releasedEdgeId) {
        const socket = edgeSockets.get(releasedEdgeId);
        if (socket) socket.close(4403, 'edge lease released');
        edgeSockets.delete(releasedEdgeId);
        readyEdgeSockets.delete(releasedEdgeId);
      }
      return sendMutation(reply, result);
    },
  );

  app.post(`${API_PREFIX}/edges/claim`, async (request, reply) => {
    const key = requireIdempotencyKey(request);
    const body = objectBody(request);
    const pairingCode = stringField(body, 'pairingCode')!.toUpperCase();
    const version = stringField(body, 'version')!;
    const architecture = stringField(body, 'architecture')!;
    const publicKey = stringField(body, 'publicKey', {min: 32})!;
    const signature = stringField(body, 'signature', {min: 64})!;
    const claimMessage =
      `lumensight-edge-claim-v2\0${pairingCode}\0${version}\0${architecture}`;
    let proofValid = false;
    try {
      const verificationKey = createPublicKey(publicKey);
      proofValid =
        verificationKey.asymmetricKeyType === 'ed25519' &&
        verifySignature(
          null,
          Buffer.from(claimMessage, 'utf8'),
          verificationKey,
          Buffer.from(signature, 'base64url'),
        );
    } catch {
      proofValid = false;
    }
    if (!proofValid) {
      throw new HttpError(
        401,
        'invalid_edge_proof',
        'Edge pairing proof is invalid.',
      );
    }
    let replacedEdgeId: string | undefined;
    const response = await repository.mutate((state) => {
      const requestHash = sha256(JSON.stringify(body));
      const existing = state.idempotency.find(
        (record) =>
          record.userId === 'edge-claim' &&
          record.scope === 'edges.claim' &&
          record.key === key,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new HttpError(409, 'idempotency_conflict', 'Key reuse conflict.');
        }
        return openIdempotencyResponse(existing.response, config.signingSecret);
      }
      const pairingIndex = state.edgePairings.findIndex(
        (pairing) =>
          pairing.codeHash === sha256(pairingCode) &&
          pairing.consumedAt === null &&
          new Date(pairing.expiresAt).getTime() > Date.now(),
      );
      const pairing = state.edgePairings[pairingIndex];
      if (!pairing) throw new HttpError(401, 'invalid_pairing_code', 'Pairing failed.');
      const home = state.homes.find(
        (candidate) => candidate.summary.id === pairing.homeId,
      );
      if (!home) throw new HttpError(404, 'home_not_found', 'Home not found.');
      const now = new Date().toISOString();
      replacedEdgeId = home.edge.id ?? undefined;
      state.edgeCredentials = state.edgeCredentials.map((credential) =>
        credential.homeId === home.summary.id && credential.revokedAt === null
          ? {...credential, revokedAt: now}
          : credential,
      );
      const edgeId = randomUUID();
      const edgeCredential = randomBytes(48).toString('base64url');
      state.edgeCredentials.push({
        edgeId,
        homeId: home.summary.id,
        credentialHash: sha256(edgeCredential),
        publicKey,
        revokedAt: null,
        createdAt: now,
      });
      state.edgePairings[pairingIndex] = {...pairing, consumedAt: now};
      const changed = eventfulHome(
        home,
        'edge.changed',
        {state: 'online', edgeId},
        {
          edge: {
            id: edgeId,
            homeId: home.summary.id,
            state: 'online',
            lastSeenAt: now,
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            version,
            architecture,
          },
        },
      );
      replaceHome(state, changed.home);
      enqueueEdgeCommand(
        state,
        changed.home,
        'home.sync',
        homeSyncPayload(changed.home),
        `initial-sync:${home.summary.id}:${home.summary.configRevision}`,
      );
      const data = {
        edgeId,
        homeId: home.summary.id,
        edgeCredential,
        leaseSeconds: 60,
      };
      state.idempotency.push({
        userId: 'edge-claim',
        scope: 'edges.claim',
        key,
        requestHash,
        statusCode: 201,
        response: sealIdempotencyResponse(data, config.signingSecret),
        createdAt: now,
      });
      void eventBus.publish(changed.event);
      return data;
    }) as {
      readonly edgeId: string;
      readonly homeId: string;
      readonly edgeCredential: string;
      readonly leaseSeconds: number;
    };
    if (replacedEdgeId && replacedEdgeId !== response.edgeId) {
      const replacedSocket = edgeSockets.get(replacedEdgeId);
      if (replacedSocket && replacedSocket.readyState === 1) {
        sendEdgeMessage(replacedSocket, replacedEdgeId, {
          type: 'lease_revoked',
          homeId: response.homeId,
          reason: 'edge_replaced',
        });
        replacedSocket.close(4403, 'edge lease revoked');
      }
      readyEdgeSockets.delete(replacedEdgeId);
      edgeSockets.delete(replacedEdgeId);
    }
    reply.code(201);
    return response;
  });

  app.post(
    `${API_PREFIX}/edges/:edgeId/heartbeat`,
    async (request, reply) => {
      const edgeId = pathId(request, 'edgeId');
      const result = await idempotentEdgeMutation(
        request,
        repository,
        edgeId,
        `edges.${edgeId}.heartbeat`,
        (state, home) => {
          const body = objectBody(request);
          const now = new Date().toISOString();
          const edge = {
            ...home.edge,
            state: 'online' as const,
            lastSeenAt: now,
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            version:
              stringField(body, 'version', {optional: true}) ??
              home.edge.version,
            architecture:
              stringField(body, 'architecture', {optional: true}) ??
              home.edge.architecture,
          };
          const changed = eventfulHome(
            home,
            'edge.changed',
            edge,
            {edge},
          );
          replaceHome(state, changed.home);
          return {
            statusCode: 200,
            data: {
              leaseExpiresAt: edge.leaseExpiresAt,
              eventSequence: changed.home.summary.eventSequence,
            },
            event: changed.event,
          };
        },
        {requireActiveLease: false},
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.post(
    `${API_PREFIX}/edges/:edgeId/discoveries`,
    async (request, reply) => {
      const edgeId = pathId(request, 'edgeId');
      const result = await idempotentEdgeMutation(
        request,
        repository,
        edgeId,
        `edges.${edgeId}.discoveries`,
        (state, home) => {
          const body = objectBody(request);
          const discoveries = parseCameraDiscoveries(body);
          const changed = eventfulHome(
            home,
            'camera.changed',
            {discoveries},
            {discoveries},
          );
          replaceHome(state, changed.home);
          return {
            statusCode: 200,
            data: {accepted: discoveries.length},
            event: changed.event,
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.post(
    `${API_PREFIX}/edges/:edgeId/runtime`,
    async (request, reply) => {
      const edgeId = pathId(request, 'edgeId');
      const result = await idempotentEdgeMutation(
        request,
        repository,
        edgeId,
        `edges.${edgeId}.runtime`,
        (state, home) => {
          const body = objectBody(request);
          let cameras = [...home.cameras];
          let lights = [...home.lights];
          let occupancy = [...home.occupancy];
          if (Array.isArray(body.cameras)) {
            for (const entry of body.cameras) {
              if (typeof entry !== 'object' || entry === null) continue;
              const update = entry as Record<string, unknown>;
              const id = update.id;
              const stateValue = update.state;
              if (
                typeof id !== 'string' ||
                (stateValue !== 'discovering' &&
                  stateValue !== 'connecting' &&
                  stateValue !== 'online' &&
                  stateValue !== 'degraded' &&
                  stateValue !== 'offline' &&
                  stateValue !== 'auth_error')
              ) {
                continue;
              }
              cameras = cameras.map((camera) =>
                camera.id === id
                  ? {
                      ...camera,
                      state: stateValue,
                      lastFrameAt:
                        typeof update.lastFrameAt === 'string'
                          ? update.lastFrameAt
                          : camera.lastFrameAt,
                    }
                  : camera,
              );
            }
          }
          if (Array.isArray(body.lights)) {
            for (const entry of body.lights) {
              if (typeof entry !== 'object' || entry === null) continue;
              const update = entry as Record<string, unknown>;
              const id = update.id;
              const reportedState = update.reportedState;
              if (
                typeof id !== 'string' ||
                (reportedState !== 'on' &&
                  reportedState !== 'off' &&
                  reportedState !== 'unknown' &&
                  reportedState !== 'unavailable')
              ) {
                continue;
              }
              lights = lights.map((light) => {
                if (light.id !== id) return light;
                const external = update.source === 'external';
                return {
                  ...light,
                  reportedState,
                  connected:
                    update.connected === undefined
                      ? reportedState !== 'unavailable'
                      : update.connected === true,
                  observedAt:
                    typeof update.observedAt === 'string'
                      ? update.observedAt
                      : new Date().toISOString(),
                  ...(external
                    ? {
                        overrideMode: 'external_override' as const,
                        desiredOn: reportedState === 'on',
                        lastReason: 'manual_override' as const,
                      }
                    : {}),
                };
              });
            }
          }
          if (Array.isArray(body.occupancy)) {
            for (const entry of body.occupancy) {
              if (typeof entry !== 'object' || entry === null) continue;
              const update = entry as Record<string, unknown>;
              const sectionId = update.sectionId;
              const count = update.count;
              const kind = update.kind;
              const confidence = update.confidence;
              if (
                typeof sectionId !== 'string' ||
                typeof count !== 'number' ||
                !Number.isInteger(count) ||
                count < 0 ||
                (kind !== 'indoor' && kind !== 'outdoor_property') ||
                (confidence !== 'confirmed' && confidence !== 'uncertain')
              ) {
                continue;
              }
              const section: SectionOccupancy = {
                sectionId,
                homeId: home.summary.id,
                name:
                  typeof update.name === 'string'
                    ? update.name
                    : sectionId,
                kind,
                classification: kind,
                count,
                confidence,
                inferredOccupancyEnabled:
                  update.inferredOccupancyEnabled === true,
                updatedAt:
                  typeof update.updatedAt === 'string'
                    ? update.updatedAt
                    : new Date().toISOString(),
              };
              occupancy = [
                ...occupancy.filter(
                  (candidate) => candidate.sectionId !== sectionId,
                ),
                section,
              ];
            }
          }
          const changed = eventfulHome(
            home,
            'snapshot',
            {source: 'edge'},
            {cameras, lights, occupancy},
          );
          replaceHome(state, changed.home);
          return {
            statusCode: 200,
            data: runtimeSnapshot(changed.home),
            event: changed.event,
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.get(`${API_PREFIX}/homes/:homeId/edge`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      return effectiveEdge(requireHomeRole(
        state,
        actor.userId,
        pathId(request, 'homeId'),
        'viewer',
      ).edge);
    }),
  );

  app.get(`${API_PREFIX}/homes/:homeId/cameras`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      return {
        cameras: requireHomeRole(
          state,
          actor.userId,
          pathId(request, 'homeId'),
          'viewer',
        ).cameras,
      };
    }),
  );

  app.get(`${API_PREFIX}/homes/:homeId/cameras/discover`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const home = requireHomeRole(
        state,
        actor.userId,
        pathId(request, 'homeId'),
        'viewer',
      );
      const command = [...state.edgeCommands]
        .reverse()
        .find(
          (candidate) =>
            candidate.homeId === home.summary.id &&
            candidate.command.action === 'camera.discover',
        );
      const failed =
        command?.completedAt !== null &&
        recordValue(command?.result)?.ok === false;
      const discoveryState = !command
        ? 'idle'
        : command.completedAt === null
          ? effectiveEdge(home.edge).state === 'online'
            ? 'requested'
            : 'queued'
          : failed
            ? 'failed'
            : 'complete';
      return {cameras: home.discoveries, discoveryState};
    }),
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/cameras/discover`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.cameras.discover`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'manager');
          const body = objectBody(request);
          requireConfigRevision(body, home);
          if (!home.edge.id) {
            throw new HttpError(
              409,
              'edge_required',
              'Pair an edge before discovering cameras.',
            );
          }
          const key = requireIdempotencyKey(request);
          const edge = effectiveEdge(home.edge);
          const changed = eventfulHome(
            home,
            'camera.changed',
            {discoveryState: edge.state === 'online' ? 'requested' : 'queued'},
            {discoveries: []},
          );
          replaceHome(state, changed.home);
          enqueueEdgeCommand(
            state,
            changed.home,
            'camera.discover',
            {},
            key,
            home.summary.configRevision,
          );
          audit(
            state,
            actor.userId,
            'camera.discovery_requested',
            {idempotencyKey: key},
            changed.home,
          );
          return {
            statusCode: 202,
            data: {
              requestId: key,
              cameras: [],
              discoveryState:
                edge.state === 'online' ? 'requested' : 'queued',
            },
            event: changed.event,
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.post(`${API_PREFIX}/homes/:homeId/cameras`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      `homes.${homeId}.cameras.connect`,
      (state, actor) => {
        const home = requireHomeRole(state, actor.userId, homeId, 'manager');
        const body = objectBody(request);
        requireConfigRevision(body, home);
        if (
          Object.keys(body).some((key) =>
            /url|password|credential|token/iu.test(key),
          )
        ) {
          throw new HttpError(
            400,
            'secret_not_allowed',
            'Camera secrets must be supplied directly to the edge secret store.',
          );
        }
        const sourceKind = body.sourceKind;
        const profile = body.profile;
        if (sourceKind !== 'onvif' && sourceKind !== 'rtsp') {
          throw new HttpError(400, 'invalid_source', 'Invalid camera source kind.');
        }
        if (profile !== 'T' && profile !== 'S' && profile !== 'manual') {
          throw new HttpError(400, 'invalid_profile', 'Invalid ONVIF profile.');
        }
        if (
          typeof body.discoveryId === 'string' &&
          !home.discoveries.some(
            (candidate) => candidate.discoveryId === body.discoveryId,
          )
        ) {
          throw new HttpError(
            404,
            'discovery_not_found',
            'The edge discovery result is no longer available.',
          );
        }
        const requestedCameraId = stringField(body, 'cameraId', {
          optional: true,
        });
        if (
          requestedCameraId &&
          !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(requestedCameraId)
        ) {
          throw new HttpError(
            400,
            'invalid_camera_id',
            'The authored camera ID is invalid.',
          );
        }
        if (
          requestedCameraId &&
          home.cameras.some((candidate) => candidate.id === requestedCameraId)
        ) {
          throw new HttpError(
            409,
            'camera_exists',
            'This authored camera is already in the home catalog.',
          );
        }
        const cameraName = stringField(body, 'name')!;
        if (
          cameraName.length > 120 ||
          /[\u0000-\u001f\u007f]/u.test(cameraName)
        ) {
          throw new HttpError(
            400,
            'invalid_camera_name',
            'The camera display name is invalid.',
          );
        }
        const camera: CameraStatus = {
          id: requestedCameraId ?? randomUUID(),
          homeId,
          name: cameraName,
          state: 'connecting',
          sourceKind,
          ...(typeof body.discoveryId === 'string'
            ? {discoveryId: body.discoveryId}
            : {}),
          profile,
          calibrated: false,
          reprojectionError: null,
          cloudInferenceEnabled: false,
          inferenceFps: 5,
          lastFrameAt: null,
        };
        const changed = eventfulHome(
          home,
          'camera.changed',
          camera,
          {cameras: [...home.cameras, camera]},
          {config: true},
        );
        replaceHome(state, changed.home);
        enqueueEdgeCommand(
          state,
          changed.home,
          'home.sync',
          homeSyncPayload(changed.home),
          `camera-catalog:${requireIdempotencyKey(request)}`,
          changed.home.summary.configRevision,
        );
        audit(state, actor.userId, 'camera.connected', camera, changed.home);
        return {statusCode: 201, data: camera, event: changed.event};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  });

  app.post(
    `${API_PREFIX}/homes/:homeId/cameras/:cameraId/calibrate`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const cameraId = pathId(request, 'cameraId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.cameras.${cameraId}.calibrate`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'manager');
          const body = objectBody(request);
          requireConfigRevision(body, home);
          if (!home.edge.id) {
            throw new HttpError(
              409,
              'edge_required',
              'Pair an edge before calibrating a camera.',
            );
          }
          if (
            !Array.isArray(body.correspondences) ||
            body.correspondences.length < 4
          ) {
            throw new HttpError(
              400,
              'invalid_calibration',
              'At least four fiducial correspondences are required.',
            );
          }
          const correspondences = body.correspondences.map((value) => {
            const point = recordValue(value);
            if (
              !point ||
              typeof point.imageX !== 'number' ||
              !Number.isFinite(point.imageX) ||
              typeof point.imageY !== 'number' ||
              !Number.isFinite(point.imageY) ||
              typeof point.worldX !== 'number' ||
              !Number.isFinite(point.worldX) ||
              typeof point.worldZ !== 'number' ||
              !Number.isFinite(point.worldZ)
            ) {
              throw new HttpError(
                400,
                'invalid_calibration',
                'Calibration points must contain finite image_x, image_y, world_x, and world_z values.',
              );
            }
            return {
              imageX: point.imageX,
              imageY: point.imageY,
              worldX: point.worldX,
              worldZ: point.worldZ,
            };
          });
          const floorY = body.floorY;
          const forwardWorld = body.forwardWorld;
          if (
            typeof floorY !== 'number' ||
            !Number.isFinite(floorY) ||
            !Array.isArray(forwardWorld) ||
            forwardWorld.length !== 3 ||
            forwardWorld.some(
              (value) => typeof value !== 'number' || !Number.isFinite(value),
            )
          ) {
            throw new HttpError(
              400,
              'invalid_calibration',
              'floor_y and a three-component forward_world are required.',
            );
          }
          const forwardLength = Math.hypot(
            forwardWorld[0] as number,
            forwardWorld[1] as number,
            forwardWorld[2] as number,
          );
          if (forwardLength < 0.001) {
            throw new HttpError(
              400,
              'invalid_calibration',
              'forward_world must be non-zero.',
            );
          }
          const camera = home.cameras.find(
            (candidate) => candidate.id === cameraId,
          );
          if (!camera) {
            throw new HttpError(404, 'camera_not_found', 'Camera not found.');
          }
          const pending: CameraStatus = {
            ...camera,
            calibrated: false,
            reprojectionError: null,
            state: 'connecting',
          };
          const changed = eventfulHome(
            home,
            'camera.changed',
            pending,
            {
              cameras: home.cameras.map((candidate) =>
                candidate.id === cameraId ? pending : candidate,
              ),
            },
            {config: true},
          );
          replaceHome(state, changed.home);
          enqueueEdgeCommand(
            state,
            changed.home,
            'camera.calibrate',
            {cameraId, correspondences, floorY, forwardWorld},
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(
            state,
            actor.userId,
            'camera.calibration_requested',
            {cameraId, correspondenceCount: correspondences.length},
            changed.home,
          );
          return {statusCode: 202, data: pending, event: changed.event};
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/cameras/:cameraId/cloud-inference`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const cameraId = pathId(request, 'cameraId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.cameras.${cameraId}.cloud-inference`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'owner');
          const body = objectBody(request);
          requireConfigRevision(body, home);
          const enabled = booleanField(body, 'enabled', false);
          const camera = home.cameras.find(
            (candidate) => candidate.id === cameraId,
          );
          if (!camera) {
            throw new HttpError(404, 'camera_not_found', 'Camera not found.');
          }
          const updated: CameraStatus = {
            ...camera,
            cloudInferenceEnabled: enabled,
          };
          const changed = eventfulHome(
            home,
            'camera.changed',
            updated,
            {
              cameras: home.cameras.map((candidate) =>
                candidate.id === cameraId ? updated : candidate,
              ),
            },
            {config: true},
          );
          replaceHome(state, changed.home);
          enqueueEdgeCommand(
            state,
            changed.home,
            'camera.cloud_inference',
            {cameraId, enabled},
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(
            state,
            actor.userId,
            'camera.cloud_inference_consent_changed',
            {cameraId, enabled},
            changed.home,
          );
          return {statusCode: 200, data: updated, event: changed.event};
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.delete(
    `${API_PREFIX}/homes/:homeId/cameras/:cameraId`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const cameraId = pathId(request, 'cameraId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.cameras.${cameraId}.remove`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'manager');
          const body = objectBody(request);
          requireConfigRevision(body, home);
          if (!home.cameras.some((camera) => camera.id === cameraId)) {
            throw new HttpError(404, 'camera_not_found', 'Camera not found.');
          }
          const changed = eventfulHome(
            home,
            'camera.changed',
            {cameraId, removed: true},
            {cameras: home.cameras.filter((camera) => camera.id !== cameraId)},
            {config: true},
          );
          replaceHome(state, changed.home);
          enqueueEdgeCommand(
            state,
            changed.home,
            'camera.remove',
            {cameraId},
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(state, actor.userId, 'camera.removed', {cameraId}, changed.home);
          return {
            statusCode: 200,
            data: {removed: true, cameraId},
            event: changed.event,
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.get(`${API_PREFIX}/homes/:homeId/lights`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      return {
        lights: requireHomeRole(
          state,
          actor.userId,
          pathId(request, 'homeId'),
          'viewer',
        ).lights,
      };
    }),
  );

  app.post(`${API_PREFIX}/homes/:homeId/lights`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      `homes.${homeId}.lights.add`,
      (state, actor) => {
        const home = requireHomeRole(state, actor.userId, homeId, 'manager');
        const body = objectBody(request);
        requireConfigRevision(body, home);
        const selected = verifiedLightCandidate(body, state, home);
        const entityId = stringField(body, 'entityId')!;
        if (entityId !== selected.entityId) {
          throw new HttpError(
            400,
            'candidate_mismatch',
            'The selected Home Assistant entity does not match its edge attestation.',
          );
        }
        if (home.lights.some((light) => light.entityId === entityId)) {
          throw new HttpError(409, 'light_exists', 'This light is already selected.');
        }
        const displayName = stringField(body, 'displayName')!;
        if (
          displayName.length > 120 ||
          /[\u0000-\u001f\u007f]/u.test(displayName)
        ) {
          throw new HttpError(
            400,
            'invalid_light_name',
            'The light display name is invalid.',
          );
        }
        const light: LightRuntimeState = {
          id: randomUUID(),
          homeId,
          displayName,
          entityId,
          classification: 'indoor',
          zoneIds: [],
          inferredOccupancyEligible: false,
          managed: false,
          desiredOn: selected.reportedState === 'on',
          reportedState: selected.reportedState,
          connected: selected.connected,
          overrideMode: 'auto',
          lastReason: null,
          observedAt: selected.observedAt,
        };
        const changed = eventfulHome(
          home,
          'light.changed',
          light,
          {lights: [...home.lights, light]},
          {config: true},
        );
        replaceHome(state, changed.home);
        enqueueEdgeCommand(
          state,
          changed.home,
          'light.add',
          {
            lightId: light.id,
            entityId: light.entityId,
            displayName: light.displayName,
          },
          requireIdempotencyKey(request),
          home.summary.configRevision,
        );
        audit(state, actor.userId, 'light.added', light, changed.home);
        return {statusCode: 201, data: light, event: changed.event};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  });

  async function mutateLight(
    request: FastifyRequest,
    reply: FastifyReply,
    action: string,
    transform: (
      light: LightRuntimeState,
      body: Readonly<Record<string, unknown>>,
      home: HomeRecord,
    ) => LightRuntimeState,
    options: {
      readonly configuration?: boolean;
      readonly requireRevision?: boolean;
      readonly ownerWhen?: (body: Readonly<Record<string, unknown>>) => boolean;
    } = {},
  ): Promise<unknown> {
    const homeId = pathId(request, 'homeId');
    const lightId = pathId(request, 'lightId');
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      `homes.${homeId}.lights.${lightId}.${action}`,
      (state, actor) => {
        const body = objectBody(request);
        const home = requireHomeRole(
          state,
          actor.userId,
          homeId,
          options.ownerWhen?.(body) ? 'owner' : 'manager',
        );
        if (options.requireRevision !== false) {
          requireConfigRevision(body, home);
        }
        const light = home.lights.find((candidate) => candidate.id === lightId);
        if (!light) throw new HttpError(404, 'light_not_found', 'Light not found.');
        const updated = transform(light, body, home);
        const changed = eventfulHome(
          home,
          'light.changed',
          updated,
          {
            lights: home.lights.map((candidate) =>
              candidate.id === lightId ? updated : candidate,
            ),
          },
          {config: options.configuration !== false},
        );
        replaceHome(state, changed.home);
        const commandAction =
          action === 'assigned'
            ? 'light.assign'
            : action === 'classified'
              ? 'light.classify'
              : 'light.mode';
        enqueueEdgeCommand(
          state,
          changed.home,
          commandAction,
          {
            lightId,
            zoneIds: updated.zoneIds,
            classification: updated.classification,
            inferredOccupancyEligible:
              updated.inferredOccupancyEligible,
            managed: updated.managed,
            mode: updated.overrideMode,
            desiredOn: updated.desiredOn,
          },
          requireIdempotencyKey(request),
          home.summary.configRevision,
        );
        audit(state, actor.userId, `light.${action}`, updated, changed.home);
        return {statusCode: 200, data: updated, event: changed.event};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  }

  app.post(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/assign`,
    async (request, reply) =>
      mutateLight(request, reply, 'assigned', (light, body, home) => {
        if (!Array.isArray(body.zoneIds) || !body.zoneIds.every((id) => typeof id === 'string')) {
          throw new HttpError(400, 'invalid_zones', 'zone_ids must be strings.');
        }
        const zoneIds = [...new Set(body.zoneIds as string[])].sort();
        const managed = booleanField(body, 'managed', true);
        const blockers = lightTopologyBlockers(
          home,
          light,
          zoneIds,
          managed,
        );
        if (blockers.length > 0) {
          throw new HttpError(
            409,
            'invalid_light_topology',
            'The light assignment does not match the active authored fixture and LightZone topology.',
            {blockers},
          );
        }
        return {
          ...light,
          zoneIds,
          managed,
        };
      }),
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/classify`,
    async (request, reply) =>
      mutateLight(request, reply, 'classified', (light, body) => {
        const classification = body.classification;
        if (classification !== 'indoor' && classification !== 'outdoor_property') {
          throw new HttpError(400, 'invalid_classification', 'Invalid classification.');
        }
        return {
          ...light,
          classification,
          inferredOccupancyEligible: booleanField(
            body,
            'inferredOccupancyEligible',
            false,
          ),
        };
      }, {
        ownerWhen: (body) => body.inferredOccupancyEligible === true,
      }),
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/set`,
    async (request, reply) =>
      mutateLight(request, reply, 'override_set', (light, body) => {
        const mode = body.mode;
        if (mode !== 'forced_on' && mode !== 'forced_off') {
          throw new HttpError(400, 'invalid_mode', 'Mode must be forced_on or forced_off.');
        }
        return {
          ...light,
          overrideMode: mode,
          desiredOn: mode === 'forced_on',
          lastReason: 'manual_override',
        };
      }, {configuration: false, requireRevision: false}),
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/resume-auto`,
    async (request, reply) =>
      mutateLight(request, reply, 'auto_resumed', (light) => ({
        ...light,
        overrideMode: 'auto',
        lastReason: null,
      }), {configuration: false, requireRevision: false}),
  );

  app.patch(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/mode`,
    async (request, reply) =>
      mutateLight(
        request,
        reply,
        'mode_set',
        (light, body) => {
          const mode = body.mode;
          if (
            mode !== 'auto' &&
            mode !== 'forced_on' &&
            mode !== 'forced_off'
          ) {
            throw new HttpError(400, 'invalid_mode', 'Invalid light mode.');
          }
          return {
            ...light,
            overrideMode: mode,
            ...(mode === 'auto'
              ? {lastReason: null}
              : {
                  desiredOn: mode === 'forced_on',
                  lastReason: 'manual_override' as const,
                }),
          };
        },
        {configuration: false, requireRevision: false},
      ),
  );

  app.patch(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/classification`,
    async (request, reply) =>
      mutateLight(
        request,
        reply,
        'classified',
        (light, body) => {
          const classification = body.classification;
          if (
            classification !== 'indoor' &&
            classification !== 'outdoor_property'
          ) {
            throw new HttpError(
              400,
              'invalid_classification',
              'Invalid classification.',
            );
          }
          return {
            ...light,
            classification,
            inferredOccupancyEligible: booleanField(
              body,
              'inferredOccupancyEligible',
              false,
            ),
          };
        },
        {
          configuration: true,
          ownerWhen: (body) => body.inferredOccupancyEligible === true,
        },
      ),
  );

  app.get(`${API_PREFIX}/homes/:homeId/occupancy`, async (request) =>
    repository.read((state) => {
      const actor = actorFor(request, state, config.signingSecret);
      return {
        sections: requireHomeRole(
          state,
          actor.userId,
          pathId(request, 'homeId'),
          'viewer',
        ).occupancy,
      };
    }),
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/occupancy/:sectionId/reconcile`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const sectionId = pathId(request, 'sectionId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.occupancy.${sectionId}.reconcile`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'manager');
          const body = objectBody(request);
          const count = body.count;
          if (
            typeof count !== 'number' ||
            !Number.isInteger(count) ||
            count < 0
          ) {
            throw new HttpError(
              400,
              'invalid_occupancy',
              'Occupancy count must be a non-negative integer.',
            );
          }
          const section = home.occupancy.find(
            (candidate) => candidate.sectionId === sectionId,
          );
          if (!section) {
            throw new HttpError(404, 'section_not_found', 'Section not found.');
          }
          const updated: SectionOccupancy = {
            ...section,
            count,
            confidence: 'confirmed',
            updatedAt: new Date().toISOString(),
          };
          const changed = eventfulHome(
            home,
            'occupancy.changed',
            updated,
            {
              occupancy: home.occupancy.map((candidate) =>
                candidate.sectionId === sectionId ? updated : candidate,
              ),
            },
          );
          replaceHome(state, changed.home);
          enqueueEdgeCommand(
            state,
            changed.home,
            'occupancy.reconcile',
            {sectionId, count},
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(
            state,
            actor.userId,
            'occupancy.reconciled',
            {sectionId, count},
            changed.home,
          );
          return {statusCode: 200, data: updated, event: changed.event};
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.post(
    `${API_PREFIX}/homes/:homeId/occupancy/:sectionId/clear`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const sectionId = pathId(request, 'sectionId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.occupancy.${sectionId}.clear`,
        (state, actor) => {
          const home = requireHomeRole(state, actor.userId, homeId, 'manager');
          const section = home.occupancy.find(
            (candidate) => candidate.sectionId === sectionId,
          );
          if (!section) {
            throw new HttpError(404, 'section_not_found', 'Section not found.');
          }
          const updated = {
            ...section,
            count: 0,
            confidence: 'confirmed' as const,
            updatedAt: new Date().toISOString(),
          };
          const changed = eventfulHome(
            home,
            'occupancy.changed',
            updated,
            {
              occupancy: home.occupancy.map((candidate) =>
                candidate.sectionId === sectionId ? updated : candidate,
              ),
            },
          );
          replaceHome(state, changed.home);
          enqueueEdgeCommand(
            state,
            changed.home,
            'occupancy.reconcile',
            {sectionId, count: 0},
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(state, actor.userId, 'occupancy.cleared', {sectionId}, changed.home);
          return {statusCode: 200, data: updated, event: changed.event};
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.put(
    `${API_PREFIX}/edges/:edgeId/homes/:homeId/world`,
    {bodyLimit: 90 * 1024 * 1024},
    async (request, reply) => {
      const edgeId = pathId(request, 'edgeId');
      const homeId = pathId(request, 'homeId');
      const body = objectBody(request);
      const encoded = stringField(body, 'contentBase64')!;
      const content = Buffer.from(encoded, 'base64');
      if (content.length === 0 || content.length > 64 * 1024 * 1024) {
        throw new HttpError(
          400,
          'invalid_snapshot',
          'World snapshot size is invalid.',
        );
      }
      let worldConfiguration: AuthoredWorldConfiguration | null = null;
      try {
        worldConfiguration = inspectWorldConfiguration(content);
      } catch {
        // The edge is the full validation authority. An uninspectable legacy
        // bundle may remain available for recovery, but can never satisfy
        // activation or fixture-topology gates in the control plane.
      }
      const result = await idempotentEdgeMutation(
        request,
        repository,
        edgeId,
        `edges.${edgeId}.homes.${homeId}.world`,
        async (state, home) => {
          if (home.summary.id !== homeId) {
            throw new HttpError(
              403,
              'wrong_home',
              'World snapshot is scoped incorrectly.',
            );
          }
          const expected = body.expectedWorldRevision;
          if (!Number.isSafeInteger(expected)) {
            throw new HttpError(
              428,
              'revision_required',
              'expected_world_revision is required for world changes.',
            );
          }
          if (expected !== home.summary.worldRevision) {
            throw new HttpError(
              409,
              'revision_conflict',
              'World has changed.',
              {
                expectedWorldRevision: expected,
                currentWorldRevision: home.summary.worldRevision,
              },
            );
          }
          const digest = await snapshots.put(content);
          const changed = eventfulHome(
            home,
            'world.changed',
            {digest, source: 'active_edge'},
            {snapshotDigest: digest, worldConfiguration},
            {world: true},
          );
          replaceHome(state, changed.home);
          audit(
            state,
            `edge:${edgeId}`,
            'world.reconstructed',
            {digest},
            changed.home,
          );
          return {
            statusCode: 200,
            data: {
              digest,
              worldRevision: changed.home.summary.worldRevision,
            },
            event: changed.event,
          };
        },
      );
      if (result.event) await eventBus.publish(result.event);
      return sendMutation(reply, result);
    },
  );

  app.put(
    `${API_PREFIX}/homes/:homeId/world`,
    {bodyLimit: 90 * 1024 * 1024},
    async (request) => {
      const homeId = pathId(request, 'homeId');
      requireIdempotencyKey(request);
      repository.read((state) => {
        const actor = actorFor(request, state, config.signingSecret);
        requireHomeRole(state, actor.userId, homeId, 'manager');
      });
      throw new HttpError(
        409,
        'active_edge_required',
        'Authored world changes must be committed through the active property edge.',
      );
    },
  );

  app.get(`${API_PREFIX}/homes/:homeId/world`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const home = repository.read((state) =>
      readableWorldHome(request, state, homeId, config.signingSecret),
    );
    if (!home.snapshotDigest) {
      throw new HttpError(404, 'snapshot_not_found', 'No world snapshot exists.');
    }
    const content = await snapshots.get(home.snapshotDigest);
    if (!content) throw new HttpError(404, 'snapshot_not_found', 'Snapshot is missing.');
    reply.type('application/octet-stream');
    reply.header('ETag', `"${home.snapshotDigest}"`);
    return Buffer.from(content);
  });

  app.get(
    `${API_PREFIX}/homes/:homeId/events`,
    {websocket: true},
    (socket, request) => {
      let unsubscribe: (() => Promise<void>) | undefined;
      let closed = false;
      try {
        const homeId = pathId(request, 'homeId');
        const initial = repository.read((state) => {
          const actor = actorFor(request, state, config.signingSecret);
          const home = requireHomeRole(state, actor.userId, homeId, 'viewer');
          return {
            actor,
            snapshot: runtimeSnapshot(
              home,
              homeSummaryFor(state, actor.userId, home).role,
            ),
          };
        });
        const query = request.query as Record<string, unknown>;
        const parsedAfter = Number(query.afterSequence ?? query.after_sequence ?? 0);
        const afterSequence =
          Number.isSafeInteger(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;
        const protobuf = socket.protocol === LIVE_PROTOBUF_SUBPROTOCOL;
        let streamSequence = afterSequence;
        if (protobuf) {
          socket.send(
            encodeLiveReady(homeId, initial.snapshot.eventSequence),
            {binary: true},
          );
          if (afterSequence > initial.snapshot.eventSequence) {
            socket.send(
              encodeLiveResyncRequired(
                homeId,
                initial.snapshot.eventSequence + 1,
                initial.snapshot.eventSequence,
                'client_sequence_ahead',
              ),
              {binary: true},
            );
          }
          if (initial.snapshot.eventSequence !== afterSequence) {
            socket.send(encodeLiveSnapshot(initial.snapshot), {binary: true});
            streamSequence = initial.snapshot.eventSequence;
          }
        } else if (initial.snapshot.eventSequence > afterSequence) {
          socket.send(JSON.stringify(toWire({snapshot: initial.snapshot})));
        }
        void subscribeHome(socket, initial.actor, homeId, (event, state) => {
              const home = requireHomeRole(state, initial.actor.userId, homeId, 'viewer');
              const snapshot = runtimeSnapshot(home, homeSummaryFor(state, initial.actor.userId, home).role);
              if (protobuf) {
                if (event.sequence <= streamSequence) return;
                if (event.sequence !== streamSequence + 1) {
                  socket.send(
                    encodeLiveResyncRequired(
                      homeId,
                      streamSequence + 1,
                      snapshot.eventSequence,
                      'event_sequence_gap',
                    ),
                    {binary: true},
                  );
                  socket.send(encodeLiveSnapshot(snapshot), {binary: true});
                  streamSequence = snapshot.eventSequence;
                  return;
                }
                socket.send(encodeLiveRuntimeEvent(event, snapshot), {
                  binary: true,
                });
                streamSequence = event.sequence;
              } else {
                socket.send(JSON.stringify(toWire({snapshot})));
              }
          })
          .then((stop) => {
            if (closed) void stop();
            else unsubscribe = stop;
          });
        setTimeout(() => {
          if (socket.readyState === socket.OPEN) {
            socket.close(4000, 'scheduled reconnect');
          }
        }, 12 * 60_000).unref();
      } catch {
        socket.close(4403, 'forbidden');
      }
      socket.on('close', () => {
        closed = true;
        if (unsubscribe) void unsubscribe();
      });
    },
  );

  app.get(`${API_PREFIX}/events`, {websocket: true}, (socket, request) => {
    const edgeId = request.headers['x-lumen-edge-id'];
    if (typeof edgeId === 'string' && edgeId.length > 0) {
      attachEdgeSocket(socket, request, edgeId);
      return;
    }
    let unsubscribe: (() => Promise<void>) | undefined;
    let closed = false;
    const timer = setTimeout(() => socket.close(4401, 'authentication required'), 5_000);
    socket.once('message', (raw) => {
      void (async () => {
        try {
          const message = fromWire(
            JSON.parse(raw.toString()) as unknown,
          ) as Record<string, unknown>;
          if (
            message.type !== 'authenticate' ||
            typeof message.accessToken !== 'string' ||
            typeof message.homeId !== 'string'
          ) {
            throw new Error('invalid authentication');
          }
          const claims = verifyAccessToken(message.accessToken, config.signingSecret);
          if (!claims) throw new Error('invalid access token');
          const afterSequence =
            typeof message.afterSequence === 'number' ? message.afterSequence : 0;
          const home = repository.read((state) => {
            requireHomeRole(state, claims.subject, message.homeId as string, 'viewer');
            activeActor(state, claims);
            return state.homes.find(
              (candidate) => candidate.summary.id === message.homeId,
            )!;
          });
          clearTimeout(timer);
          socket.send(
            JSON.stringify(
              toWire({
                type: 'ready',
                homeId: home.summary.id,
                latestSequence: home.summary.eventSequence,
                reconnectAfterSeconds: 720,
              }),
            ),
          );
          for (const event of home.events.filter(
            (candidate) => candidate.sequence > afterSequence,
          )) {
            socket.send(JSON.stringify(toWire(event)));
          }
          const stop = await subscribeHome(socket, {
            sessionId: claims.sessionId, userId: claims.subject,
          }, home.summary.id, event => socket.send(JSON.stringify(toWire(event))));
          if (closed) await stop();
          else unsubscribe = stop;
          setTimeout(() => {
            if (socket.readyState === socket.OPEN) {
              socket.close(4000, 'scheduled reconnect');
            }
          }, 12 * 60_000).unref();
        } catch {
          clearTimeout(timer);
          socket.close(4403, 'forbidden');
        }
      })();
    });
    socket.on('close', () => {
      closed = true;
      clearTimeout(timer);
      if (unsubscribe) void unsubscribe();
    });
  });

  app.addHook('onClose', async () => {
    await stopCommandDispatch();
    for (const socket of edgeSockets.values()) {
      socket.close(1001, 'server shutdown');
    }
    edgeSockets.clear();
    readyEdgeSockets.clear();
    await Promise.all([
      repository.close(),
      eventBus.close(),
      snapshots.close(),
      rateLimiter.close(),
    ]);
  });
  return app;
}
