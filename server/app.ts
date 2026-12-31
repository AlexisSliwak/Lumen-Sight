import {
  createHash,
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
import {holdTiming, isAutoReturn, reviewedOverrides, sameOverrides} from '../shared/light-overrides.js';
import type {
  AuthTokens,
  CameraStatus,
  CurrentUser,
  DiscoveredCamera,
  HomeSummary,
  LifecycleReceipt,
  HouseholdRole,
  LightRuntimeState,
  OccupancyCorrection,
  RuntimeEvent,
  RuntimeEventKind,
  RuntimeSnapshot,
} from '../shared/contracts.js';
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  LIVE_PROTOBUF_SUBPROTOCOL,
  edgeEnvelopeToControlMessage,
  encodeEdgeServerControl,
  encodeLiveReady,
  encodeLiveResyncRequired,
  encodeLiveSnapshot,
} from '../shared/protocol-v2.js';
import {deletionBlocked, sessionClient, type SessionClient} from '../shared/account.js';
import {correctionHistoryLimit, occupancyCorrectionProblem, occupancyDetails} from '../shared/occupancy.js';
import {accountOverview, activityPage, householdAccess, invitationRemoved, removeAccount, withdrawInvitations} from './account.js';
import {devicePage} from './device-page.js';
import {fromWire, toWire, toWireJson} from '../shared/wire.js';
import {EdgeEnvelope} from '../shared/generated/lumen_v2.js';
import {EDGE_MESSAGE_BYTES, EdgeSnapshotAssembler} from './edge-snapshot.js';
import {EdgeTelemetry, retainedReadings} from './edge-telemetry.js';
import {LiveFrames} from './live-frames.js';
import {parseCalibrationOptions} from '../edge/calibration-options.js';
import {commandRevision, publicReceipt, requestedMode} from './edge-receipts.js';
import {activationReadiness, lightTopologyBlockers} from './activation.js';
import {
  assertDependencyConfiguration,
  loadServerConfig,
  type ServerConfig,
} from './config.js';
import {OPENAPI_DOCUMENT} from './openapi.js';
import {SocketWorkQueue} from './socket-work-queue.js';
import {CoalescedWork} from './coalesced-work.js';
import {scheduleSocketReconnect} from './socket-lifecycle.js';
import {sendSocketPayload} from './socket-output.js';
import {
  createRecoveryCodes,
  createTotpSecret,
  constantTimeTextEqual,
  PasswordWork,
  samePasswordHash,
  issueTokens,
  openSecret,
  randomUserCode,
  redactSecrets,
  sealSecret,
  sha256,
  verifyAccessToken,
  verifyTotp,
} from './security.js';
import {
  appendAudit,
  appendEdgeCommand,
  appendReceipt,
  ControlRepository,
  edgeCommandPayloadDigest,
  findEdgeCommand,
  findEdgeReceipt,
  firstPendingEdgeCommand,
  updatePendingEdgeCommand,
  findReceipt,
  hasPendingEdgeCommand,
  type EdgeCommandRecord,
  type IdempotencyRecord,
  MemoryEventBus,
  MemoryRateLimiter,
  MemorySnapshotStore,
  MemoryStatePersistence,
  PostgresStatePersistence,
  readOnlyCollection,
  RedisEventBus,
  RedisRateLimiter,
  S3SnapshotStore,
  withoutAuthenticatorReplacement,
  type AuditRecord,
  type EdgeDraft,
  type ControlState,
  type DeviceAuthorizationRecord,
  type EventBus,
  type HomeAccessState,
  type HomeRecord,
  type MembershipRecord,
  type RuntimeHomeRecord,
  type WorldHome,
  type RateLimiter,
  type RefreshSessionRecord,
  type SnapshotStore,
  type UserRecord,
} from './store.js';
import {managedHomeTemplateBundle} from './managed-world-template.js';
import {
  inspectWorldConfiguration,
  type AuthoredWorldConfiguration,
} from './world-configuration.js';

const API_PREFIX = '/api/v2';
const EVENT_HISTORY_LIMIT = 2_048;
const IDEMPOTENCY_HISTORY_LIMIT = 10_000;
const AUDIT_HISTORY_LIMIT = 100_000;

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
  readonly passwords?: PasswordWork;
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
  options: {readonly optional?: boolean; readonly min?: number; readonly trim?: boolean} = {},
): string | undefined {
  const value = body[name];
  if (value === undefined && options.optional) return undefined;
  if (
    typeof value !== 'string' ||
    (options.trim === false ? value : value.trim()).length < (options.min ?? 1)
  ) {
    throw new HttpError(
      400,
      'invalid_field',
      `"${name}" must be a non-empty string.`,
    );
  }
  return options.trim === false ? value : value.trim();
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

function edgeHomeFor<Home extends Pick<HomeRecord, 'summary' | 'edge'>>(
  request: FastifyRequest,
  state: Pick<ControlState, 'edgeCredentials'> & {homes: Home[]},
  edgeId: string,
): Home {
  const requestedEdgeId = request.headers['x-lumen-edge-id'];
  const token =
    edgeToken(request) ??
    (requestedEdgeId === edgeId ? bearerToken(request) : undefined);
  const tokenHash = token ? sha256(token) : undefined;
  const credential = token
    ? state.edgeCredentials.find(
        (candidate) =>
          candidate.edgeId === edgeId &&
          candidate.credentialHash === tokenHash &&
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
  home: Pick<HomeRecord, 'edge'>,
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

function requireActiveEdgeLease<Home extends Pick<HomeRecord, 'edge'>>(
  home: Home,
  edgeId: string,
): Home {
  if (!hasActiveEdgeLease(home, edgeId)) {
    throw new HttpError(
      409,
      'edge_lease_expired',
      'The property edge lease is not active. Renew it before using edge-scoped APIs.',
    );
  }
  return home;
}

function activeEdgeHomeFor<Home extends Pick<HomeRecord, 'summary' | 'edge'>>(
  request: FastifyRequest,
  state: Pick<ControlState, 'edgeCredentials'> & {homes: Home[]},
  edgeId: string,
): Home {
  return requireActiveEdgeLease(edgeHomeFor(request, state, edgeId), edgeId);
}

function readableWorldHome(
  request: FastifyRequest,
  repository: ControlRepository,
  homeId: string,
  signingSecret: string,
): WorldHome & {membership?: MembershipRecord} {
  const requestedEdgeId = request.headers['x-lumen-edge-id'];
  const legacyEdgeCredential = edgeToken(request);
  const derivedEdgeId = typeof requestedEdgeId === 'string' ? requestedEdgeId :
    legacyEdgeCredential && repository.edgeIdForCredentialHash(sha256(legacyEdgeCredential));
  if (derivedEdgeId) {
    const home = activeEdgeHomeFor(request, repository.edgeAccess(derivedEdgeId), derivedEdgeId);
    if (home.summary.id !== homeId) {
      throw new HttpError(
        403,
        'wrong_home',
        'The edge credential is not authorized for this home.',
      );
    }
    return home;
  }
  return repository.project(homeId, state => {
    const actor = actorFor(request, state, signingSecret);
    const {home, membership} = authorizedHome(state, actor.userId, homeId, 'viewer');
    return {summary: home.summary, edge: home.edge, snapshotDigest: home.snapshotDigest, membership};
  });
}

// Only immutable repository tables can reuse a lookup. Drafts are mutable,
// so keep the same ordered predicates for both paths. A hit is a candidate,
// never a cached authorization or session-expiration decision.
function accessCandidates<Row>(key: (row: Row) => string) {
  const tables = new WeakMap<readonly Row[], Map<string, Row[]>>();
  return (rows: readonly Row[], id: string): readonly Row[] => {
    if (!Object.isFrozen(rows)) return rows;
    let groups = tables.get(rows);
    if (!groups) {
      groups = Map.groupBy(rows, key);
      tables.set(rows, groups);
    }
    return groups.get(id) ?? [];
  };
}

const userCandidates = accessCandidates<UserRecord>(user => user.id);
const sessionCandidates = accessCandidates<RefreshSessionRecord>(session => session.id);
const membershipCandidates = accessCandidates<MembershipRecord>(membership => membership.userId);

function actorFor(
  request: FastifyRequest,
  state: Pick<HomeAccessState, 'users' | 'refreshSessions'>,
  signingSecret: string,
): AuthenticatedActor {
  return actorForToken(bearerToken(request), state, signingSecret);
}

function actorForToken(
  token: string | undefined,
  state: Pick<HomeAccessState, 'users' | 'refreshSessions'>,
  signingSecret: string,
): AuthenticatedActor {
  const claims = token ? verifyAccessToken(token, signingSecret) : undefined;
  if (!claims) {
    throw new HttpError(401, 'unauthorized', 'Authentication is required.');
  }
  const session = sessionCandidates(
    readOnlyCollection(state, 'refreshSessions'),
    claims.sessionId,
  ).find(
    (candidate) =>
      candidate.id === claims.sessionId &&
      candidate.userId === claims.subject &&
      candidate.revokedAt === null,
  );
  if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
    throw new HttpError(401, 'session_revoked', 'The session is no longer valid.');
  }
  const user = userCandidates(
    readOnlyCollection(state, 'users'),
    claims.subject,
  ).find(candidate => candidate.id === claims.subject);
  if (!user || user.disabled || !user.totpVerified) {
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
  const membership = membershipCandidates(
    readOnlyCollection(state, 'memberships'),
    userId,
  ).find(
    (candidate) =>
      candidate.userId === userId &&
      candidate.householdId === householdId,
  );
  if (!membership || roleRank(membership.role) < roleRank(minimum)) {
    throw new HttpError(403, 'forbidden', 'This household role is not allowed.');
  }
  return membership.role;
}

function sameMembership(a: MembershipRecord, b: MembershipRecord, refreshesRole = false): boolean {
  return a.userId === b.userId && a.householdId === b.householdId &&
    (refreshesRole || a.role === b.role) && a.generation === b.generation;
}

function authorizedHome<Home extends Pick<HomeRecord, 'summary'>>(
  state: Pick<HomeAccessState<Home>, 'memberships' | 'homes'>,
  userId: string,
  homeId: string,
  minimum: HouseholdRole,
): {home: Home; role: HouseholdRole; membership: MembershipRecord} {
  const home = state.homes.find((candidate) => candidate.summary.id === homeId);
  if (!home) throw new HttpError(404, 'home_not_found', 'Home not found.');
  const membership = membershipCandidates(
    readOnlyCollection(state, 'memberships'),
    userId,
  ).find(
    (candidate) =>
      candidate.userId === userId &&
      candidate.householdId === home.summary.householdId,
  );
  if (!membership || roleRank(membership.role) < roleRank(minimum)) {
    throw new HttpError(403, 'forbidden', 'This household role is not allowed.');
  }
  return {home, role: membership.role, membership};
}

function requireHomeRole<Home extends Pick<HomeRecord, 'summary'>>(
  state: Pick<HomeAccessState<Home>, 'memberships' | 'homes'>,
  userId: string,
  homeId: string,
  minimum: HouseholdRole,
): Home {
  return authorizedHome(state, userId, homeId, minimum).home;
}

function lifecycleReceipt(summary: HomeSummary): Required<LifecycleReceipt> {
  // Old durable records have a requested mode but no proof from a device.
  return {
    lifecycleStatus: summary.lifecycleStatus ?? 'unconfirmed',
    appliedLifecycle: summary.appliedLifecycle ?? null,
    appliedConfigRevision: summary.appliedConfigRevision ?? null,
    lifecycleError: summary.lifecycleError ?? null,
  };
}

function homeSummaryFor(
  home: Pick<HomeRecord, 'summary' | 'edge'>,
  role: HouseholdRole,
): HomeSummary {
  return {
    ...home.summary,
    ...lifecycleReceipt(home.summary),
    role,
    edgeOnline: effectiveEdge(home.edge).state === 'online',
  };
}

function replaceHome(state: EdgeDraft, home: HomeRecord): void {
  const index = state.homes.findIndex(
    (candidate) => candidate.summary.id === home.summary.id,
  );
  if (index < 0) throw new HttpError(404, 'home_not_found', 'Home not found.');
  state.homes[index] = home;
}

/** Compare at acceptance, after any idempotent replay and inside the write transaction. */
function checkReview(expected: unknown, actual: number, label: 'World revision' | 'Section count'): void {
  if (expected === undefined) return; // Earlier clients do not send review evidence.
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
    throw new HttpError(400, 'invalid_review', label + ' must be a nonnegative integer.');
  }
  if (expected !== actual) {
    throw new HttpError(409, 'revision_conflict', label + ' changed. Refresh the property and review again.');
  }
}

function checkReviewedEdge(expected: unknown, home: HomeRecord): void {
  if (expected === undefined) return;
  if (typeof expected !== 'string' || !expected.trim()) {
    throw new HttpError(400, 'invalid_review', 'Expected a controller ID.');
  }
  if (expected !== home.edge.id) {
    throw new HttpError(409, 'revision_conflict', 'The controller changed. Refresh the property and review again.');
  }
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

function liveSnapshot(
  home: RuntimeHomeRecord,
  role: HouseholdRole = home.summary.role,
): RuntimeSnapshot {
  const edge = effectiveEdge(home.edge);
  const receipt = lifecycleReceipt(home.summary);
  return {
    homeId: home.summary.id,
    ...receipt,
    worldRevision: home.summary.worldRevision,
    configRevision: home.summary.configRevision,
    eventSequence: home.summary.eventSequence,
    lifecycle: home.summary.lifecycle,
    home: {
      ...home.summary,
      ...receipt,
      role,
      edgeOnline: edge.state === 'online',
    },
    edge: {
      ...edge,
      edgeId: edge.id ?? '',
      online: edge.state === 'online',
      lastSeen: edge.lastSeenAt,
    },
    cameras: cameraReports(home),
    occupancy: home.occupancy,
    ...(home.occupancyCorrections?.length && {occupancyCorrections: home.occupancyCorrections}),
    zones: home.zones,
    lights: home.lights,
  };
}

function runtimeSnapshot(home: RuntimeHomeRecord, role: HouseholdRole = home.summary.role): RuntimeSnapshot {
  // The JSON contract also includes the original lightId and reported aliases.
  return {
    ...liveSnapshot(home, role),
    lights: home.lights.map(light => ({...light, lightId: light.id, reported: light.reportedState})),
  };
}

function effectiveEdge(edge: HomeRecord['edge']): HomeRecord['edge'] {
  if (
    (edge.state === 'online' || edge.state === 'degraded') &&
    (!edge.id || !hasActiveEdgeLease({edge}, edge.id))
  ) {
    return {...edge, state: 'offline'};
  }
  return edge;
}

function cameraReports(home: Pick<HomeRecord, 'edge' | 'cameras'>): readonly CameraStatus[] {
  const now = Date.now();
  const leased = home.edge.id && hasActiveEdgeLease(home, home.edge.id, now);
  return home.cameras.map((camera) => {
    const observed = camera.lastHealthAt ? Date.parse(camera.lastHealthAt) : NaN;
    return {
      ...camera,
      lastHealthAt: camera.lastHealthAt ?? null,
      cloudInferenceActive: leased && observed > now - 60_000 && observed <= now + 60_000
        ? camera.cloudInferenceActive ?? null : null,
    };
  });
}

function currentLease(home: Pick<HomeRecord, 'edge'>): boolean {
  return Boolean(home.edge.id && hasActiveEdgeLease(home, home.edge.id));
}

function automationMayBeActive(home: RuntimeHomeRecord): boolean {
  return home.summary.lifecycle === 'active' || home.summary.appliedLifecycle === 'active';
}

function requireCameraMaintenance(home: RuntimeHomeRecord): void {
  if (automationMayBeActive(home)) {
    throw new HttpError(409, 'shadow_required',
      'Pause automation and wait for the controller before changing camera bindings or calibration.');
  }
}

function requireReadyReplacement(home: RuntimeHomeRecord, world: AuthoredWorldConfiguration | null): void {
  if (!automationMayBeActive(home)) return;
  const {blockers} = activationReadiness({...home, worldConfiguration: world}, currentLease(home), true);
  if (blockers.length) {
    throw new HttpError(409, 'activation_not_ready',
      'A replacement world must be ready while automation is active.', {blockers});
  }
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface TelemetryBatch {
  lastSequence: number;
  readonly events: unknown[];
}

// Group only replaceable, typed telemetry. A bad reading must fail on its
// own so it cannot roll back earlier messages waiting for the same commit.
function telemetryBatch(
  envelope: EdgeEnvelope,
  message: Record<string, unknown>,
  homeId: string,
): TelemetryBatch | undefined {
  if (envelope.homeId !== homeId || envelope.payload?.$case !== 'runtimeEvent' ||
      !Array.isArray(message.events) || message.events.length !== 1) return;
  const {kind, payload} = envelope.payload.value;
  if (kind === 'section_occupancy' && payload?.$case === 'occupancy') {
    const reading = recordValue(recordValue(message.events[0])?.payload);
    if (!reading) return;
    try {
      occupancyDetails(reading, payload.value.count, reading.confidence === 'confirmed');
    } catch { return; }
  } else {
    const replaceable = (kind === 'light_runtime' && payload?.$case === 'light') ||
      (kind === 'zone_runtime' && payload?.$case === 'zone') ||
      (kind === 'camera_state' && payload?.$case === 'camera');
    if (!replaceable) return;
  }
  return {lastSequence: envelope.sequence, events: message.events};
}

interface VerifiedLightCandidate {
  readonly entityId: string;
  readonly name: string;
  readonly reportedState: LightRuntimeState['reportedState'];
  readonly connected: boolean;
  readonly observedAt: string;
}

function decodeEdgeAttestation(value: unknown) {
  const attestation = recordValue(value);
  const payload = attestation?.payload;
  const signature = attestation?.signature;
  if (
    typeof payload !== 'string' ||
    payload.length > 5_500 ||
    typeof signature !== 'string' ||
    !/^[A-Za-z0-9_-]+$/u.test(payload) ||
    !/^[A-Za-z0-9_-]+$/u.test(signature)
  ) {
    return {status: 'missing'} as const;
  }
  const payloadBytes = Buffer.from(payload, 'base64url');
  const signatureBytes = Buffer.from(signature, 'base64url');
  if (
    payloadBytes.toString('base64url') !== payload ||
    signatureBytes.length !== 64 ||
    signatureBytes.toString('base64url') !== signature
  ) {
    return {status: 'invalid'} as const;
  }
  return {status: 'decoded', payloadBytes, signatureBytes} as const;
}

function signedByPropertyEdge(
  state: ControlState,
  home: HomeRecord,
  payload: Buffer,
  signature: Buffer,
): boolean {
  const credential = state.edgeCredentials.find(
    (candidate) =>
      candidate.edgeId === home.edge.id &&
      candidate.homeId === home.summary.id &&
      candidate.revokedAt === null,
  );
  try {
    return credential !== undefined &&
      verifySignature(null, payload, createPublicKey(credential.publicKey), signature);
  } catch {
    return false;
  }
}

function edgeAttestationFields(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    return recordValue(fromWire(JSON.parse(bytes.toString('utf8')) as unknown));
  } catch {
    return undefined;
  }
}

function verifiedLightCandidate(
  body: Readonly<Record<string, unknown>>,
  state: ControlState,
  home: HomeRecord,
): VerifiedLightCandidate {
  const attestation = decodeEdgeAttestation(body.candidateAttestation);
  if (attestation.status === 'missing') {
    throw new HttpError(
      400,
      'candidate_attestation_required',
      'Select the light from the active edge Home Assistant picker.',
    );
  }
  if (attestation.status === 'invalid') {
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
  if (!signedByPropertyEdge(state, home, attestation.payloadBytes, attestation.signatureBytes)) {
    throw new HttpError(
      403,
      'invalid_candidate_attestation',
      'The light selection was not signed by the active property edge.',
    );
  }
  const payload = edgeAttestationFields(attestation.payloadBytes);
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
  const attestation = decodeEdgeAttestation(body.releaseAttestation);
  if (attestation.status === 'missing') {
    throw new HttpError(
      400,
      'edge_release_attestation_required',
      'Release the current edge locally before replacing it.',
    );
  }
  if (attestation.status === 'invalid' || !home.edge.id) {
    throw new HttpError(
      400,
      'invalid_edge_release_attestation',
      'The edge release attestation is invalid.',
    );
  }
  if (!signedByPropertyEdge(state, home, attestation.payloadBytes, attestation.signatureBytes)) {
    throw new HttpError(
      403,
      'invalid_edge_release_attestation',
      'The release was not signed by the active property edge.',
    );
  }
  const payload = edgeAttestationFields(attestation.payloadBytes);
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

/** Selection and authored geometry survive a handoff. Sensor and bridge proof do not. */
function uncommissionedHome(home: HomeRecord): HomeRecord {
  return {
    ...home,
    summary: {
      ...home.summary,
      lifecycle: 'shadow',
      lifecycleStatus: 'unconfirmed',
      appliedLifecycle: null,
      appliedConfigRevision: null,
      lifecycleError: null,
    },
    publicationReceipt: null,
    heartbeatReceipts: [],
    localPause: null,
    discoveries: [],
    occupancy: [],
    occupancyCorrections: [],
    zones: [],
    cameras: home.cameras.map((camera) => ({
      homeId: home.summary.id,
      id: camera.id,
      name: camera.name,
      state: 'offline',
      sourceKind: camera.sourceKind,
      profile: camera.profile,
      calibrated: false,
      eyeCalibrated: false,
      reprojectionError: null,
      cloudInferenceEnabled: false,
      cloudInferenceActive: null,
      inferenceFps: camera.inferenceFps,
      lastHealthAt: null,
      lastFrameAt: null,
    })),
    lights: home.lights.map((light) => ({
      ...light,
      connected: false,
      observedAt: null,
      reportedState: 'unknown',
      desiredOn: light.overrideMode !== 'auto' && light.desiredOn,
      lastReason: light.overrideMode === 'auto' ? null : 'manual_override',
    })),
  };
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

function isLightMode(action: string) {
  return action === 'light.mode' || action === 'light.hold';
}

function enqueueEdgeCommand(
  state: EdgeDraft,
  home: HomeRecord,
  action: string,
  payload: unknown,
  idempotencyKey: string = randomUUID(),
  expectedConfigRevision = home.summary.configRevision,
  insertAt?: number,
): void {
  if (!home.edge.id) return;
  const existing = findEdgeCommand(state, home.edge.id, idempotencyKey);
  if (existing) {
    if (existing.homeId !== home.summary.id ||
        existing.command.action !== action ||
        existing.expectedConfigRevision !== expectedConfigRevision ||
        (existing.payloadDigest ?? edgeCommandPayloadDigest(existing.command.payload)) !==
          edgeCommandPayloadDigest(redactSecrets(payload))) {
      throw new HttpError(409, 'idempotency_conflict',
        'This idempotency key already identifies a different edge command.');
    }
    return;
  }
  const createdAt = new Date().toISOString();
  const nextCommand: EdgeCommandRecord = {
    edgeId: home.edge.id,
    homeId: home.summary.id,
    idempotencyKey,
    expectedConfigRevision,
    command: {action, payload: redactSecrets(payload)},
    ...(isLightMode(action) ? {dispatchStarted: false} : {}),
    createdAt,
    completedAt: null,
    result: null,
  };
  if (insertAt === undefined && ((!isLightMode(action) && action !== 'light.resume_all') ||
      !hasPendingEdgeCommand(state, home.edge.id, home.summary.id))) {
    appendEdgeCommand(state, nextCommand);
    return;
  }
  const position = insertAt ?? state.edgeCommands.length;
  if (isLightMode(action) || action === 'light.resume_all') {
    // Rewrite only the detached delivery payload. Receipts and audits retain the actual review.
    const fields = recordValue(nextCommand.command.payload);
    const targets = new Map<string, Record<string, unknown>>();
    if (action === 'light.resume_all' && Array.isArray(fields?.overrides)) {
      for (const entry of fields.overrides) {
        const item = recordValue(entry);
        if (typeof item?.id === 'string') targets.set(item.id, item);
      }
    } else if (typeof fields?.lightId === 'string') targets.set(fields.lightId, fields);
    for (let i = position - 1; i >= 0; --i) {
      const prior = state.edgeCommands[i];
      if (!prior || prior.edgeId !== home.edge.id || prior.homeId !== home.summary.id) continue;
      if (prior.expectedConfigRevision !== expectedConfigRevision || prior.command.action === 'home.sync') break;
      if (!isLightMode(prior.command.action) || prior.completedAt !== null) continue;
      const earlier = recordValue(prior.command.payload);
      if (typeof earlier?.lightId !== 'string') continue;
      const target = targets.get(earlier.lightId);
      if (!target) continue;
      targets.delete(earlier.lightId);
      // Preserve the request identity for retries. A delivered force must still
      // settle before a reversal, even after reconnecting to another coordinator.
      if (prior.dispatchStarted === false) {
        // A withdrawn force never reached the edge. Carry forward the last
        // installed identity even when several replacements were withdrawn.
        if (target.overrideId === earlier.overrideId || action !== 'light.resume_all') {
          target.previousOverrideId = earlier.previousOverrideId ?? null;
        }
        state.edgeCommands[i] = {...prior, completedAt: createdAt, result: {ok: false}};
      }
      if (!targets.size) break;
    }
  }
  if (insertAt === undefined) state.edgeCommands.push(nextCommand);
  else state.edgeCommands.splice(position, 0, nextCommand);
}

/** Remove superseded mode changes, including the lifecycle embedded in full syncs. */
function supersedePendingModes(state: EdgeDraft, home: HomeRecord, activeOnly = false): void {
  const completedAt = new Date().toISOString();
  for (const [index, pending] of state.edgeCommands.entries()) {
    if (pending.homeId !== home.summary.id || pending.edgeId !== home.edge.id ||
        pending.completedAt !== null || (pending.command.action !== 'lifecycle.set' &&
        pending.command.action !== 'home.sync')) continue;
    if (activeOnly && requestedMode(pending) !== 'active') continue;
    state.edgeCommands[index] = {...pending, completedAt, result: {ok: false}};
  }
}

/** A physical pause wins over every unreviewed cloud request from this writer epoch. */
function confirmLocalPause(
  state: EdgeDraft,
  home: HomeRecord,
  revision: unknown,
): HomeRecord {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) ||
      revision <= (home.localPause?.revision ?? 0) || !home.edge.id) return home;
  supersedePendingModes(state, home);
  // If a cloud edit reserved the same revision, move past it before admitting
  // any new activation. The edge also requires this exact local pause token.
  const configRevision = Math.max(home.summary.configRevision + 1, revision);
  const paused: HomeRecord = {
    ...home,
    localPause: {revision, reviewed: false},
    lifecycleRequestedRevision: configRevision,
    summary: {
      ...home.summary,
      lifecycle: 'shadow',
      lifecycleStatus: 'applied',
      lifecycleError: null,
      appliedLifecycle: 'shadow',
      appliedConfigRevision: revision,
      configRevision,
    },
  };
  if (configRevision > revision) {
    enqueueEdgeCommand(state, paused, 'home.sync', homeSyncPayload(paused));
  }
  audit(state, `edge:${home.edge.id}`, 'home.local_pause_confirmed', {revision}, paused);
  return paused;
}

// Do not put an operator's retry key or the controller's diagnostic on a shared stream.
function correctionId(homeId: string, edgeId: string, key: string): string {
  return sha256(JSON.stringify([homeId, edgeId, key]));
}

function settleEdgeCommand(
  state: EdgeDraft,
  home: HomeRecord,
  command: EdgeCommandRecord,
  message: Readonly<Record<string, unknown>>,
): RuntimeEvent | undefined {
  const {action, payload} = command.command;
  const receipt = publicReceipt(command, message);
  const failure = receipt.kind === 'rejected' ? receipt.code : null;
  const actorId = `edge:${command.edgeId}`;
  const index = action === 'camera.calibrate' ? state.edgeCommands.indexOf(command) : -1;
  updatePendingEdgeCommand(state, command, {
    completedAt: new Date().toISOString(),
    result: {ok: !failure},
  });
  if (failure) {
    audit(state, actorId, 'edge.command_rejected', {
      action, code: failure, expectedConfigRevision: command.expectedConfigRevision,
      idempotencyKey: command.idempotencyKey,
    }, home);
  }

  if (action === 'occupancy.reconcile') {
    const id = correctionId(command.homeId, command.edgeId, command.idempotencyKey);
    const history = home.occupancyCorrections ?? [];
    const queued = history.find(item => item.correctionId === id && item.status === 'queued');
    if (queued) {
      const outcome: OccupancyCorrection = {...queued, status: receipt.kind === 'completed'
        ? 'applied' : message.ok === false ? 'rejected' : 'unconfirmed'};
      const changed = eventfulHome(home, 'occupancy.changed', outcome, {
        occupancyCorrections: history.map(item => item === queued ? outcome : item),
      });
      replaceHome(state, changed.home);
      return changed.event;
    }
    // Commands queued before the upgrade have no public correlation ID.
  }

  const revision = commandRevision(command);
  const proof = lifecycleReceipt(home.summary);
  if (action === 'lifecycle.set' || action === 'home.sync') {
    const mode = requestedMode(command);
    const current = mode === home.summary.lifecycle &&
      revision >= (home.lifecycleRequestedRevision ?? 0);
    let update: LifecycleReceipt;
    let rollback = false;
    if (receipt.kind === 'lifecycle') {
      // A late receipt can confirm the previously applied mode while a newer
      // request is waiting. It can never acknowledge that newer request.
      if (revision < (proof.appliedConfigRevision ?? 0)) return;
      update = {
        appliedLifecycle: receipt.lifecycle,
        appliedConfigRevision: receipt.revision,
        ...(current ? {lifecycleStatus: 'applied', lifecycleError: null} : {}),
      };
    } else {
      if (!current) return;
      rollback = mode === 'active';
      update = {
        lifecycleStatus: failure ? 'rejected' : 'unconfirmed',
        lifecycleError: rollback ? 'edge_activation_rejected' : failure,
      };
    }
    const lifecycle = rollback ? 'shadow' : home.summary.lifecycle;
    const summary: HomeSummary = {...home.summary, ...proof, ...update, lifecycle};
    const changed = eventfulHome(
      {...home, summary}, 'config.changed', {lifecycle, ...lifecycleReceipt(summary)},
      {
        ...(rollback ? {lifecycleRequestedRevision: summary.configRevision + 1} : {}),
        ...(receipt.kind === 'lifecycle' && receipt.lifecycle === 'active' &&
            action === 'lifecycle.set' && home.localPause &&
            recordValue(payload)?.acknowledgedLocalPauseRevision === home.localPause.revision
          ? {localPause: {...home.localPause, reviewed: true}} : {}),
      },
      {config: rollback},
    );
    replaceHome(state, changed.home);
    if (rollback) {
      // An earlier failed catalog edit may already have queued a repair sync
      // containing this Active request. It cannot re-arm a rejected property.
      supersedePendingModes(state, home, true);
      audit(state, actorId, 'home.activation_rolled_back',
        {idempotencyKey: command.idempotencyKey}, changed.home);
    }
    // A failed recovery sync is left visibly rejected. Reconnect or an explicit
    // operator request can retry it without an unbounded immediate retry loop.
    if (rollback || (failure && action === 'lifecycle.set')) {
      enqueueEdgeCommand(state, changed.home, 'home.sync', homeSyncPayload(changed.home),
        `lifecycle-safety-sync:${sha256(command.idempotencyKey)}`);
    }
    return changed.event;
  }

  const revisionConfirmed = (receipt.kind === 'configured' || receipt.kind === 'calibration') &&
    proof.appliedLifecycle !== null && receipt.revision > (proof.appliedConfigRevision ?? 0);
  const confirmed = revisionConfirmed
    ? {...home, summary: {...home.summary, appliedConfigRevision: revision}} : home;
  if (action === 'camera.calibrate') {
    const cameraId = recordValue(payload)?.cameraId;
    const superseded = state.edgeCommands.slice(index + 1).some((later) =>
      later.homeId === command.homeId && later.edgeId === command.edgeId &&
      later.command.action === action && recordValue(later.command.payload)?.cameraId === cameraId);
    const rebound = state.edgeCommands.slice(index + 1).some((later) =>
      later.homeId === command.homeId && later.edgeId === command.edgeId &&
      later.command.action === 'camera.remove' && recordValue(later.command.payload)?.cameraId === cameraId);
    const cameras = home.cameras.map((camera): CameraStatus => {
      if (rebound || camera.id !== cameraId) return camera;
      return {
        ...camera,
        ...(receipt.kind === 'calibration'
          ? {calibrated: true, eyeCalibrated: receipt.eyeCalibrated,
            ...(camera.healthIssue === 'calibration_missing' ? {healthIssue: null} : {}),
            reprojectionError: receipt.reprojectionError ?? camera.reprojectionError}
          : {}),
        calibrationStatus: superseded ? 'queued' : failure ? 'rejected' : 'applied',
        calibrationError: failure === 'edge_command_failed' ? 'calibration_rejected' : failure,
      };
    });
    const changed = eventfulHome(confirmed, 'camera.changed',
      {cameraId, calibrationRejected: Boolean(failure), configRevision: revision}, {cameras});
    replaceHome(state, changed.home);
    if (failure) {
      // Consume only the failed revision, ahead of dependent commands. A full
      // catalog sync here could apply later requests before their validation.
      const rejectedDigest = createHash('sha256').update(command.idempotencyKey).digest('hex');
      enqueueEdgeCommand(state, changed.home, 'config.reconcile', {
        configRevision: revision, reason: 'calibration_rejected', rejectedCommandKey: command.idempotencyKey,
      }, `config-reconcile:${rejectedDigest}`, command.expectedConfigRevision, index + 1);
    }
    return changed.event;
  }

  if (failure && (action === 'config.reconcile' || action === 'camera.cloud_inference' ||
      action === 'camera.remove' || action === 'light.assign' ||
      action === 'light.classify' || action === 'light.wall_switch' || action === 'light.add')) {
    enqueueEdgeCommand(state, home, 'home.sync', homeSyncPayload(home),
      `config-repair:${sha256(command.idempotencyKey)}`);
  }
  if (!failure && !revisionConfirmed) return;
  const changed = eventfulHome(confirmed, 'config.changed',
    {action, commandFailed: Boolean(failure), ...lifecycleReceipt(confirmed.summary)}, {});
  replaceHome(state, changed.home);
  return changed.event;
}

function audit(
  state: EdgeDraft,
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
  appendAudit(state, record, AUDIT_HISTORY_LIMIT);
}

function enrollmentDetails(email: string) {
  const totpSecret = createTotpSecret();
  return {
    totpSecret,
    otpauthUri: `otpauth://totp/LumenSight:${encodeURIComponent(email)}?secret=${totpSecret}&issuer=LumenSight`,
    recoveryCodes: createRecoveryCodes(),
  };
}

function consumeSecondFactor(
  state: ControlState,
  user: UserRecord,
  code: string,
  signingSecret: string,
): void {
  const recoveryHash = sha256(code);
  const recovery = user.recoveryCodeHashes.includes(recoveryHash);
  if (!verifyTotp(openSecret(user.totpSecretCiphertext, signingSecret), code) && !recovery) {
    throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
  }
  if (recovery) {
    state.users[state.users.findIndex((candidate) => candidate.id === user.id)] = {
      ...user,
      recoveryCodeHashes: user.recoveryCodeHashes.filter((hash) => hash !== recoveryHash),
    };
  }
}

function issueSession(
  state: ControlState,
  userId: string,
  signingSecret: string,
  client: SessionClient,
): AuthTokens {
  const {session, tokens} = prepareSession(state, userId, signingSecret, client);
  state.refreshSessions.push(session);
  return tokens;
}

function prepareSession(state: ControlState, userId: string, signingSecret: string, client: SessionClient) {
  const user = state.users.find((candidate) => candidate.id === userId);
  if (!user || user.disabled || !user.totpVerified) {
    throw new HttpError(401, 'account_disabled', 'The account is unavailable.');
  }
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
  return {session, tokens: issued.tokens};
}

function approveDevice(state: ControlState, userId: string, userCode: string) {
  const index = state.deviceAuthorizations.findIndex(authorization =>
    authorization.userCode === userCode && authorization.consumedAt === null &&
    Date.parse(authorization.expiresAt) > Date.now());
  const record = state.deviceAuthorizations[index];
  if (!record) throw new HttpError(404, 'device_code_not_found', 'Device code is invalid or expired.');
  if (record.userId !== null && record.userId !== userId) {
    throw new HttpError(409, 'device_already_approved', 'Device code is already approved.');
  }
  state.deviceAuthorizations[index] = {...record, userId};
  return {approved: true};
}

function currentUser(
  state: Pick<ControlState, 'users' | 'memberships' | 'households'>,
  userId: string,
): CurrentUser {
  const user = userCandidates(state.users, userId).find(candidate => candidate.id === userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'User not found.');
  return {
    id: user.id,
    email: user.email,
    memberships: membershipCandidates(state.memberships, user.id)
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

async function idempotentMutation<T, Authorization>(
  request: FastifyRequest,
  repository: ControlRepository,
  signingSecret: string,
  scope: string,
  authorize: (state: ControlState, actor: AuthenticatedActor) => Authorization,
  operation: (
    state: ControlState,
    actor: AuthenticatedActor,
    authorization: Authorization,
  ) => MutationOutcome<T> | Promise<MutationOutcome<T>>,
  prepare?: () => Promise<void>,
): Promise<MutationOutcome<T> & {readonly replayed: boolean}> {
  const property = recordValue(request.params)?.homeId;
  const homeId = typeof property === 'string' ? property : undefined;
  const key = requireIdempotencyKey(request);
  const requestHash = sha256(JSON.stringify(request.body ?? null));
  if (prepare || repository.hasIdempotency(scope, key)) {
    const replay = repository.project(homeId, (state) => {
      const actor = actorFor(request, state, signingSecret);
      authorize(state, actor);
      const existing = findReceipt(state, actor.userId, scope, key);
      if (existing && existing.requestHash !== requestHash) {
        throw new HttpError(409, 'idempotency_conflict',
          'This idempotency key was used with a different request.');
      }
      return existing;
    });
    // Only immutable external preparation belongs here. The writer below checks
    // current authority and request identity again before publishing any state.
    if (replay) return {statusCode: replay.statusCode,
      data: openIdempotencyResponse<T>(replay.response, signingSecret),
      ...(replay.event ? {event: replay.event} : {}), replayed: true};
    await prepare?.();
  }
  return repository.mutateCommand(homeId, async (state) => {
    const actor = actorFor(request, state, signingSecret);
    const authorization = authorize(state, actor);
    const existing = findReceipt(state, actor.userId, scope, key);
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
        ...(existing.event ? {event: existing.event} : {}),
        replayed: true,
      };
    }
    const result = await operation(state, actor, authorization);
    appendReceipt(state, {
      userId: actor.userId,
      scope,
      key,
      requestHash,
      statusCode: result.statusCode,
      response: sealIdempotencyResponse(result.data, signingSecret),
      ...(result.event ? {event: result.event} : {}),
      createdAt: new Date().toISOString(),
    }, IDEMPOTENCY_HISTORY_LIMIT);
    return {...result, replayed: false};
  });
}

async function idempotentEdgeMutation<T>(
  request: FastifyRequest,
  repository: ControlRepository,
  edgeId: string,
  scope: string,
  operation: (
    state: EdgeDraft,
    home: HomeRecord,
  ) => MutationOutcome<T> | Promise<MutationOutcome<T>>,
  options: {
    readonly requireActiveLease?: boolean;
    readonly prepare?: () => Promise<void>;
    readonly receipt?: 'publication' | 'heartbeat';
    readonly requestHash?: string;
  } = {},
): Promise<MutationOutcome<T> & {readonly replayed: boolean}> {
  const key = requireIdempotencyKey(request);
  const requestHash = options.requestHash ?? sha256(JSON.stringify(request.body ?? null));
  const current = edgeHomeFor(request, repository.edgeAccess(edgeId), edgeId);
  if (options.requireActiveLease !== false) requireActiveEdgeLease(current, edgeId);
  const replay = repository.edgeReceipt(edgeId, scope, key);
  if (replay && replay.requestHash !== requestHash) {
    throw new HttpError(409, 'idempotency_conflict',
      'This idempotency key was used with a different request.');
  }
  if (replay) return {statusCode: replay.statusCode, data: replay.response as T,
    ...(replay.event ? {event: replay.event} : {}), replayed: true};
  if (options.prepare) await options.prepare();
  return repository.mutateEdge(edgeId, async (state) => {
    const authenticatedHome = edgeHomeFor(request, state, edgeId);
    const home =
      options.requireActiveLease === false
        ? authenticatedHome
        : requireActiveEdgeLease(authenticatedHome, edgeId);
    const actorId = `edge:${edgeId}`;
    const existing = findEdgeReceipt(state, home, edgeId, scope, key);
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
        ...(existing.event ? {event: existing.event} : {}),
        replayed: true,
      };
    }
    const result = await operation(state, home);
    const receipt: IdempotencyRecord = {
      userId: actorId,
      scope,
      key,
      requestHash,
      statusCode: result.statusCode,
      response: result.data,
      ...(result.event ? {event: result.event} : {}),
      createdAt: new Date().toISOString(),
    };
    if (options.receipt) {
      const updated = state.homes.find((value) => value.summary.id === home.summary.id);
      if (!updated) throw new Error('The edge home was removed during its mutation.');
      if (options.receipt === 'heartbeat') {
        // High-frequency lease renewals cannot evict user or publication receipts.
        replaceHome(state, {...updated,
          heartbeatReceipts: [...(updated.heartbeatReceipts ?? []), receipt].slice(-16)});
      } else {
        replaceHome(state, {...updated, publicationReceipt: receipt});
      }
    }
    if (options.receipt !== 'heartbeat') {
      appendReceipt(state, receipt, IDEMPOTENCY_HISTORY_LIMIT);
    }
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

export async function createControlPlane(
  options: CreateControlPlaneOptions = {},
): Promise<FastifyInstance> {
  const config = options.config ?? loadServerConfig();
  const passwords = options.passwords ?? new PasswordWork();
  assertDependencyConfiguration(config);
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: config.trustedProxies ?? false,
    bodyLimit: 1024 * 1024,
    genReqId: () => randomUUID(),
  });
  const dependencyErrors = {
    onError: () => app.log.error('A dependency connection failed; check readiness.'),
  };
  const repository =
    options.repository ??
    new ControlRepository(
      config.databaseUrl
        ? new PostgresStatePersistence(config.databaseUrl, {
          ...dependencyErrors, environment: config.environment,
        })
        : new MemoryStatePersistence(),
    );
  const eventBus =
    options.eventBus ??
    (config.redisUrl
      ? new RedisEventBus(config.redisUrl, dependencyErrors)
      : new MemoryEventBus());
  const snapshots =
    options.snapshots ??
    (config.s3 ? new S3SnapshotStore(config.s3) : new MemorySnapshotStore());
  const rateLimiter =
    options.rateLimiter ??
    (config.redisUrl
      ? new RedisRateLimiter(config.redisUrl, dependencyErrors)
      : new MemoryRateLimiter());
  const dependencies = [repository, eventBus, snapshots, rateLimiter];
  let startupFailed = false;
  let startupTimeout: NodeJS.Timeout | undefined;
  const initialization = Promise.all(dependencies.map(async (dependency) => {
    await dependency.initialize();
    // An initializer that finishes after cancellation must release anything it
    // opened after the first cleanup pass.
    if (startupFailed) await dependency.close();
  }));
  try {
    await Promise.race([
      initialization,
      new Promise<never>((_resolve, reject) => {
        startupTimeout = setTimeout(() => reject(new Error('Dependency startup timed out.')), 15_000);
      }),
    ]);
  } catch (error) {
    startupFailed = true;
    await Promise.allSettled([
      ...dependencies.map((dependency) => dependency.close()), app.close(),
    ]);
    throw error;
  } finally {
    clearTimeout(startupTimeout);
  }
  await app.register(websocket, {
    options: {maxPayload: EDGE_MESSAGE_BYTES},
  });
  // Closing a session must also stop an already connected live view. Never
  // disconnect sockets until the corresponding storage transaction commits.
  const sessionSockets = new Map<string, Set<WebSocket>>();
  function trackSession(id: string, socket: WebSocket, grant: MembershipRecord): void {
    if (socket.readyState !== socket.OPEN) return;
    const sockets = sessionSockets.get(id) ?? new Set<WebSocket>();
    sockets.add(socket);
    sessionSockets.set(id, sockets);
    viewing.set(socket, grant);
    socket.once('close', () => {
      viewing.delete(socket);
      sockets.delete(socket);
      if (!sockets.size) sessionSockets.delete(id);
    });
  }
  function disconnectSession(id: string): void {
    for (const socket of sessionSockets.get(id) ?? []) socket.close(4401, 'signed out');
  }

  // A grant is specific to a household and one uninterrupted membership. The same
  // account can keep another property's room open after losing this one.
  const viewing = new Map<WebSocket, MembershipRecord>();
  function recheckViewers(): void {
    if (!viewing.size) return;
    repository.projectReadOnly(undefined, state => {
      for (const [socket, grant] of viewing) {
        const current = membershipCandidates(state.memberships, grant.userId).find(m =>
          m.userId === grant.userId && m.householdId === grant.householdId);
        if ((!current || !sameMembership(current, grant)) && socket.readyState === socket.OPEN)
          socket.close(4403, 'property access changed');
      }
    });
  }
  const refreshViewers = new CoalescedWork(async () => {
    if (!viewing.size) return;
    try {
      await repository.refresh();
      recheckViewers();
    } catch {
      for (const socket of viewing.keys()) socket.close(4403, 'check property access');
    }
  });
  function accessChanged(): void {
    recheckViewers();
    // A lost notification must never turn a committed change into a failed write.
    void eventBus.publishAccessChange().catch(() => app.log.warn('Could not notify other live subscriptions.'));
  }

  const edgeSockets = new Map<string, WebSocket>();
  const readyByHome = new Map<string, string>();
  const joiningByHome = new Map<string, {edgeId: string; latest: number}>();
  const pendingHomes = new Set<string>();
  const forgetReady = (homeId: string, edgeId: string) => {
    // A previous connection may close after the property has a new writer.
    if (joiningByHome.get(homeId)?.edgeId === edgeId) joiningByHome.delete(homeId);
    if (readyByHome.get(homeId) !== edgeId) return;
    readyByHome.delete(homeId);
    pendingHomes.delete(homeId);
  };
  const retireWriter = (homeId: string, edgeId: string) => {
    const socket = edgeSockets.get(edgeId);
    edgeSockets.delete(edgeId);
    forgetReady(homeId, edgeId);
    socket?.close(4403, 'edge lease released');
  };
  const dispatchedCommand = new WeakMap<WebSocket, string>();
  const preparingMode = new Set<string>();
  const sendEdgeMessage = (
    socket: WebSocket,
    edgeId: string,
    value: unknown,
  ): void => {
    if (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL) {
      sendSocketPayload(socket, encodeEdgeServerControl(value, edgeId), {binary: true});
    } else {
      sendSocketPayload(socket, JSON.stringify(toWire(value)));
    }
  };
  const flushHomeCommands = (homeIds: readonly string[]) => {
    const requested = new Map<string, string>();
    const sent = new Map<string, string>();
    for (const homeId of homeIds) {
      const edgeId = readyByHome.get(homeId);
      if (!edgeId) continue;
      requested.set(edgeId, homeId);
      const socket = edgeSockets.get(edgeId);
      const key = socket && dispatchedCommand.get(socket);
      if (key !== undefined) sent.set(edgeId, key);
    }
    if (!requested.size) return;
    const snapshots = repository.edgeDispatch([...requested.keys()], 1, sent);
    for (const [edgeId, homeId] of requested) {
      const socket = edgeSockets.get(edgeId);
      if (!socket || socket.readyState !== socket.OPEN) continue;
      const snapshot = snapshots.get(edgeId);
      if (snapshot?.homeId !== homeId) {
        forgetReady(homeId, edgeId);
        continue;
      }
      // A still-authenticated connection can renew its lease via heartbeat.
      if (!hasActiveEdgeLease(snapshot, edgeId) || snapshot.awaitingReceipt) continue;
      // Commands consume configuration revisions in order. Awaiting the first
      // receipt also lets a rejected revision be repaired before the next edit.
      const command = snapshot.commands[0];
      if (!command) {
        dispatchedCommand.delete(socket);
        continue;
      }
      if (command.dispatchStarted === false) {
        if (preparingMode.has(edgeId)) continue;
        preparingMode.add(edgeId);
        // Serialize the first send with withdrawals on every coordinator. A
        // socket-local flag cannot distinguish an unsent request after restart.
        void repository.mutateEdge(edgeId, state => {
          const home = state.homes[0];
          if (!home || !hasActiveEdgeLease(home, edgeId) || edgeSockets.get(edgeId) !== socket ||
              socket.readyState !== socket.OPEN || readyByHome.get(homeId) !== edgeId) return;
          const head = firstPendingEdgeCommand(state, edgeId, homeId);
          if (head?.idempotencyKey === command.idempotencyKey && head.dispatchStarted === false) {
            updatePendingEdgeCommand(state, head, {dispatchStarted: true});
          }
        }).then(() => {
          preparingMode.delete(edgeId);
          flushHomeCommands([homeId]);
        }).catch((error: unknown) => {
          preparingMode.delete(edgeId);
          app.log.error({err: error}, 'could not reserve light command');
          if (edgeSockets.get(edgeId) === socket) socket.close(1011, 'Retry pending commands.');
        });
        continue;
      }
      sendEdgeMessage(socket, edgeId, {
        type: 'command',
        homeId: command.homeId,
        idempotencyKey: command.idempotencyKey,
        expectedConfigRevision: command.expectedConfigRevision,
        command: command.command,
      });
      if (socket.readyState === socket.OPEN) dispatchedCommand.set(socket, command.idempotencyKey);
    }
  };
  const commandDispatch = new CoalescedWork(async () => {
    if (!pendingHomes.size) return;
    const homes = [...pendingHomes];
    pendingHomes.clear();
    try {
      await repository.refresh();
      flushHomeCommands(homes);
    } catch (error: unknown) {
      // Retry on the next notification without spinning during a storage outage.
      for (const homeId of homes) if (readyByHome.has(homeId)) pendingHomes.add(homeId);
      app.log.error({err: error}, 'edge command dispatch failed');
    }
  });
  const stopCommandDispatch = await eventBus.subscribe(event => {
    // Ordinary observations never queue commands. A confirmed local pause
    // is handled on the reporting connection after its transaction commits.
    if (event.kind === 'snapshot') return;
    const joining = joiningByHome.get(event.homeId);
    if (joining) joining.latest = Math.max(joining.latest, event.sequence);
    if (!readyByHome.has(event.homeId)) return;
    pendingHomes.add(event.homeId);
    commandDispatch.request();
  });
  const stopAccessChecks = eventBus.onAccessChange(reason => {
    refreshViewers.request();
    // A subscriber outage can also hide a pending command on another replica.
    if (reason === 'reconnected') {
      for (const joining of joiningByHome.values()) joining.latest = Infinity;
      for (const homeId of readyByHome.keys()) pendingHomes.add(homeId);
      if (pendingHomes.size) commandDispatch.request();
    }
  });
  const attachEdgeSocket = (
    socket: WebSocket,
    request: FastifyRequest,
    edgeId: string,
  ): void => {
    let boundHomeId: string;
    try {
      boundHomeId = edgeHomeFor(request, repository.edgeAccess(edgeId), edgeId).summary.id;
    } catch {
      socket.close(4403, 'forbidden');
      return;
    }
    // A release on another replica can overtake publication of the old
    // writer's hello. Only the authenticated replacement may finish joining.
    for (const prior of [joiningByHome.get(boundHomeId)?.edgeId, readyByHome.get(boundHomeId)]) {
      if (prior && prior !== edgeId) retireWriter(boundHomeId, prior);
    }
    const previous = edgeSockets.get(edgeId);
    edgeSockets.set(edgeId, socket);
    forgetReady(boundHomeId, edgeId);
    joiningByHome.set(boundHomeId, {edgeId, latest: 0});
    previous?.close(4000, 'connection replaced');
    const isCurrentConnection = () => edgeSockets.get(edgeId) === socket;
    let receivedHello = false;
    let sequenceReset: {homeId: string; reportedSequence: number; previousSequence: number} | undefined;
    const requireCurrentConnection = () => {
      if (!isCurrentConnection()) {
        throw new HttpError(409, 'connection_replaced', 'Reconnect using the current edge connection.');
      }
    };
    const messageQueue = new SocketWorkQueue(
      () => socket.close(1013, 'update backlog; reconnect and replay'),
      () => sendError('edge_processing_failed', 'The edge update could not be applied.', {retryable: true}),
    );
    const send = (value: unknown) => {
      if (isCurrentConnection() && socket.readyState === socket.OPEN) {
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
    const assembler = new EdgeSnapshotAssembler(boundHomeId, edgeId, () =>
      sendError('snapshot_timeout', 'Snapshot transfer expired.', {retryable: true}));
    let snapshotInFlight = false;
    const handle = async (message: Record<string, unknown>, snapshotDigest?: string) => {
      if (message.type === 'edge_hello') {
        if (message.edgeId !== edgeId || message.protocolVersion !== 2) {
          sendError('invalid_hello', 'Edge identity or protocol version is invalid.');
          socket.close(4403, 'invalid edge hello');
          return;
        }
        const reported = (Array.isArray(message.homes) ? message.homes : [])
          .map(recordValue)
          .find((value) => value?.homeId === boundHomeId);
        const connected = await repository.mutateEdge(edgeId, (state) => {
          requireCurrentConnection();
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
          const validRevision = (value: unknown): value is number =>
            typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
          const configRevision = reported?.configRevision;
          const worldRevision = reported?.worldRevision;
          // A rejected sync is retried once per connection. Preserve the order
          // of durable edits and never overwrite an outbox with newer revisions.
          const needsSync = home.summary.lifecycleStatus === 'rejected' ||
            (validRevision(configRevision) && configRevision < home.summary.configRevision) ||
            (validRevision(worldRevision) && worldRevision < home.summary.worldRevision);
          const ahead = validRevision(configRevision) && configRevision > home.summary.configRevision;
          if (!receivedHello && needsSync && !ahead &&
              !hasPendingEdgeCommand(state, edgeId, boundHomeId)) {
            enqueueEdgeCommand(state, changed.home, 'home.sync', homeSyncPayload(changed.home));
          }
          replaceHome(state, changed.home);
          return {home: changed.home, sequence, event: changed.event, ahead};
        });
        await eventBus.publish(connected.event);
        if (!isCurrentConnection() || socket.readyState !== socket.OPEN) return;
        const joining = joiningByHome.get(boundHomeId);
        if ((receivedHello ? readyByHome.get(boundHomeId) : joining?.edgeId) !== edgeId) return;
        const reportedSequence = reported?.eventSequence;
        const resettingSequence = !receivedHello &&
          typeof reportedSequence === 'number' &&
          Number.isSafeInteger(reportedSequence) && reportedSequence >= 0 &&
          reportedSequence < connected.sequence;
        if (resettingSequence) {
          sequenceReset = {homeId: connected.home.summary.id,
            reportedSequence, previousSequence: connected.sequence};
        }
        receivedHello = true;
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
        if (joining?.edgeId === edgeId) joiningByHome.delete(boundHomeId);
        readyByHome.set(boundHomeId, edgeId);
        if (resettingSequence || (connected.ahead && reportedSequence === connected.sequence)) {
          send({
            type: 'resync_required',
            homeId: connected.home.summary.id,
            expectedSequence: connected.sequence + 1,
            worldRevision: connected.home.summary.worldRevision,
            configRevision: connected.home.summary.configRevision,
            reason: resettingSequence ? 'edge_sequence_reset' : 'configuration_ahead',
          });
        }
        // The hello commit already includes its own online notification.
        // Only a newer event or a subscription gap requires another read.
        if (joining && joining.latest > connected.event.sequence) {
          pendingHomes.add(boundHomeId);
          commandDispatch.request();
        } else flushHomeCommands([boundHomeId]);
        return;
      }
      if (message.type === 'runtime_events') {
        const values = Array.isArray(message.events) ? message.events : [];
        const outcome = await repository.mutateEdge(edgeId, (state) => {
          requireCurrentConnection();
          const original = activeEdgeHomeFor(request, state, edgeId);
          const sequenceIndex = state.edgeSequences.findIndex(
            (candidate) =>
              candidate.edgeId === edgeId &&
              candidate.homeId === original.summary.id,
          );
          let lastSequence =
            state.edgeSequences[sequenceIndex]?.lastSequence ?? 0;
          let telemetry: EdgeTelemetry | undefined;
          let working = original;
          const acknowledged: number[] = [];
          let accepted = 0;
          let resyncExpected: number | undefined;
          for (const rawEvent of values) {
            const edgeEvent = recordValue(rawEvent);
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
            telemetry ??= new EdgeTelemetry(original);
            telemetry.observe(kind, edgeEvent.payload);
            const lifecycle = kind === 'home_lifecycle' ? recordValue(edgeEvent.payload) : undefined;
            if (lifecycle?.origin === 'local' && lifecycle.lifecycle === 'shadow') {
              working = confirmLocalPause(state, working, lifecycle.configRevision);
            }
            lastSequence = sequence;
            acknowledged.push(outboxId);
            accepted += 1;
          }
          let event: RuntimeEvent | undefined;
          if (telemetry) {
            const sequenceRecord = {edgeId, homeId: original.summary.id, lastSequence};
            if (sequenceIndex >= 0) state.edgeSequences[sequenceIndex] = sequenceRecord;
            else state.edgeSequences.push(sequenceRecord);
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
                ...telemetry.catalog(),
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
            paused: working.localPause !== original.localPause,
            resyncExpected,
          };
        });
        if (outcome.acknowledged.length > 0) {
          send({type: 'outbox_ack', outboxIds: outcome.acknowledged});
        }
        if (outcome.event) await eventBus.publish(outcome.event);
        if (outcome.paused) flushHomeCommands([boundHomeId]);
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
        const snapshot = recordValue(message.snapshot);
        if (
          typeof homeId !== 'string' ||
          typeof sequence !== 'number' ||
          !Number.isSafeInteger(sequence) ||
          sequence < 0 ||
          !snapshot
        ) {
          sendError('invalid_snapshot', 'Runtime snapshot is invalid.');
          return;
        }
        const outcome = await repository.mutateEdge(edgeId, (state) => {
          requireCurrentConnection();
          const original = activeEdgeHomeFor(request, state, edgeId);
          if (original.summary.id !== homeId) {
            throw new HttpError(403, 'wrong_home', 'Snapshot is scoped incorrectly.');
          }
          const sequenceIndex = state.edgeSequences.findIndex(
            (candidate) => candidate.edgeId === edgeId && candidate.homeId === homeId,
          );
          const lastSequence = state.edgeSequences[sequenceIndex]?.lastSequence ?? 0;
          // A replaced local database can restart its sequence only once per
          // handshake. Delayed ordinary snapshots must never rewind live state.
          const resetsSequence = sequenceReset?.homeId === homeId &&
            sequenceReset.previousSequence === lastSequence &&
            sequence >= sequenceReset.reportedSequence;
          if (sequence < lastSequence && !resetsSequence) {
            return {event: undefined, sequence: lastSequence};
          }
          if (snapshotDigest && sequence === lastSequence &&
              state.edgeSequences[sequenceIndex]?.snapshotDigest === snapshotDigest) {
            return {event: undefined, sequence};
          }
          const catalog = new EdgeTelemetry(original).replace(snapshot);
          const current = snapshot.lifecycleStatus === 'local_pause' && snapshot.appliedLifecycle === 'shadow'
            ? confirmLocalPause(state, original, snapshot.appliedConfigRevision) : original;
          const record = {edgeId, homeId, lastSequence: sequence,
            ...(snapshotDigest ? {snapshotDigest} : {})};
          if (sequenceIndex >= 0) state.edgeSequences[sequenceIndex] = record;
          else state.edgeSequences.push(record);
          const now = new Date().toISOString();
          const changed = eventfulHome(
            current,
            'snapshot',
            {source: 'edge_resync'},
            {
              edge: {
                ...original.edge,
                state: 'online',
                lastSeenAt: now,
                leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
              ...catalog,
            },
          );
          replaceHome(state, changed.home);
          return {...changed, sequence, paused: current !== original};
        });
        if (outcome.event) {
          sequenceReset = undefined;
          await eventBus.publish(outcome.event);
        }
        send({type: 'runtime_snapshot_ack', homeId, eventSequence: outcome.sequence});
        if (outcome.event && outcome.paused) flushHomeCommands([boundHomeId]);
        return;
      }
      if (message.type === 'command_result') {
        const idempotencyKey = message.idempotencyKey;
        if (typeof idempotencyKey !== 'string' || message.homeId !== boundHomeId ||
            typeof message.ok !== 'boolean') {
          sendError('invalid_command_result', 'Command result metadata is missing or scoped incorrectly.');
          return;
        }
        const commandOutcome = await repository.mutateEdge(edgeId, (state) => {
          requireCurrentConnection();
          const home = activeEdgeHomeFor(request, state, edgeId);
          const command = findEdgeCommand(state, edgeId, idempotencyKey);
          if (!command || command.completedAt !== null) return {event: undefined};
          if (command.command.action !== 'camera.discover') {
            if (dispatchedCommand.get(socket) !== idempotencyKey) {
              throw new HttpError(409, 'unexpected_command_result', 'Command is not in flight.');
            }
            return {event: settleEdgeCommand(state, home, command, message)};
          }
          const index = state.edgeCommands.indexOf(command);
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
          // Discovery does not advance config revision. Distinct requests
          // may finish out of order, so only the latest owns visible results.
          const superseded = state.edgeCommands.slice(index + 1).some(
            (candidate) => candidate.homeId === command.homeId &&
              candidate.command.action === 'camera.discover',
          );
          if (superseded) return {event: undefined};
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
        });
        if (commandOutcome.event) await eventBus.publish(commandOutcome.event);
        flushHomeCommands([boundHomeId]);
        return;
      }
      sendError('unsupported_message', 'Edge message type is not supported.');
    };
    let queued: TelemetryBatch | undefined;
    socket.on('message', (raw, isBinary) => {
      if (!isCurrentConnection() || socket.readyState !== socket.OPEN) return;
      // Any intervening message, even a partial snapshot, ends a batch.
      const pending = queued;
      queued = undefined;
      if (isBinary !== (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL)) {
        sendError('invalid_message', 'Edge message encoding does not match the negotiated protocol.');
        return;
      }
      let message: Record<string, unknown>;
      let digest: string | undefined;
      try {
        if (isBinary) {
          const bytes = Array.isArray(raw) ? Buffer.concat(raw)
            : raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
          const envelope = EdgeEnvelope.decode(bytes);
          if (envelope.payload?.$case === 'snapshotChunk') {
            if (snapshotInFlight) throw new Error('A snapshot is already pending.');
            digest = envelope.payload.value.contentSha256;
          }
          // Assemble synchronously before enqueueing. A valid 8 MiB transfer
          // can span more frames than the 64-entry operation queue permits.
          const complete = assembler.accept(envelope);
          if (!complete) return;
          message = edgeEnvelopeToControlMessage(complete, edgeId);
          const reading = telemetryBatch(complete, message, boundHomeId);
          if (reading && pending && pending.lastSequence + 1 === reading.lastSequence) {
            pending.events.push(reading.events[0]);
            pending.lastSequence = reading.lastSequence;
            queued = pending;
          } else {
            queued = reading;
          }
        } else {
          const decoded = recordValue(fromWire(JSON.parse(raw.toString()) as unknown));
          if (!decoded) throw new Error('Expected an edge message.');
          message = decoded;
        }
      } catch {
        assembler.clear();
        sendError('invalid_message', 'Edge control message is invalid.');
        return;
      }
      if (digest) snapshotInFlight = true;
      const batch = queued;
      messageQueue.enqueue(async () => {
        if (queued === batch) queued = undefined;
        try {
          if (isCurrentConnection() && socket.readyState === socket.OPEN) await handle(message, digest);
        } finally {
          if (digest) snapshotInFlight = false;
        }
      }, batch);
    });
    socket.on('close', () => {
      queued = undefined;
      assembler.clear();
      messageQueue.stop();
      if (edgeSockets.get(edgeId) === socket) {
        edgeSockets.delete(edgeId);
        forgetReady(boundHomeId, edgeId);
      }
    });
    scheduleSocketReconnect(socket);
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
  // Fastify passes JSON objects here before encoding. Strings, buffers and
  // streams bypass this hook, and OpenAPI must retain its schema keys.
  app.addHook('preSerialization', async (request, _reply, payload) =>
    request.url.startsWith(`${API_PREFIX}/openapi.json`) ? payload : toWireJson(payload));
  app.setErrorHandler((error, request, reply) => {
    const known = error instanceof HttpError;
    const reportedStatus = error instanceof Error && 'statusCode' in error
      ? error.statusCode : undefined;
    const clientStatus = typeof reportedStatus === 'number' &&
      Number.isInteger(reportedStatus) && reportedStatus >= 400 && reportedStatus < 500
      ? reportedStatus : undefined;
    const clientError = clientStatus !== undefined;
    const statusCode = known ? error.statusCode : clientStatus ?? 500;
    const code = known ? error.code : clientError ? 'invalid_request' : 'internal_error';
    const message = known ? error.message : clientError
      ? 'The request could not be accepted.' : 'An unexpected error occurred.';
    if (!known && !clientError) request.log.error({err: error}, 'request failed');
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
    return devicePage(`${config.publicUrl.replace(/\/$/u, '')}${API_PREFIX}/auth/device/authorize`);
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
      const credentialHash = typeof edgeCredential === 'string' ? sha256(edgeCredential) : undefined;
      const authorized =
        typeof edgeCredential === 'string' &&
        repository.project(homeId, (state) => {
          const credential = state.edgeCredentials.find(
            (candidate) =>
              candidate.edgeId === edgeId &&
              candidate.homeId === homeId &&
              candidate.credentialHash === credentialHash &&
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
    const password = stringField(body, 'password', {min: 12, trim: false})!;
    const householdName = stringField(body, 'householdName')!;
    if (repository.userByEmail(email)) {
      throw new HttpError(409, 'email_exists', 'This email is already in use.');
    }
    const passwordHash = await passwords.hash(password);
    const result = await repository.mutateCommand(undefined, (state) => {
      if (state.users.some((user) => user.email === email)) {
        throw new HttpError(409, 'email_exists', 'This email is already in use.');
      }
      const now = new Date().toISOString();
      const userId = randomUUID();
      const householdId = randomUUID();
      const enrollment = enrollmentDetails(email);
      state.users.push({
        id: userId,
        email,
        password: passwordHash,
        totpSecretCiphertext: sealSecret(enrollment.totpSecret, config.signingSecret),
        totpVerified: false,
        recoveryCodeHashes: enrollment.recoveryCodes.map(code => sha256(code)),
        disabled: false,
        createdAt: now,
      });
      state.households.push({id: householdId, name: householdName, createdAt: now});
      state.memberships.push({userId, householdId, role: 'owner'});
      audit(state, userId, 'account.registered', {email}, undefined);
      return {userId, householdId, ...enrollment};
    });
    reply.code(201);
    return result;
  });

  app.post(`${API_PREFIX}/auth/totp/restart`, async request => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password', {trim: false})!;
    const prepared = repository.userByEmail(email);
    const denied = new HttpError(401, 'invalid_credentials',
      'Could not restart setup. Check the email and password. If you already verified your authenticator, sign in.');
    if (!prepared || prepared.disabled || prepared.totpVerified ||
        !(await passwords.verify(password, prepared.password))) throw denied;
    return repository.mutateCommand(undefined, state => {
      const index = state.users.findIndex(user => user.id === prepared.id);
      const user = state.users[index];
      // A concurrent verification or replacement wins while the password proof is pending.
      if (!user || user.email !== email || user.disabled || user.totpVerified ||
          !samePasswordHash(user.password, prepared.password) ||
          user.totpSecretCiphertext !== prepared.totpSecretCiphertext) throw denied;
      const enrollment = enrollmentDetails(email);
      state.users[index] = {...user,
        totpSecretCiphertext: sealSecret(enrollment.totpSecret, config.signingSecret),
        recoveryCodeHashes: enrollment.recoveryCodes.map(code => sha256(code))};
      audit(state, user.id, 'account.enrollment_restarted', {});
      return enrollment;
    });
  });

  app.post(`${API_PREFIX}/auth/totp/verify`, async (request) => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password', {trim: false})!;
    const code = stringField(body, 'code')!;
    const signIn = booleanField(body, 'issueSession', true);
    const prepared = repository.userByEmail(email);
    if (!prepared || prepared.disabled || !(await passwords.verify(password, prepared.password))) {
      throw new HttpError(401, 'invalid_credentials', 'Verification failed.');
    }
    return repository.mutateCommand(undefined, (state) => {
      const index = state.users.findIndex((user) => user.email === email);
      const user = state.users[index];
      if (
        !user ||
        user.disabled ||
        user.id !== prepared.id ||
        user.totpSecretCiphertext !== prepared.totpSecretCiphertext ||
        !samePasswordHash(user.password, prepared.password) ||
        !verifyTotp(
          openSecret(user.totpSecretCiphertext, config.signingSecret),
          code,
        )
      ) {
        throw new HttpError(401, 'invalid_credentials', 'Verification failed.');
      }
      if (!user.totpVerified) {
        state.users[index] = {...user, totpVerified: true};
        audit(state, user.id, 'account.totp_verified', {});
      }
      return signIn ? issueSession(state, user.id, config.signingSecret, sessionClient(body.client)) : {verified: true};
    });
  });

  async function authenticate(request: FastifyRequest, purpose: 'login' | 'device') {
    await limitAuthentication(request);
    const body = objectBody(request);
    const email = stringField(body, 'email')!.toLowerCase();
    const password = stringField(body, 'password', {trim: false})!;
    const userCode = purpose === 'device' ? stringField(body, 'userCode')!.toUpperCase() : undefined;
    const code = stringField(body, 'totpCode', {optional: purpose === 'login'}) ??
      stringField(body, 'recoveryCode', {optional: true});
    const prepared = repository.userByEmail(email);
    if (!prepared || prepared.disabled || !prepared.totpVerified ||
        !(await passwords.verify(password, prepared.password))) {
      throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
    }
    if (!code) {
      return repository.mutateCommand(undefined, (state) => {
        const user = state.users.find((candidate) => candidate.email === email);
        if (
          !user ||
          user.disabled ||
          user.id !== prepared.id ||
          user.totpSecretCiphertext !== prepared.totpSecretCiphertext ||
          !samePasswordHash(user.password, prepared.password) ||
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
    return repository.mutateCommand(undefined, (state) => {
      const index = state.users.findIndex((user) => user.email === email);
      const user = state.users[index];
      if (!user || user.disabled || user.id !== prepared.id ||
          user.totpSecretCiphertext !== prepared.totpSecretCiphertext ||
          !samePasswordHash(user.password, prepared.password) || !user.totpVerified) {
        throw new HttpError(401, 'invalid_credentials', 'Sign-in failed.');
      }
      consumeSecondFactor(state, user, code, config.signingSecret);
      if (userCode) {
        // Commit the proof and approval together. Only the polling device needs a session.
        const approval = approveDevice(state, user.id, userCode);
        audit(state, user.id, 'account.device_approved', {});
        return approval;
      }
      audit(state, user.id, 'account.login', {}, undefined);
      return issueSession(state, user.id, config.signingSecret, sessionClient(body.client));
    });
  }
  app.post(`${API_PREFIX}/auth/login`, request => authenticate(request, 'login'));
  app.post(`${API_PREFIX}/auth/device/authorize`, request => authenticate(request, 'device'));

  app.post(`${API_PREFIX}/auth/totp`, async (request) => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const challengeId = stringField(body, 'challengeId')!;
    const code = stringField(body, 'code')!;
    return repository.mutateCommand(undefined, (state) => {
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
      if (!challenge || !user || user.disabled || !user.totpVerified) {
        throw new HttpError(
          401,
          'invalid_totp_challenge',
          'The sign-in challenge is invalid or expired.',
        );
      }
      consumeSecondFactor(state, user, code, config.signingSecret);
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
    const refreshHash = sha256(refreshToken);
    return repository.mutateCommand(undefined, (state) => {
      const index = state.refreshSessions.findIndex(
        (session) =>
          session.refreshHash === refreshHash &&
          session.revokedAt === null &&
          new Date(session.expiresAt).getTime() > Date.now(),
      );
      const existing = state.refreshSessions[index];
      if (!existing) {
        throw new HttpError(401, 'invalid_refresh_token', 'Refresh token is invalid.');
      }
      const user = state.users.find((candidate) => candidate.id === existing.userId);
      if (!user || user.disabled || !user.totpVerified) {
        throw new HttpError(401, 'account_disabled', 'The account is unavailable.');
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
    const cancelDelivery = request.body != null && booleanField(objectBody(request), 'cancelDelivery', false);
    const sessionId = await repository.mutateCommand(undefined, (state) => {
      // A delayed confirmation and its cleanup must compete in the same transaction.
      // A provisional token can only cancel its own delivery, never authorize a read.
      if (cancelDelivery) {
        const token = bearerToken(request);
        const claims = token && verifyAccessToken(token, config.signingSecret);
        if (claims) {
          const index = state.deviceAuthorizations.findIndex(d => d.consumedAt === null &&
            d.userId === claims.subject && d.pendingSession?.id === claims.sessionId);
          const approval = state.deviceAuthorizations[index];
          if (approval?.pendingSession) {
            state.deviceAuthorizations[index] = {...approval, pendingSession: {
              ...approval.pendingSession, revokedAt: new Date().toISOString(),
            }};
            return undefined;
          }
        }
      }
      const actor = actorFor(request, state, config.signingSecret);
      const index = state.refreshSessions.findIndex(
        (session) => session.id === actor.sessionId,
      );
      const session = state.refreshSessions[index];
      if (session) {
        state.refreshSessions[index] = {
          ...withoutAuthenticatorReplacement(session),
          revokedAt: new Date().toISOString(),
        };
      }
      return actor.sessionId;
    });
    if (sessionId === undefined) return {loggedOut: true, deliveryCancelled: true};
    disconnectSession(sessionId);
    reply.code(200);
    return {loggedOut: true};
  });

  app.post(`${API_PREFIX}/auth/device/start`, async (request, reply) => {
    await limitAuthentication(request);
    const deviceCode = randomBytes(32).toString('base64url');
    const userCode = randomUserCode();
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await repository.mutateCommand(undefined, (state) => {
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
    return repository.mutateCommand(undefined, (state) => {
      const actor = actorFor(request, state, config.signingSecret);
      return approveDevice(state, actor.userId, userCode);
    });
  });

  app.post(`${API_PREFIX}/auth/device/token`, async (request) => {
    const body = objectBody(request);
    const deviceCode = stringField(body, 'deviceCode')!;
    const deviceCodeHash = sha256(deviceCode);
    const client = body.client ?? 'cli';
    if (client !== 'cli' && client !== 'desktop') throw new HttpError(400, 'invalid_client', 'Choose desktop or cli.');
    const confirmDelivery = booleanField(body, 'confirmDelivery', false);
    if (confirmDelivery && client !== 'desktop') {
      throw new HttpError(400, 'invalid_client', 'Only desktop sign-in supports delivery confirmation.');
    }
    return repository.mutateCommand(undefined, (state) => {
      const index = state.deviceAuthorizations.findIndex(
        (authorization) =>
          authorization.deviceCodeHash === deviceCodeHash &&
          authorization.consumedAt === null,
      );
      const record = state.deviceAuthorizations[index];
      if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
        throw new HttpError(400, 'expired_token', 'Device authorization expired.');
      }
      if (!record.userId) {
        throw new HttpError(428, 'authorization_pending', 'Authorization is pending.');
      }
      if (confirmDelivery) {
        // A lost reply can be replaced. Only the latest delivery can be activated.
        const {session, tokens} = prepareSession(state, record.userId, config.signingSecret, client);
        state.deviceAuthorizations[index] = {...record, pendingSession: session};
        return {...tokens, confirmationRequired: true};
      }
      if (record.pendingSession) {
        throw new HttpError(400, 'expired_token', 'This approval requires desktop confirmation.');
      }
      state.deviceAuthorizations[index] = {
        ...record,
        consumedAt: new Date().toISOString(),
      };
      return issueSession(state, record.userId, config.signingSecret, client);
    });
  });

  app.post(`${API_PREFIX}/auth/device/confirm`, async request => {
    const body = objectBody(request);
    const {deviceCode, refreshToken} = body;
    if (typeof deviceCode !== 'string' || !deviceCode || typeof refreshToken !== 'string' || !refreshToken) {
      throw new HttpError(400, 'invalid_field', 'A device code and refresh token are required.');
    }
    const deviceCodeHash = sha256(deviceCode);
    const refreshHash = sha256(refreshToken);
    return repository.mutateCommand(undefined, state => {
      const index = state.deviceAuthorizations.findIndex(d => d.deviceCodeHash === deviceCodeHash);
      const record = state.deviceAuthorizations[index];
      const now = Date.now();
      const expired = () => new HttpError(400, 'expired_token', 'Device authorization expired or changed.');
      if (!record?.userId || !(Date.parse(record.expiresAt) > now)) throw expired();
      // A repeated receipt can only acknowledge the same still-active, unrotated session.
      const session = record.consumedAt === null ? record.pendingSession :
        state.refreshSessions.find(s => s.id === record.confirmedSessionId);
      if (!session || session.client !== 'desktop' || session.refreshHash !== refreshHash ||
          session.userId !== record.userId || session.revokedAt !== null || !(Date.parse(session.expiresAt) > now) ||
          !state.users.some(user => user.id === record.userId && !user.disabled && user.totpVerified)) throw expired();
      if (record.consumedAt === null) {
        const {pendingSession: _pending, ...authorization} = record;
        state.deviceAuthorizations[index] = {...authorization, consumedAt: new Date(now).toISOString(),
          confirmedSessionId: session.id};
        state.refreshSessions.push(session);
      }
      return {confirmed: true};
    });
  });

  function signedInAccount(request: FastifyRequest, state: ControlState) {
    const actor = actorFor(request, state, config.signingSecret);
    const user = state.users.find(u => u.id === actor.userId);
    if (!user) throw new HttpError(401, 'account_disabled', 'The account is unavailable.');
    return {user, sessionId: actor.sessionId};
  }

  function replacementSession(request: FastifyRequest, state: ControlState) {
    const {user, sessionId} = signedInAccount(request, state);
    const index = state.refreshSessions.findIndex(s => s.id === sessionId && s.userId === user.id);
    const session = state.refreshSessions[index];
    if (!session) throw new HttpError(401, 'session_revoked', 'The session is no longer valid.');
    return {user, session, index};
  }

  function matchingSetup(session: RefreshSessionRecord, user: UserRecord, id: string) {
    const pending = session.authenticatorReplacement;
    if (pending?.id === id && Date.parse(pending.expiresAt) > Date.now() &&
        pending.currentFactorHash === sha256(user.totpSecretCiphertext)) return pending;
    return undefined;
  }

  function setupChanged() {
    return new HttpError(409, 'replacement_changed', 'This setup expired or changed. Request a new setup key.');
  }

  app.post(`${API_PREFIX}/auth/totp/replacement`, async request => {
    await limitAuthentication(request);
    return repository.mutateCommand(undefined, state => {
      const {user, session, index} = replacementSession(request, state);
      const totpSecret = createTotpSecret();
      const recoveryCodes = createRecoveryCodes();
      const replacementId = randomUUID();
      const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      state.refreshSessions[index] = {...session, authenticatorReplacement: {
        id: replacementId, currentFactorHash: sha256(user.totpSecretCiphertext), expiresAt,
        totpSecretCiphertext: sealSecret(totpSecret, config.signingSecret),
        recoveryCodeHashes: recoveryCodes.map(code => sha256(code)),
      }};
      return {replacementId, totpSecret, recoveryCodes, expiresAt};
    });
  });

  app.delete(`${API_PREFIX}/auth/totp/replacement`, async request => {
    const id = stringField(objectBody(request), 'replacementId')!;
    return repository.mutateCommand(undefined, state => {
      const {user, session, index} = replacementSession(request, state);
      if (!matchingSetup(session, user, id)) throw setupChanged();
      state.refreshSessions[index] = withoutAuthenticatorReplacement(session);
      return {cancelled: true};
    });
  });

  app.post(`${API_PREFIX}/auth/totp/replacement/status`, async request => {
    const id = stringField(objectBody(request), 'replacementId')!;
    return repository.project(undefined, state => {
      const {user, session} = replacementSession(request, state);
      if (session.lastAuthenticatorReplacementId === id) return {status: 'replaced'};
      return {status: matchingSetup(session, user, id) ? 'pending' : 'unavailable'};
    });
  });

  app.post(`${API_PREFIX}/auth/totp/replace`, async request => {
    await limitAuthentication(request);
    const body = objectBody(request);
    const id = stringField(body, 'replacementId')!;
    const password = stringField(body, 'password', {trim: false})!;
    const code = stringField(body, 'code')!;
    const newCode = stringField(body, 'newCode')!;
    const prepared = repository.project(undefined, state => {
      const {user, session} = replacementSession(request, state);
      if (!matchingSetup(session, user, id)) throw setupChanged();
      return {id: user.id, password: user.password, sessionId: session.id};
    });
    const denied = new HttpError(403, 'confirmation_failed',
      'Check your password and current authenticator or unused recovery code.');
    if (!(await passwords.verify(password, prepared.password))) throw denied;
    const retired = await repository.mutateCommand(undefined, state => {
      const {user, session, index} = replacementSession(request, state);
      if (user.id !== prepared.id || session.id !== prepared.sessionId ||
          !samePasswordHash(user.password, prepared.password)) throw denied;
      const pending = matchingSetup(session, user, id);
      if (!pending) throw setupChanged();
      if (!verifyTotp(openSecret(user.totpSecretCiphertext, config.signingSecret), code) &&
          !user.recoveryCodeHashes.includes(sha256(code))) throw denied;
      if (!verifyTotp(openSecret(pending.totpSecretCiphertext, config.signingSecret), newCode)) {
        throw new HttpError(403, 'invalid_new_totp', 'Enter the current code from the new authenticator.');
      }
      state.users[state.users.indexOf(user)] = {...user,
        totpSecretCiphertext: pending.totpSecretCiphertext, recoveryCodeHashes: pending.recoveryCodeHashes};
      state.refreshSessions[index] = {...withoutAuthenticatorReplacement(session), lastAuthenticatorReplacementId: id};
      const retired = state.refreshSessions.filter(s => s.userId === user.id && s.id !== session.id).map(s => s.id);
      state.refreshSessions = state.refreshSessions.filter(s => s.userId !== user.id || s.id === session.id);
      state.totpChallenges = state.totpChallenges.filter(challenge => challenge.userId !== user.id);
      state.deviceAuthorizations = state.deviceAuthorizations.filter(device => device.userId !== user.id);
      audit(state, user.id, 'account.authenticator_replaced', {});
      return retired;
    });
    for (const id of retired) disconnectSession(id);
    return {replaced: true};
  });

  app.get(`${API_PREFIX}/auth/account`, async request =>
    repository.project(undefined, state => {
      const {user, sessionId} = signedInAccount(request, state);
      return accountOverview(state, user, sessionId, Date.now());
    }));

  app.get(`${API_PREFIX}/auth/export`, async request => {
    const before = stringField(recordValue(request.query) ?? {}, 'before', {optional: true});
    return repository.project(undefined, state => {
      const {user, sessionId} = signedInAccount(request, state);
      const page = activityPage(state, user.id, before);
      if (!page) throw new HttpError(409, 'export_changed', 'Activity changed. Start a new export.');
      const {id, review} = accountOverview(state, user, sessionId, Date.now());
      return {id, review, ...page};
    });
  });

  app.post(`${API_PREFIX}/auth/sessions/revoke`, async request => {
    const id = stringField(objectBody(request), 'sessionId')!;
    await repository.mutateCommand(undefined, state => {
      const actor = actorFor(request, state, config.signingSecret);
      if (id === actor.sessionId) {
        throw new HttpError(409, 'current_session', 'Use Sign out on this device instead.');
      }
      const index = state.refreshSessions.findIndex(s => s.userId === actor.userId && s.id === id);
      const session = state.refreshSessions[index];
      if (!session) throw new HttpError(404, 'session_missing', 'Refresh your list of active sessions.');
      if (!session.revokedAt) {
        state.refreshSessions[index] = {...withoutAuthenticatorReplacement(session), revokedAt: new Date().toISOString()};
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
    const password = stringField(body, 'password', {trim: false})!;
    const code = stringField(body, 'code')!;
    const review = stringField(body, 'review')!;
    const prepared = repository.project(undefined, state => signedInAccount(request, state));
    const denied = new HttpError(403, 'confirmation_failed', 'Check the email, password and authenticator or recovery code.');
    if (prepared.user.email !== email || !(await passwords.verify(password, prepared.user.password))) throw denied;
    const retired = await repository.mutateCommand(undefined, state => {
      const {user, sessionId} = signedInAccount(request, state);
      if (user.id !== prepared.user.id || user.email !== email || sessionId !== prepared.sessionId ||
          !samePasswordHash(user.password, prepared.user.password)) throw denied;
      const account = accountOverview(state, user, sessionId, Date.now());
      if (review !== account.review) {
        throw new HttpError(409, 'account_changed', 'Your properties changed. Reopen Account and review the impact.');
      }
      if (deletionBlocked(account)) {
        throw new HttpError(409, 'owner_required', 'Release controllers or arrange another Owner as shown in Account.');
      }
      if (!verifyTotp(openSecret(user.totpSecretCiphertext, config.signingSecret), code) &&
          !user.recoveryCodeHashes.includes(sha256(code))) throw denied;
      const sessions = state.refreshSessions.filter(s => s.userId === user.id).map(s => s.id);
      removeAccount(state, account, value => openIdempotencyResponse<unknown>(value, config.signingSecret),
        value => sealIdempotencyResponse(value, config.signingSecret));
      return sessions;
    });
    for (const id of retired) disconnectSession(id);
    accessChanged();
    return {deleted: true};
  });

  app.get(`${API_PREFIX}/auth/whoami`, async (request) =>
    repository.project(undefined, state => {
      const actor = actorFor(request, state, config.signingSecret);
      return currentUser(state, actor.userId);
    }),
  );

  app.get(`${API_PREFIX}/households/:householdId/access`, async request => {
    const householdId = pathId(request, 'householdId');
    return repository.project(undefined, state => {
      const actor = actorFor(request, state, config.signingSecret);
      requireHouseholdRole(state, actor.userId, householdId, 'owner');
      return householdAccess(state, householdId, actor.userId, actor.sessionId, Date.now());
    });
  });

  function changedHousehold(): never {
    throw new HttpError(409, 'household_changed', 'Household access changed. Refresh the roster and review again.');
  }
  function reviewedAccess(request: FastifyRequest, state: ControlState, actor: AuthenticatedActor, householdId: string) {
    const review = stringField(objectBody(request), 'review');
    const current = householdAccess(state, householdId, actor.userId, actor.sessionId, Date.now());
    if (current.review !== review) return changedHousehold();
    return current;
  }
  function endOffers(state: ControlState, householdId: string, ids: string[], removedUser?: string): void {
    withdrawInvitations(state, householdId, new Set(ids), removedUser,
      value => openIdempotencyResponse<unknown>(value, config.signingSecret),
      value => sealIdempotencyResponse(value, config.signingSecret));
  }

  app.post(`${API_PREFIX}/households/:householdId/invitations/:invitationId/withdraw`, async (request, reply) => {
    const householdId = pathId(request, 'householdId');
    const invitationId = pathId(request, 'invitationId');
    const result = await idempotentMutation(
      request, repository, config.signingSecret, `households.${householdId}.invitations.${invitationId}.withdraw`,
      (state, actor) => requireHouseholdRole(state, actor.userId, householdId, 'owner'),
      (state, actor) => {
        const current = reviewedAccess(request, state, actor, householdId);
        if (!current.invitations.some(i => i.invitationId === invitationId)) return changedHousehold();
        endOffers(state, householdId, [invitationId]);
        audit(state, actor.userId, 'household.invitation_withdrawn', {householdId, invitationId});
        return {statusCode: 200, data: {withdrawn: true, householdId, invitationId}};
      },
    );
    return sendMutation(reply, result);
  });

  app.post(`${API_PREFIX}/households/:householdId/members/:userId/remove`, async (request, reply) => {
    const householdId = pathId(request, 'householdId');
    const userId = pathId(request, 'userId');
    const result = await idempotentMutation(
      request, repository, config.signingSecret, `households.${householdId}.members.${userId}.remove`,
      (state, actor) => requireHouseholdRole(state, actor.userId, householdId, 'owner'),
      (state, actor) => {
        const current = reviewedAccess(request, state, actor, householdId);
        const member = current.members.find(m => m.userId === userId);
        if (!member || member.role === 'owner' || userId === actor.userId) return changedHousehold();
        const ids = current.invitations.filter(i => i.email === member.email).map(i => i.invitationId);
        endOffers(state, householdId, ids, userId);
        state.memberships = state.memberships.filter(m => m.userId !== userId || m.householdId !== householdId);
        audit(state, actor.userId, 'household.member_removed', {householdId, role: member.role, withdrawn: ids.length});
        return {statusCode: 200, data: {removed: true, householdId, userId}};
      },
    );
    if (!result.replayed) accessChanged();
    else if (repository.projectReadOnly(undefined, state => state.memberships.some(m =>
      m.householdId === householdId && m.userId === userId))) return changedHousehold();
    return sendMutation(reply, result);
  });

  app.post(
    `${API_PREFIX}/households/:householdId/invitations`,
    async (request, reply) => {
      const householdId = pathId(request, 'householdId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `households.${householdId}.invitations.create`,
        (state, actor) => requireHouseholdRole(state, actor.userId, householdId, 'owner'),
        (state, actor) => {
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
              householdId,
              invitationId: invitation.id,
              invitationCode: code,
              expiresAt: invitation.expiresAt,
              email,
              role,
            },
          };
        },
      );
      if (result.statusCode === 201) {
        const offer = result.data;
        const current = repository.projectReadOnly(undefined, state => {
          const actor = actorFor(request, state, config.signingSecret);
          requireHouseholdRole(state, actor.userId, householdId, 'owner');
          return state.invitations.some(i => i.id === offer.invitationId && i.householdId === householdId &&
            i.createdBy === actor.userId && i.email === offer.email && i.role === offer.role &&
            i.consumedAt === null && i.expiresAt === offer.expiresAt && Date.parse(i.expiresAt) > Date.now() &&
            i.codeHash === sha256(offer.invitationCode));
        });
        if (!current) return sendMutation(reply, {...result, statusCode: 410, data: invitationRemoved});
        // Receipts issued before the directory existed omitted the household ID.
        return sendMutation(reply, {...result, data: {...offer, householdId}});
      }
      return sendMutation(reply, result);
    },
  );

  app.post(`${API_PREFIX}/invitations/accept`, async (request, reply) => {
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      'invitations.accept',
      () => undefined, // The invitation itself grants membership on first use.
      async (state, actor) => {
        const body = objectBody(request);
        const code = stringField(body, 'invitationCode')!;
        const codeHash = sha256(code);
        const invitationIndex = state.invitations.findIndex(
          (candidate) =>
            candidate.codeHash === codeHash &&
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
            generation: invitation.id,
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
    if (!result.replayed) accessChanged();
    else if (result.statusCode === 200) {
      const current = repository.projectReadOnly(undefined, state => {
        const actor = actorFor(request, state, config.signingSecret);
        return state.memberships.some(m => m.userId === actor.userId &&
          m.householdId === result.data.householdId && m.role === result.data.role);
      });
      if (!current) return sendMutation(reply, {...result, statusCode: 410, data: invitationRemoved});
    }
    return sendMutation(reply, result);
  });

  app.get(`${API_PREFIX}/homes`, async (request) =>
    repository.project(undefined, state => {
      const {userId} = actorFor(request, state, config.signingSecret);
      const roles = new Map<string, HouseholdRole>();
      for (const membership of membershipCandidates(state.memberships, userId)) {
        if (membership.userId === userId && !roles.has(membership.householdId)) {
          roles.set(membership.householdId, membership.role);
        }
      }
      const homes: HomeSummary[] = [];
      for (const home of state.homes) {
        const role = roles.get(home.summary.householdId);
        if (role) homes.push(homeSummaryFor(home, role));
      }
      return {homes: homes.sort((left, right) => left.name.localeCompare(right.name))};
    }),
  );

  app.post(`${API_PREFIX}/homes`, async (request, reply) => {
    let preparedTemplate: {digest: string; configuration: AuthoredWorldConfiguration} | undefined;
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      'homes.create',
      (state, actor) => {
        const body = objectBody(request);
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
        return ownerMembership;
      },
      async (state, actor, ownerMembership) => {
        const body = objectBody(request);
        const name = stringField(body, 'name')!;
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
          lifecycleStatus: 'unconfirmed',
          appliedLifecycle: null,
          appliedConfigRevision: null,
          lifecycleError: null,
          worldRevision: 0,
          configRevision: 1,
          eventSequence: 0,
          createdAt: now,
          updatedAt: now,
        };
        if (!preparedTemplate) throw new Error('Home template preparation is missing.');
        const home: HomeRecord = {
          summary,
          snapshotDigest: preparedTemplate.digest,
          worldConfiguration: preparedTemplate.configuration,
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
      async () => {
        const body = objectBody(request);
        stringField(body, 'name');
        if (body.initialLights !== undefined &&
            (!Array.isArray(body.initialLights) || body.initialLights.length > 0)) {
          throw new HttpError(400, 'initial_lights_prohibited',
            'Create the draft, pair its edge, then select lights from the Home Assistant picker.');
        }
        const template = managedHomeTemplateBundle();
        const configuration = inspectWorldConfiguration(template);
        preparedTemplate = {digest: await snapshots.put(template), configuration};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  });

  function readViewerHome<T>(
    request: FastifyRequest,
    select: (home: RuntimeHomeRecord, role: HouseholdRole, sessionId: string, membership: MembershipRecord,
      pairingExpired: boolean) => T,
  ): T {
    const homeId = pathId(request, 'homeId');
    return repository.projectReadOnly(homeId, state => {
      const {userId, sessionId} = actorFor(request, state, config.signingSecret);
      const {home, role, membership} = authorizedHome(state, userId, homeId, 'viewer');
      // Persisted pairing is a hint. Derive the last usable deadline even for
      // properties created before deadlines were included in snapshots.
      if (home.edge.id === null && home.edge.state === 'pairing') {
        const now = Date.now();
        let last = now;
        for (const offer of state.edgePairings) {
          if (offer.homeId !== homeId || offer.consumedAt !== null) continue;
          const deadline = Date.parse(offer.expiresAt);
          if (deadline > last) last = deadline;
        }
        const edge: HomeRecord['edge'] = last === now
          ? {...home.edge, state: 'unpaired'}
          : {...home.edge, pairingExpiresAt: new Date(last).toISOString()};
        return select({...home, edge}, role, sessionId, membership, last === now);
      }
      return select(home, role, sessionId, membership, false);
    });
  }

  app.get(`${API_PREFIX}/homes/:homeId`, async (request) => {
    return readViewerHome(request, homeSummaryFor);
  });

  app.get(`${API_PREFIX}/homes/:homeId/readiness`, async (request) => {
    const homeId = pathId(request, 'homeId');
    return repository.project(homeId, state => {
      const actor = actorFor(request, state, config.signingSecret);
      const home = requireHomeRole(state, actor.userId, homeId, 'manager');
      return activationReadiness(home, currentLease(home));
    });
  });

  app.get(`${API_PREFIX}/homes/:homeId/runtime`, async (request) => {
    return readViewerHome(request, runtimeSnapshot);
  });

  app.post(
    `${API_PREFIX}/homes/:homeId/lifecycle`,
    async (request, reply) => {
      const homeId = pathId(request, 'homeId');
      const result = await idempotentMutation(
        request,
        repository,
        config.signingSecret,
        `homes.${homeId}.lifecycle`,
        (state, actor) => requireHomeRole(state, actor.userId, homeId, 'owner'),
        (state, actor, home) => {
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
            checkReview(body.expectedWorldRevision, home.summary.worldRevision, 'World revision');
            const {blockers} = activationReadiness(home, currentLease(home));
            if (blockers.length > 0) {
              throw new HttpError(
                409,
                'activation_not_ready',
                'Home is not ready for active automation.',
                {blockers},
              );
            }
          }
          const receipt: LifecycleReceipt = {
            ...lifecycleReceipt(home.summary),
            lifecycleStatus: home.edge.id ? 'queued' : 'unconfirmed',
            lifecycleError: null,
          };
          const changed = eventfulHome(
            {...home, summary: {...home.summary, lifecycle, ...receipt}},
            'config.changed',
            {lifecycle, ...receipt},
            {lifecycleRequestedRevision: home.summary.configRevision + 1},
            {config: true},
          );
          const updated = changed.home;
          replaceHome(state, updated);
          enqueueEdgeCommand(
            state,
            updated,
            'lifecycle.set',
            {
              lifecycle,
              ...(lifecycle === 'active' && body.expectedWorldRevision !== undefined
                ? {expectedWorldRevision: home.summary.worldRevision} : {}),
              ...(lifecycle === 'active' && home.localPause && !home.localPause.reviewed
                ? {acknowledgedLocalPauseRevision: home.localPause.revision} : {}),
            },
            requireIdempotencyKey(request),
            home.summary.configRevision,
          );
          audit(state, actor.userId, 'home.lifecycle_changed', {lifecycle}, updated);
          return {
            statusCode: 200,
            data: updated.summary,
            event: changed.event,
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
      (state, actor) => requireHomeRole(state, actor.userId, homeId, 'owner'),
      (state, actor, home) => {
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
    if (result.replayed && !repository.projectReadOnly(homeId, state => {
      const {userId} = actorFor(request, state, config.signingSecret);
      const home = requireHomeRole(state, userId, homeId, 'owner');
      return !home.edge.id && state.edgePairings.some(offer => offer.id === result.data.pairingId &&
        offer.homeId === homeId && offer.consumedAt === null && Date.parse(offer.expiresAt) > Date.now());
    })) {
      throw new HttpError(410, 'pairing_expired', 'This code is no longer available. Refresh the controller and review pairing again.');
    }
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
        (state, actor) => requireHomeRole(state, actor.userId, homeId, 'owner'),
        (state, actor, home) => {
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
          state.edgeSequences = state.edgeSequences.filter((record) => record.edgeId !== edgeId);
          const changed = eventfulHome(
            uncommissionedHome(home),
            'edge.changed',
            {state: 'unpaired', releasedEdgeId: edgeId, lifecycle: 'shadow', lifecycleStatus: 'unconfirmed'},
            {
              edge: {
                id: null,
                homeId,
                state: 'unpaired',
                lastSeenAt: null,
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
      if (releasedEdgeId) retireWriter(homeId, releasedEdgeId);
      return sendMutation(reply, result);
    },
  );

  app.post(`${API_PREFIX}/edges/claim`, async (request, reply) => {
    const key = requireIdempotencyKey(request);
    const body = objectBody(request);
    const pairingCode = stringField(body, 'pairingCode')!.toUpperCase();
    const pairingCodeHash = sha256(pairingCode);
    const expectedHomeId = stringField(body, 'expectedHomeId', {optional: true});
    const version = stringField(body, 'version')!;
    const architecture = stringField(body, 'architecture')!;
    const publicKey = stringField(body, 'publicKey', {min: 32})!;
    const signature = stringField(body, 'signature', {min: 64})!;
    // Field boundaries are signed. No field may absorb the optional property
    // suffix and downgrade a managed claim into an unscoped standalone claim.
    const fields = ['lumensight-edge-claim-v2', pairingCode, version, architecture];
    if (expectedHomeId) fields.push(expectedHomeId);
    if (fields.some(value => value.includes('\0'))) {
      throw new HttpError(400, 'invalid_edge_claim', 'Invalid edge pairing fields.');
    }
    const claimMessage = fields.join('\0');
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
    const result = await repository.mutateCommand<MutationOutcome<{
      readonly edgeId: string;
      readonly homeId: string;
      readonly edgeCredential: string;
      readonly leaseSeconds: number;
    }>>(undefined, (state) => {
      const requestHash = sha256(JSON.stringify(body));
      const existing = findReceipt(state, 'edge-claim', 'edges.claim', key);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new HttpError(409, 'idempotency_conflict', 'Key reuse conflict.');
        }
        const data = openIdempotencyResponse<{
          edgeId: string; homeId: string; edgeCredential: string; leaseSeconds: number;
        }>(existing.response, config.signingSecret);
        if (!state.edgeCredentials.some((entry) => entry.edgeId === data.edgeId &&
            entry.homeId === data.homeId && entry.revokedAt === null &&
            entry.credentialHash === sha256(data.edgeCredential))) {
          throw new HttpError(409, 'edge_released', 'Pair the controller again after release.');
        }
        return {
          statusCode: existing.statusCode,
          data,
          ...(existing.event ? {event: existing.event} : {}),
        };
      }
      const pairingIndex = state.edgePairings.findIndex(
        (pairing) =>
          pairing.codeHash === pairingCodeHash &&
          (!expectedHomeId || pairing.homeId === expectedHomeId) &&
          pairing.consumedAt === null &&
          new Date(pairing.expiresAt).getTime() > Date.now(),
      );
      const pairing = state.edgePairings[pairingIndex];
      if (!pairing) throw new HttpError(401, 'invalid_pairing_code', 'Pairing failed.');
      const home = state.homes.find(
        (candidate) => candidate.summary.id === pairing.homeId,
      );
      if (!home) throw new HttpError(404, 'home_not_found', 'Home not found.');
      if (home.edge.id) {
        throw new HttpError(
          409,
          'edge_release_required',
          'Release the current edge locally before pairing a replacement.',
        );
      }
      const now = new Date().toISOString();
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
      // Earlier releases retained the previous writer's commissioning evidence.
      const previouslyReleased = state.edgeCredentials.some((credential) =>
        credential.homeId === home.summary.id && credential.revokedAt !== null);
      const bootstrap = previouslyReleased || home.summary.lifecycle === 'active' ||
        home.summary.lifecycle === 'degraded' ? uncommissionedHome(home) : home;
      const changed = eventfulHome(
        {...bootstrap, summary: {
          ...bootstrap.summary,
          lifecycleStatus: 'queued',
          appliedLifecycle: null,
          appliedConfigRevision: null,
          lifecycleError: null,
        }},
        'edge.changed',
        {state: 'online', edgeId, lifecycle: bootstrap.summary.lifecycle, lifecycleStatus: 'queued'},
        {
          lifecycleRequestedRevision: bootstrap.summary.configRevision,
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
      appendReceipt(state, {
        userId: 'edge-claim',
        scope: 'edges.claim',
        key,
        requestHash,
        statusCode: 201,
        response: sealIdempotencyResponse(data, config.signingSecret),
        event: changed.event,
        createdAt: now,
      });
      return {statusCode: 201, data, event: changed.event};
    });
    if (result.event) await eventBus.publish(result.event);
    reply.code(result.statusCode);
    return result.data;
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
        {requireActiveLease: false, receipt: 'heartbeat'},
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
          const telemetry = new EdgeTelemetry(home).report(body);
          if (!telemetry) throw new HttpError(403, 'wrong_home', 'Telemetry is scoped to a different home.');
          const changed = eventfulHome(
            home,
            'snapshot',
            {source: 'edge'},
            telemetry,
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
    readViewerHome(request, home => effectiveEdge(home.edge)),
  );

  app.get(`${API_PREFIX}/homes/:homeId/cameras`, async (request) => ({
    cameras: readViewerHome(request, cameraReports),
  }));

  app.get(`${API_PREFIX}/homes/:homeId/cameras/discover`, async (request) =>
    repository.project(pathId(request, 'homeId'), (state) => {
      const actor = actorFor(request, state, config.signingSecret);
      const home = requireHomeRole(
        state,
        actor.userId,
        pathId(request, 'homeId'),
        'viewer',
      );
      const command = state.edgeCommands.findLast(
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
        (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
        (state, actor, home) => {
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
      (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
      (state, actor, home) => {
        const body = objectBody(request);
        requireConfigRevision(body, home);
        requireCameraMaintenance(home);
        if (
          Object.keys(body).some((key) =>
            /url|password|credential|token|address|endpoint|secret/iu.test(key),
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
          cameraName.length > 120 || /:\/\/|@/u.test(cameraName) ||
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
          eyeCalibrated: false,
          reprojectionError: null,
          cloudInferenceEnabled: false,
          cloudInferenceActive: null,
          lastHealthAt: null,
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
        (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
        (state, actor, home) => {
          const body = objectBody(request);
          requireConfigRevision(body, home);
          if (!home.edge.id) {
            throw new HttpError(
              409,
              'edge_required',
              'Pair an edge before calibrating a camera.',
            );
          }
          requireCameraMaintenance(home);
          if (!Array.isArray(body.correspondences) || body.correspondences.length < 4 ||
              body.correspondences.length > 256) {
            throw new HttpError(400, 'invalid_calibration', 'Supply 4 to 256 fiducial correspondences.');
          }
          const {floorY, forwardWorld} = body;
          const finite = (value: unknown): value is number =>
            typeof value === 'number' && Number.isFinite(value);
          if (!finite(floorY) || !Array.isArray(forwardWorld) || forwardWorld.length !== 3 ||
              !forwardWorld.every(finite) || Math.hypot(...forwardWorld) < 0.001) {
            throw new HttpError(400, 'invalid_calibration',
              'Supply finite floor_y and a non-zero three-component forward_world.');
          }
          let options;
          try {
            options = parseCalibrationOptions({
              image_space: body.imageSpace, image_width: body.imageWidth, image_height: body.imageHeight,
              sight_policy: body.sightPolicy,
            });
          } catch {
            throw new HttpError(400, 'invalid_calibration', 'Invalid sight policy, image space or dimensions.');
          }
          const width = options.imageSpace === 'source' ? options.imageWidth : 640;
          const height = options.imageSpace === 'source' ? options.imageHeight : 640;
          let elevated = 0;
          const correspondences = body.correspondences.map((value) => {
            const point = recordValue(value);
            if (!point || !finite(point.imageX) || !finite(point.imageY) ||
                point.imageX < 0 || point.imageX > width || point.imageY < 0 || point.imageY > height ||
                !finite(point.worldX) || !finite(point.worldZ) ||
                (point.worldY !== undefined && (!finite(point.worldY) || point.worldY < floorY))) {
              throw new HttpError(400, 'invalid_calibration',
                'Calibration points must be finite, inside the image and at or above floor_y.');
            }
            if (point.worldY !== undefined && point.worldY > floorY) elevated += 1;
            return {
              imageX: point.imageX, imageY: point.imageY, worldX: point.worldX, worldZ: point.worldZ,
              ...(point.worldY === undefined ? {} : {worldY: point.worldY}),
            };
          });
          if (correspondences.length - elevated < 4 || (elevated > 0 && elevated < 3)) {
            throw new HttpError(400, 'invalid_calibration',
              'Supply four or more floor markers and either zero or at least three elevated markers.');
          }
          const camera = home.cameras.find(
            (candidate) => candidate.id === cameraId,
          );
          if (!camera) {
            throw new HttpError(404, 'camera_not_found', 'Camera not found.');
          }
          const pending: CameraStatus = {
            ...camera,
            calibrationStatus: 'queued',
            calibrationError: null,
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
            {cameraId, correspondences, floorY, forwardWorld, ...options},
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
        (state, actor) => requireHomeRole(state, actor.userId, homeId, 'owner'),
        (state, actor, home) => {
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
        (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
        (state, actor, home) => {
          const body = objectBody(request);
          requireConfigRevision(body, home);
          requireCameraMaintenance(home);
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

  app.get(`${API_PREFIX}/homes/:homeId/lights`, async (request) => ({
    lights: readViewerHome(request, home => home.lights),
  }));

  app.post(`${API_PREFIX}/homes/:homeId/lights`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const result = await idempotentMutation(
      request,
      repository,
      config.signingSecret,
      `homes.${homeId}.lights.add`,
      (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
      (state, actor, home) => {
        const body = objectBody(request);
        requireConfigRevision(body, home);
        checkReviewedEdge(body.expectedEdgeId, home);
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

  function automaticLight(light: LightRuntimeState): LightRuntimeState {
    const {overrideId, overrideUntil, ...fixture} = light;
    return {...fixture, overrideMode: 'auto', lastReason: null};
  }

  function manualLight(light: LightRuntimeState, body: Readonly<Record<string, unknown>>, temporary = false): LightRuntimeState {
    const mode = body.mode;
    if (mode !== 'forced_on' && mode !== 'forced_off') {
      throw new HttpError(400, 'invalid_mode', 'Mode must be forced_on or forced_off.');
    }
    const policy = temporary ? body.returnToAuto : 'manual';
    if (!isAutoReturn(policy) || (temporary && policy === 'manual')) {
      throw new HttpError(400, 'invalid_return', 'Choose a duration or wait for confirmed empty rooms.');
    }
    if (policy === 'when_empty' && (!light.managed || !light.zoneIds.length)) {
      throw new HttpError(400, 'invalid_return', 'Assign and manage this fixture before using room occupancy.');
    }
    return {
      ...automaticLight(light), overrideMode: mode, overrideId: randomUUID(),
      ...holdTiming(policy, Date.now()), desiredOn: mode === 'forced_on', lastReason: 'manual_override',
    };
  }

  app.post(`${API_PREFIX}/homes/:homeId/lights/resume-all`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const result = await idempotentMutation(
      request, repository, config.signingSecret, `homes.${homeId}.lights.resume_all`,
      (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
      (state, actor, home) => {
        const body = objectBody(request);
        requireConfigRevision(body, home);
        checkReviewedEdge(body.expectedEdgeId, home);
        const overrides = reviewedOverrides(home.lights);
        if (!overrides.length || !sameOverrides(body.expectedOverrides, overrides)) {
          throw new HttpError(409, 'revision_conflict', 'Light overrides changed. Review the list again.');
        }
        const lights = home.lights.map(light => light.overrideMode === 'auto' ? light : automaticLight(light));
        const data = {homeId, resumed: overrides.length};
        const changed = eventfulHome(home, 'light.changed', data, {lights});
        replaceHome(state, changed.home);
        enqueueEdgeCommand(state, changed.home, 'light.resume_all', {overrides}, requireIdempotencyKey(request));
        audit(state, actor.userId, 'light.auto_resumed_all', {overrides}, changed.home);
        return {statusCode: 200, data, event: changed.event};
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
      (state, actor) => requireHomeRole(
        state,
        actor.userId,
        homeId,
        options.ownerWhen?.(objectBody(request)) ? 'owner' : 'manager',
      ),
      (state, actor, home) => {
        const body = objectBody(request);
        if (options.requireRevision !== false || 'expectedConfigRevision' in body) {
          requireConfigRevision(body, home);
        }
        const light = home.lights.find((candidate) => candidate.id === lightId);
        if (!light) throw new HttpError(404, 'light_not_found', 'Light not found.');
        if (body.returnToAuto !== undefined && action !== 'held' && action !== 'wall_switch') {
          throw new HttpError(400, 'invalid_return', 'Use the hold or wall-switch action to choose a return to Auto.');
        }
        if (options.configuration === false && 'expectedOverrideId' in body &&
            body.expectedOverrideId !== (light.overrideId ?? null)) {
          throw new HttpError(409, 'revision_conflict', 'The override changed. Review the light again.');
        }
        // Another operator can change the override without advancing config_revision.
        const expected = body.expectedOverrideMode;
        if (options.configuration === false && expected !== undefined) {
          if (expected !== 'auto' && expected !== 'forced_on' && expected !== 'forced_off' && expected !== 'external_override') {
            throw new HttpError(400, 'invalid_review', 'Expected a valid light override mode.');
          }
          if (expected !== light.overrideMode) {
            throw new HttpError(409, 'revision_conflict', 'The light mode changed. Refresh and review the light again.');
          }
        }
        const updated = transform(light, body, home);
        const lights = home.lights.map((candidate) => candidate.id === lightId ? updated : candidate);
        if (action === 'assigned') {
          requireReadyReplacement({...home, lights}, home.worldConfiguration ?? null);
        }
        const changed = eventfulHome(
          home,
          'light.changed',
          updated,
          {lights},
          {config: options.configuration !== false},
        );
        replaceHome(state, changed.home);
        const commandAction = action === 'assigned' ? 'light.assign'
          : action === 'classified' ? 'light.classify'
          : action === 'wall_switch' ? 'light.wall_switch'
          : action === 'held' ? 'light.hold' : 'light.mode';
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
            ...(isLightMode(commandAction) && {previousOverrideId: light.overrideId ?? null}),
            ...(isLightMode(commandAction) && updated.overrideId && {overrideId: updated.overrideId}),
            ...(action === 'held' && {overrideUntil: updated.overrideUntil}),
            ...(action === 'wall_switch' && {wallSwitchReturn: updated.wallSwitchReturn}),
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
        const blockers = lightTopologyBlockers(home.worldConfiguration, {...light, zoneIds, managed});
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

  app.post(`${API_PREFIX}/homes/:homeId/lights/:lightId/retire`, async (request, reply) => {
    const homeId = pathId(request, 'homeId');
    const lightId = pathId(request, 'lightId');
    const result = await idempotentMutation(
      request, repository, config.signingSecret,
      `homes.${homeId}.lights.${lightId}.retire`,
      (state, actor) => requireHomeRole(state, actor.userId, homeId, 'owner'),
      (state, actor, home) => {
        const body = objectBody(request);
        requireConfigRevision(body, home);
        if (body.expectedWorldRevision === undefined || body.expectedEdgeId === undefined ||
            body.expectedEntityId === undefined) {
          throw new HttpError(428, 'review_required', 'Review the current layout, controller and selected entity.');
        }
        checkReview(body.expectedWorldRevision, home.summary.worldRevision, 'World revision');
        checkReviewedEdge(body.expectedEdgeId, home);
        const light = home.lights.find(candidate => candidate.id === lightId);
        if (!light) throw new HttpError(404, 'light_not_found', 'Light not found.');
        if (!light.entityId || light.entityId !== body.expectedEntityId) {
          throw new HttpError(409, 'revision_conflict', 'The selected entity changed. Review the light again.');
        }
        const {summary, edge, worldConfiguration: world} = home;
        if (!edge.id || edge.state !== 'online' || !currentLease(home) ||
            summary.lifecycle !== 'shadow' || summary.appliedLifecycle !== 'shadow' ||
            summary.lifecycleStatus !== 'applied' || summary.appliedConfigRevision !== summary.configRevision) {
          throw new HttpError(409, 'shadow_required', 'Wait for the current controller to confirm Shadow and the latest settings.');
        }
        if (hasPendingEdgeCommand(state, edge.id, homeId)) {
          throw new HttpError(409, 'commands_pending', 'Wait for pending controller commands to finish.');
        }
        if (light.managed || light.zoneIds.length || light.overrideMode !== 'auto' ||
            light.overrideId !== undefined || light.overrideUntil !== undefined) {
          throw new HttpError(409, 'light_in_use', 'Resume Auto, disable management and clear all zone assignments first.');
        }
        // Imported models can use the selection ID directly, even after the entity is rebound.
        if (!world || world.fixtures.some(fixture => fixture.id === light.id || fixture.entityBindingId === light.entityId) ||
            world.zones.some(zone => zone.fixtureIds.includes(light.id))) {
          throw new HttpError(409, 'light_referenced',
            'Remove the old fixture and its zone mappings in the editor, then publish the layout before retiring this light.');
        }
        const retired = {lightId, entityId: light.entityId, retired: true};
        const changed = eventfulHome({...home, summary: {...summary, lifecycleStatus: 'queued'}},
          'light.changed', retired, {lights: home.lights.filter(row => row.id !== lightId)}, {config: true});
        replaceHome(state, changed.home);
        // The ordinary Shadow sync replaces the selection catalog, never the HA device.
        enqueueEdgeCommand(state, changed.home, 'home.sync', homeSyncPayload(changed.home), requireIdempotencyKey(request));
        audit(state, actor.userId, 'light.retired', retired, changed.home);
        return {statusCode: 200, data: {homeId, ...retired, configRevision: changed.home.summary.configRevision},
          event: changed.event};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  });

  app.post(`${API_PREFIX}/homes/:homeId/lights/:lightId/wall-switch`, (request, reply) =>
    mutateLight(request, reply, 'wall_switch', (light, body) => {
      if (!isAutoReturn(body.returnToAuto) ||
          (body.returnToAuto === 'when_empty' && (!light.managed || !light.zoneIds.length))) {
        throw new HttpError(400, 'invalid_return', 'Choose a valid wall-switch policy for this fixture.');
      }
      return {...light, wallSwitchReturn: body.returnToAuto};
    }));

  app.post(`${API_PREFIX}/homes/:homeId/lights/:lightId/hold`, (request, reply) =>
    mutateLight(request, reply, 'held', (light, body) => manualLight(light, body, true), {configuration: false}));

  app.post(`${API_PREFIX}/homes/:homeId/lights/:lightId/set`, (request, reply) =>
    mutateLight(request, reply, 'override_set', (light, body) => manualLight(light, body),
      {configuration: false, requireRevision: false}));

  app.post(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/resume-auto`,
    async (request, reply) =>
      mutateLight(request, reply, 'auto_resumed', automaticLight, {configuration: false, requireRevision: false}),
  );

  app.patch(
    `${API_PREFIX}/homes/:homeId/lights/:lightId/mode`,
    async (request, reply) =>
      mutateLight(
        request,
        reply,
        'mode_set',
        (light, body) => body.mode === 'auto' ? automaticLight(light) : manualLight(light, body),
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

  app.get(`${API_PREFIX}/homes/:homeId/occupancy`, async (request) => ({
    sections: readViewerHome(request, home => home.occupancy),
  }));

  async function queueOccupancyReconciliation(
    request: FastifyRequest,
    reply: FastifyReply,
    clear: boolean,
  ): Promise<unknown> {
    const homeId = pathId(request, 'homeId');
    const sectionId = pathId(request, 'sectionId');
    const result = await idempotentMutation(
      request, repository, config.signingSecret,
      `homes.${homeId}.occupancy.${sectionId}.${clear ? 'clear' : 'reconcile'}`,
      (state, actor) => requireHomeRole(state, actor.userId, homeId, 'manager'),
      (state, actor, home) => {
        const body = clear && request.body === undefined ? {} : objectBody(request);
        const count = clear ? 0 : body.count;
        // Match the native engine's bounded manual token allocation.
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 10_000) {
          throw new HttpError(400, 'invalid_occupancy',
            'Occupancy count must be an integer between 0 and 10000.');
        }
        checkReview(body.expectedWorldRevision, home.summary.worldRevision, 'World revision');
        checkReviewedEdge(body.expectedEdgeId, home);
        const section = home.occupancy.find(item => item.sectionId === sectionId);
        if (!section) {
          throw new HttpError(404, 'section_not_found', 'Section not found.');
        }
        checkReview(body.expectedCount, section.count, 'Section count');
        const problem = occupancyCorrectionProblem(section.coverage, section.inferredOccupancyEnabled);
        if (problem) throw new HttpError(422, 'invalid_occupancy', problem);
        if (home.summary.worldRevision > 0 && home.worldConfiguration) {
          const authored = home.worldConfiguration.sections.find(item => item.id === sectionId);
          if (!authored?.confirmed || authored.coverage !== 'blind' || authored.occupancyPolicy !== 'infer_from_portals') {
            throw new HttpError(422, 'invalid_occupancy',
              'Only confirmed blind sections with portal inference support count corrections.');
          }
        }
        if (!home.edge.id) {
          throw new HttpError(409, 'edge_required', 'Pair an edge before reconciling occupancy.');
        }
        const requestId = requireIdempotencyKey(request);
        if (findEdgeCommand(state, home.edge.id, requestId)) {
          throw new HttpError(409, 'idempotency_conflict',
            'This controller has already received the request. Review the section before trying again.');
        }
        const correction: OccupancyCorrection = {
          correctionId: correctionId(homeId, home.edge.id, requestId), sectionId,
          requestedCount: count, worldRevision: home.summary.worldRevision, status: 'queued',
        };
        const history = [...home.occupancyCorrections ?? []];
        if (history.length >= correctionHistoryLimit) {
          const oldest = history.findIndex(item => item.status !== 'queued');
          if (oldest < 0) {
            throw new HttpError(409, 'corrections_pending',
              'Wait for the controller to process pending corrections before sending more.');
          }
          history.splice(oldest, 1);
        }
        history.push(correction);
        const receipt = {homeId, sectionId, requestId, correctionId: correction.correctionId,
          requestedCount: count, status: 'queued' as const};
        // Reported occupancy changes only when the edge emits a runtime frame.
        const changed = eventfulHome(home, 'occupancy.changed', correction, {occupancyCorrections: history});
        replaceHome(state, changed.home);
        enqueueEdgeCommand(state, changed.home, 'occupancy.reconcile', {
          sectionId, count,
          ...(body.expectedWorldRevision !== undefined ? {expectedWorldRevision: home.summary.worldRevision} : {}),
          ...(body.expectedCount !== undefined ? {expectedCount: section.count} : {}),
        }, receipt.requestId, home.summary.configRevision);
        audit(state, actor.userId, 'occupancy.reconciliation_requested', receipt, changed.home);
        return {statusCode: 202, data: receipt, event: changed.event};
      },
    );
    if (result.event) await eventBus.publish(result.event);
    return sendMutation(reply, result);
  }

  app.post(`${API_PREFIX}/homes/:homeId/occupancy/:sectionId/reconcile`,
    async (request, reply) => queueOccupancyReconciliation(request, reply, false));
  app.post(`${API_PREFIX}/homes/:homeId/occupancy/:sectionId/clear`,
    async (request, reply) => queueOccupancyReconciliation(request, reply, true));

  app.put(
    `${API_PREFIX}/edges/:edgeId/homes/:homeId/world`,
    {bodyLimit: 90 * 1024 * 1024},
    async (request, reply) => {
      const edgeId = pathId(request, 'edgeId');
      const homeId = pathId(request, 'homeId');
      // Archive decoding and checksumming are expensive. Admit only the leased
      // property's writer before doing that work; the mutation rechecks authority.
      const authorizedHome = activeEdgeHomeFor(request, repository.edgeAccess(edgeId), edgeId);
      if (authorizedHome.summary.id !== homeId) {
        throw new HttpError(403, 'wrong_home', 'World snapshot is scoped incorrectly.');
      }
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
      // Stream-hash request fields without materializing an 86 MB JSON.stringify copy.
      const bodyHash = createHash('sha256');
      for (const field of Object.keys(body)) {
        bodyHash.update(JSON.stringify(field));
        bodyHash.update(':');
        bodyHash.update(field === 'contentBase64' ? encoded : (JSON.stringify(body[field] ?? null) ?? 'null'));
        bodyHash.update('\0');
      }
      const worldUploadRequestHash = bodyHash.digest('hex');
      let prepared: {digest: string; worldConfiguration: AuthoredWorldConfiguration | null} | undefined;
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
          if (home.summary.configRevision !== authorizedHome.summary.configRevision ||
              home.summary.lifecycle !== authorizedHome.summary.lifecycle ||
              home.summary.appliedLifecycle !== authorizedHome.summary.appliedLifecycle) {
            throw new HttpError(409, 'revision_conflict', 'Commissioning changed during upload.');
          }
          if (!prepared?.digest) throw new Error('World snapshot preparation is missing.');
          const {digest, worldConfiguration} = prepared;
          requireReadyReplacement(home, worldConfiguration);
          const changed = eventfulHome(
            home,
            'world.changed',
            {digest, source: 'active_edge'},
            {snapshotDigest: digest, worldConfiguration, ...retainedReadings(home, worldConfiguration)},
            {world: true},
          );
          // The same snapshot bytes can now contain newly recognized sections
          // and zones. Retain sequence fencing, but allow one fresh projection.
          const index = state.edgeSequences.findIndex(row => row.edgeId === edgeId && row.homeId === homeId);
          const previous = state.edgeSequences[index];
          if (previous?.snapshotDigest) {
            state.edgeSequences[index] = {edgeId, homeId, lastSequence: previous.lastSequence};
          }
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
        {receipt: 'publication', requestHash: worldUploadRequestHash, prepare: async () => {
          // Reject invalid/stale revisions before storage work; mutation repeats
          // the revision check after the upload alongside the current lease.
          const expected = body.expectedWorldRevision;
          if (!Number.isSafeInteger(expected)) {
            throw new HttpError(428, 'revision_required',
              'expected_world_revision is required for world changes.');
          }
          const home = activeEdgeHomeFor(request, repository.edgeAccess(edgeId), edgeId);
          if (expected !== home.summary.worldRevision) {
            throw new HttpError(409, 'revision_conflict', 'World has changed.', {
              expectedWorldRevision: expected, currentWorldRevision: home.summary.worldRevision,
            });
          }
          // Only a new, current publication needs a topology inspection.
          // An exact replay already has a durable receipt for these bytes.
          let worldConfiguration: AuthoredWorldConfiguration | null = null;
          try {
            worldConfiguration = inspectWorldConfiguration(content);
          } catch {
            // Legacy recovery bundles cannot satisfy activation or fixture gates.
          }
          repository.project(homeId, ({homes}) => {
            const current = homes[0];
            if (!current || current.edge.id !== edgeId) {
              throw new HttpError(403, 'wrong_home', 'World snapshot is scoped incorrectly.');
            }
            requireReadyReplacement(current, worldConfiguration);
          });
          prepared = {digest: await snapshots.put(content), worldConfiguration};
        }},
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
      repository.project(homeId, state => {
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
    const home = readableWorldHome(request, repository, homeId, config.signingSecret);
    if (!home.snapshotDigest) {
      throw new HttpError(404, 'snapshot_not_found', 'No world snapshot exists.');
    }
    const content = await snapshots.get(home.snapshotDigest);
    if (home.membership) {
      // Snapshot I/O can outlast a membership, including a remove and rejoin.
      await repository.refresh();
      const current = readableWorldHome(request, repository, homeId, config.signingSecret).membership;
      if (!current || !sameMembership(home.membership, current))
        throw new HttpError(403, 'forbidden', 'Refresh property access before reading this world.');
    }
    if (!content) throw new HttpError(404, 'snapshot_not_found', 'Snapshot is missing.');
    reply.type('application/octet-stream');
    reply.header('ETag', `"${home.snapshotDigest}"`);
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  });

  const liveFrames = new LiveFrames();
  app.get(
    `${API_PREFIX}/homes/:homeId/events`,
    {websocket: true},
    (socket, request) => {
      let unsubscribe: (() => Promise<void>) | undefined;
      let closed = false;
      const eventQueue = new SocketWorkQueue(
        () => socket.close(1013, 'event backlog; reconnect and resync'),
        () => socket.close(4403, 'forbidden'),
      );
      try {
        const homeId = pathId(request, 'homeId');
        const query = request.query as Record<string, unknown>;
        const parsedAfter = Number(query.afterSequence ?? query.after_sequence ?? 0);
        const afterSequence =
          Number.isSafeInteger(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;
        const protobuf = socket.protocol === LIVE_PROTOBUF_SUBPROTOCOL;
        let streamSequence = afterSequence;
        const {sequence, snapshot: initial, sessionId, grant} = readViewerHome(request, (home, role, sessionId, grant, pairingExpired) => {
          const sequence = home.summary.eventSequence;
          // Pairing and lease expiry can change the view at the same cursor.
          const expiredAtCursor = sequence === afterSequence && (pairingExpired ||
            (home.edge.id !== null && effectiveEdge(home.edge).state === 'offline'));
          const send = expiredAtCursor || (protobuf ? sequence !== afterSequence : sequence > afterSequence);
          const snapshot = !send ? undefined : protobuf
            ? encodeLiveSnapshot(liveSnapshot(home, role))
            : JSON.stringify(toWire({snapshot: runtimeSnapshot(home, role)}));
          return {sequence, snapshot, sessionId, grant};
        });
        trackSession(sessionId, socket, grant);
        if (protobuf) {
          sendSocketPayload(socket,
            encodeLiveReady(homeId, sequence),
            {binary: true},
          );
          if (afterSequence > sequence) {
            sendSocketPayload(socket,
              encodeLiveResyncRequired(
                homeId,
                sequence + 1,
                sequence,
                'client_sequence_ahead',
              ),
              {binary: true},
            );
          }
        }
        if (initial !== undefined) {
          if (typeof initial === 'string') sendSocketPayload(socket, initial);
          else {
            sendSocketPayload(socket, initial, {binary: true});
            streamSequence = sequence;
          }
        }
        void eventBus
          .subscribe((event) => {
            if (
              event.homeId !== homeId ||
              socket.readyState !== socket.OPEN
            ) {
              return;
            }
            eventQueue.enqueue(async () => {
              if (closed || socket.readyState !== socket.OPEN) return;
              await repository.refresh();
              if (closed || socket.readyState !== socket.OPEN) return;
              // Reauthorize even a duplicate, but don't materialize an unused snapshot.
              const update = readViewerHome(request, (home, role, _session, current) => {
                // A JSON snapshot carries the newly authorized role. Binary snapshots omit it.
                if (!sameMembership(grant, current, !protobuf)) throw new Error('Property access changed.');
                if (!protobuf) return JSON.stringify(toWire({snapshot: runtimeSnapshot(home, role)}));
                if (event.sequence <= streamSequence) return undefined;
                return liveFrames.encode(home, event, liveSnapshot(home, role), streamSequence);
              });
              if (update === undefined) return;
              if (typeof update === 'string') {
                sendSocketPayload(socket, update);
                return;
              }
              if (update.resync) {
                sendSocketPayload(socket, encodeLiveResyncRequired(
                  homeId, streamSequence + 1, update.sequence, update.resync,
                ), {binary: true});
              }
              sendSocketPayload(socket, update.payload, {binary: true});
              streamSequence = update.sequence;
            });
          }, homeId)
          .then((stop) => {
            if (closed) return stop();
            else unsubscribe = stop;
            return undefined;
          })
          .catch(() => {
            socket.close(1011, 'subscription failed');
          });
        scheduleSocketReconnect(socket);
      } catch {
        socket.close(4403, 'forbidden');
      }
      socket.on('close', () => {
        closed = true;
        eventQueue.stop();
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
    let authenticated = false;
    let unsubscribe: (() => Promise<void>) | undefined;
    let closed = false;
    const eventQueue = new SocketWorkQueue(
      () => socket.close(1013, 'event backlog; reconnect and resync'),
      () => socket.close(4403, 'forbidden'),
    );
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
          const accessToken = message.accessToken;
          const homeId = message.homeId;
          await repository.refresh();
          if (closed || socket.readyState !== socket.OPEN) return;
          const afterSequence =
            typeof message.afterSequence === 'number' ? message.afterSequence : 0;
          const replay = repository.project(homeId, state => {
            const actor = actorForToken(accessToken, state, config.signingSecret);
            const {home, membership} = authorizedHome(state, actor.userId, homeId, 'viewer');
            return {
              sessionId: actor.sessionId, membership,
              latestSequence: home.summary.eventSequence,
              events: home.events.filter(event => event.sequence > afterSequence),
            };
          });
          trackSession(replay.sessionId, socket, replay.membership);
          clearTimeout(timer);
          authenticated = true;
          sendSocketPayload(socket,
            JSON.stringify(
              toWire({
                type: 'ready',
                homeId,
                latestSequence: replay.latestSequence,
                reconnectAfterSeconds: 720,
              }),
            ),
          );
          for (const event of replay.events) {
            sendSocketPayload(socket, JSON.stringify(toWire(event)));
          }
          const stop = await eventBus.subscribe((event) => {
            if (
              authenticated &&
              event.homeId === homeId &&
              socket.readyState === socket.OPEN
            ) {
              eventQueue.enqueue(async () => {
                if (closed || socket.readyState !== socket.OPEN) return;
                await repository.refresh();
                if (closed || socket.readyState !== socket.OPEN) return;
                repository.projectReadOnly(homeId, state => {
                  const actor = actorForToken(accessToken, state, config.signingSecret);
                  const {membership} = authorizedHome(state, actor.userId, homeId, 'viewer');
                  if (!sameMembership(replay.membership, membership)) throw new Error('Property access changed.');
                });
                sendSocketPayload(socket, JSON.stringify(toWire(event)));
              });
            }
          }, homeId);
          if (closed) await stop();
          else unsubscribe = stop;
          scheduleSocketReconnect(socket);
        } catch {
          clearTimeout(timer);
          socket.close(4403, 'forbidden');
        }
      })();
    });
    socket.on('close', () => {
      closed = true;
      eventQueue.stop();
      clearTimeout(timer);
      if (unsubscribe) void unsubscribe();
    });
  });

  app.addHook('onClose', async () => {
    stopAccessChecks();
    await refreshViewers.settled();
    await stopCommandDispatch();
    await commandDispatch.settled();
    for (const socket of edgeSockets.values()) {
      socket.close(1001, 'server shutdown');
    }
    edgeSockets.clear();
    readyByHome.clear();
    joiningByHome.clear();
    pendingHomes.clear();
    await Promise.all([
      repository.close(),
      eventBus.close(),
      snapshots.close(),
      rateLimiter.close(),
    ]);
  });
  return app;
}
