import {fetchBoundedBytes, fetchBoundedText, TransportError} from './bounded-http.js';
import {createHash, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {matchesLightMode, type AutoReturn, type ReviewedOverride} from '../../shared/light-overrides.js';
import type {
  ActivationReadiness,
  AuthTokens,
  CameraStatus,
  CurrentUser,
  DiscoveredCamera,
  EdgeStatus,
  HomeSummary,
  LightOverrideMode,
  LightRuntimeState,
  RuntimeSnapshot,
  SectionKind,
  SectionOccupancy,
  OccupancyReconciliationReceipt,
} from '../../shared/contracts.js';
import {parseAccount, parseAuthenticatorReplaced, parseAuthenticatorReplacement, parseAuthenticatorReplacementStatus,
  parseAuthenticatorSetup, parseAcceptedInvitation, parseHouseholdAccess, parseInvitationWithdrawn, parseIssuedInvitation,
  parseMemberRemoved, personalExport, type AccountHousehold, type AccountOverview} from '../../shared/account.js';
import {confirmRetiredSelection, type RetirementReview} from '../../shared/light-selection.js';
import {parseOccupancyCorrections, parseOccupancyReceipt} from '../../shared/occupancy.js';
import {activationExamples} from '../../shared/activation.js';
import {observeFreshness} from './live-freshness.js';
import {decodePlan, decodeSight, type RoomPlan, type SightReport} from './room-plan.js';
import {performance} from 'node:perf_hooks';
import {fromWire, toWire} from '../../shared/wire.js';
import {
  HomeLiveStream,
  type HomeLiveSocketFactory,
  type HomeLiveStreamHandlers,
  type HomeLiveSubscription,
} from './home-live-stream.js';
import {openBrowser} from './processes.js';
import type {RuntimePaths} from './platform-paths.js';
import {
  SessionStore,
  UnreadableSessionError,
  type CliSession,
  type LocalEdgeSessionBinding,
  type LocalPauseGrant,
  type SessionUpdateOptions,
} from './session-store.js';

const API_PREFIX = '/api/v2';
const unconfirmedLogout = ' Server sign-out was not confirmed. Check Active sessions in Account details.';

type SignedInSession = CliSession & {readonly tokens: AuthTokens};
export type CountReview = {readonly worldRevision: number; readonly count: number; readonly edgeId?: string | null};
type CountReceipt = OccupancyReconciliationReceipt & {readonly cleanupWarning?: string};

// Compare the actual profile under the file lock, even if another window
// changed servers. Pending approvals must never retain its credentials.
function loginIdentity({endpoint, authGeneration, tokens}: CliSession) {
  return {endpoint, authGeneration, signedIn: !!tokens};
}

type LoginIdentity = ReturnType<typeof loginIdentity>;
type LoginGrant = AuthTokens & {readonly confirmationRequired?: boolean};

function sameLogin(current: LoginIdentity, expected: LoginIdentity) {
  return current.endpoint === expected.endpoint && current.authGeneration === expected.authGeneration &&
    current.signedIn === expected.signedIn;
}

function assertSessionIdentity(current: CliSession, expected: CliSession): asserts current is SignedInSession {
  if (current.endpoint !== expected.endpoint || current.authGeneration !== expected.authGeneration || !current.tokens || !expected.tokens) {
    throw new ControlPlaneError(401, 'session_changed', 'The session changed while the request was pending.');
  }
}

export class ControlPlaneError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function temporaryReadFailure(error: unknown): error is Error {
  return error instanceof TransportError || (error instanceof ControlPlaneError &&
    [408, 429, 500, 502, 503, 504].includes(error.statusCode));
}

class LocalRevisionConflict extends ControlPlaneError {
  constructor(readonly current: unknown) {
    super(409, 'revision_conflict', 'The local configuration changed. Review its current revision.');
  }
}

export function isAccessLoss(error: unknown): error is ControlPlaneError {
  return error instanceof ControlPlaneError &&
    ['home_access_lost', 'session_ended', 'signed_out', 'session_changed', 'session_cleanup_failed'].includes(error.code);
}

export interface DeviceAuthorization {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface LocalEdgeBinding {
  readonly homeId: string;
  readonly endpoint: string;
}

export type LocalPauseTarget = LocalPauseGrant & {readonly generation: string; readonly origin: string};

function sameBinding(a: LocalEdgeSessionBinding | undefined, b: LocalEdgeSessionBinding) {
  return a?.generation === b.generation && a?.endpoint === b.endpoint && a.token === b.token;
}

function boundHomes(session: CliSession) {
  return Object.keys({...session.localEdges, ...session.pendingBindings});
}

function bindingGenerations(session: CliSession, ids: readonly string[]) {
  return ids.flatMap(id => {
    const binding = session.localEdges?.[id];
    return [binding?.pause ? binding.generation : undefined, session.pendingBindings?.[id]];
  }).filter(id => id !== undefined);
}

function ownerGrant(session: CliSession, snapshot: RuntimeSnapshot): LocalPauseGrant | undefined {
  const {homeId, home, edge, eventSequence} = snapshot;
  if (!session.authGeneration || !session.tokens || !homeId || home.id !== homeId || edge.homeId !== homeId ||
      home.role !== 'owner' || typeof home.name !== 'string' || !home.name.trim() ||
      typeof home.householdId !== 'string' || !home.householdId ||
      typeof edge.id !== 'string' || !edge.id.trim() ||
      !Number.isSafeInteger(eventSequence) || eventSequence < 0 || eventSequence !== home.eventSequence) return;
  return {login: session.authGeneration, coordinator: session.endpoint, homeId, householdId: home.householdId,
    edgeId: edge.id, name: home.name, eventSequence};
}

function pauseTarget(session: CliSession, homeId: string): LocalPauseTarget | undefined {
  const binding = session.localEdges?.[homeId];
  const grant = binding?.pause;
  // Losing the coordinator must not force access-token renewal. The outer
  // sign-in lifetime bounds recovery and an observed denial ends it earlier.
  if (!grant || !binding.generation || !session.tokens ||
      !(Date.parse(session.tokens.refreshTokenExpiresAt) > Date.now()) ||
      grant.login !== session.authGeneration || grant.coordinator !== session.endpoint || grant.homeId !== homeId) return;
  return {...grant, generation: binding.generation, origin: binding.endpoint};
}

function assertPauseTarget(session: CliSession, expected: LocalPauseTarget) {
  const current = pauseTarget(session, expected.homeId);
  if (!current || current.generation !== expected.generation || current.login !== expected.login ||
      current.coordinator !== expected.coordinator || current.edgeId !== expected.edgeId || current.origin !== expected.origin ||
      current.householdId !== expected.householdId) {
    throw new ControlPlaneError(409, 'local_access_changed',
      'Local access changed. Reopen Properties and check the controller before reviewing a pause.');
  }
}

export interface MobilePairing {
  readonly homeId: string;
  readonly endpoint: string;
  readonly pairingId: string;
  readonly pairingCode: string;
  readonly expiresAt: string;
  readonly edgeFingerprint: string;
}

function mobileSession(value: unknown) {
  if (!value || typeof value !== 'object' ||
      !('sessionId' in value) || typeof value.sessionId !== 'string' || !/^[\w-]{1,128}$/u.test(value.sessionId) ||
      !('deviceFingerprint' in value) || typeof value.deviceFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(value.deviceFingerprint) ||
      !('active' in value) || typeof value.active !== 'boolean' ||
      !('createdAt' in value) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      !('expiresAt' in value) || typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))) {
    throw new Error('The controller returned an invalid phone session. Refresh Paired phones.');
  }
  const {sessionId, deviceFingerprint, active, createdAt, expiresAt} = value;
  const revokedAt = 'revokedAt' in value ? value.revokedAt : undefined;
  if (revokedAt !== undefined && (active || typeof revokedAt !== 'string' || !Number.isFinite(Date.parse(revokedAt)))) {
    throw new Error('The controller returned an invalid revocation. Refresh Paired phones.');
  }
  return {sessionId, deviceFingerprint, active, createdAt, expiresAt, revokedAt};
}

export interface CameraDiscoveryResult {
  readonly cameras: readonly DiscoveredCamera[];
  readonly discoveryState: string;
  readonly source: 'local_edge' | 'control_plane';
  readonly edgeEndpoint?: string;
}

export interface CameraSourceInput {
  readonly sourceAddress: string;
  readonly username?: string;
  readonly password?: string;
  readonly profileToken?: string;
  readonly displayName?: string;
  readonly profile?: 'T' | 'S' | 'manual';
}

export interface CameraConnectionResult {
  readonly camera: CameraStatus;
  readonly localEdge: LocalEdgeBinding;
  readonly edgeState: CameraStatus['state'];
}

export interface HomeAssistantLightCandidate {
  readonly entityId: string;
  readonly name: string;
  readonly reportedState: 'on' | 'off' | 'unknown' | 'unavailable';
  readonly connected: boolean;
  readonly observedAt: number;
  readonly selectionAttestation: {
    readonly payload: string;
    readonly signature: string;
  };
}

export interface LightCandidateResult {
  readonly lights: readonly HomeAssistantLightCandidate[];
  readonly source: 'local_edge';
  readonly edgeEndpoint: string;
}

interface FixtureSelection {
  readonly edgeId: string;
  readonly configRevision: number;
  readonly candidate: HomeAssistantLightCandidate;
}

export interface HomeAssistantConnectionStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly state:
    | 'unconfigured'
    | 'connecting'
    | 'online'
    | 'degraded'
    | 'auth_error';
  readonly reconnectAttempt: number;
}

export interface CameraAlignment {
  readonly correspondences: readonly {
    readonly imageX: number;
    readonly imageY: number;
    readonly worldX: number;
    readonly worldY?: number;
    readonly worldZ: number;
  }[];
  readonly floorY: number;
  readonly forwardWorld: readonly [number, number, number];
  readonly imageSpace?: 'rtmo_640' | 'source';
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  readonly sightPolicy?: 'reachable' | 'in_view';
}

export interface ManagedHomeClient {
  readonly endpoint: string;
  authenticated(): Promise<boolean>;
  beginDeviceLogin(): Promise<DeviceAuthorization>;
  pollDeviceLogin(
    authorization: DeviceAuthorization,
    timeoutSeconds?: number,
  ): Promise<void>;
  logout(): Promise<void>;
  whoami(): Promise<CurrentUser>;
  listHomes(): Promise<readonly HomeSummary[]>;
  createHome(input: {
    readonly name: string;
    readonly householdId?: string;
  }): Promise<RuntimeSnapshot>;
  setHomeLifecycle(
    lifecycle: 'shadow' | 'active',
    homeId?: string,
    reviewedRevision?: number,
    reviewedWorldRevision?: number,
  ): Promise<HomeSummary>;
  selectHome(homeId: string): Promise<HomeSummary>;
  selectedHome(explicit?: string): Promise<string>;
  homeStatus(homeId?: string): Promise<RuntimeSnapshot>;
  streamHome(
    homeId: string,
    initialSnapshot: RuntimeSnapshot,
    handlers: HomeLiveStreamHandlers,
  ): HomeLiveSubscription;
  edgeStatus(homeId?: string): Promise<EdgeStatus>;
  pairEdge(homeId?: string, reviewedRevision?: number): Promise<{
    readonly pairingId: string;
    readonly pairingCode: string;
    readonly expiresAt: string;
    readonly home: HomeSummary;
  }>;
  releaseEdge(homeId?: string, reviewedRevision?: number): Promise<HomeSummary>;
  connectLocalEdge(
    homeId: string,
    endpoint: string,
    token: string,
  ): Promise<LocalEdgeBinding>;
  configureHomeAssistant(
    input: {
      readonly baseUrl: string;
      readonly accessToken: string;
    },
    homeId?: string,
  ): Promise<HomeAssistantConnectionStatus>;
  createMobilePairing(homeId?: string): Promise<MobilePairing>;
  listCameras(homeId?: string): Promise<readonly CameraStatus[]>;
  discoverCameras(homeId?: string): Promise<CameraDiscoveryResult>;
  connectCamera(
    cameraId: string,
    source: CameraSourceInput,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<CameraConnectionResult>;
  calibrateCamera(
    cameraId: string,
    calibration: CameraAlignment,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<CameraStatus>;
  removeCamera(
    cameraId: string,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<{readonly removed: boolean; readonly cameraId: string}>;
  setCameraCloudInference(
    cameraId: string,
    enabled: boolean,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<CameraStatus>;
  lightCandidates(homeId?: string): Promise<LightCandidateResult>;
  listLights(homeId?: string): Promise<readonly LightRuntimeState[]>;
  addLight(
    input: {
      readonly entityId: string;
      readonly displayName: string;
    },
    homeId?: string,
    selection?: FixtureSelection,
  ): Promise<LightRuntimeState>;
  assignLight(
    lightId: string,
    zoneIds: readonly string[],
    managed: boolean,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<LightRuntimeState>;
  classifyLight(
    lightId: string,
    classification: SectionKind,
    inferredOccupancyEligible: boolean,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<LightRuntimeState>;
  setLight(
    lightId: string,
    mode: Extract<LightOverrideMode, 'forced_on' | 'forced_off'>,
    homeId?: string,
    reviewedRevision?: number,
    reviewedMode?: LightOverrideMode,
    options?: {returnToAuto?: AutoReturn; overrideId?: string | null},
  ): Promise<LightRuntimeState>;
  resumeAuto(lightId: string, homeId?: string, reviewedRevision?: number, reviewedMode?: LightOverrideMode,
    overrideId?: string | null): Promise<LightRuntimeState>;
  listOccupancy(homeId?: string): Promise<readonly SectionOccupancy[]>;
  clearOccupancy(
    sectionId: string,
    homeId?: string,
    review?: CountReview,
  ): Promise<CountReceipt>;
  reconcileOccupancy(sectionId: string, count: number, homeId: string, review: CountReview): Promise<CountReceipt>;
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly body?: unknown;
  readonly authenticated?: boolean;
  readonly mutation?: boolean;
  readonly retry?: boolean | 'refresh-only';
  readonly idempotencyKey?: string;
}

interface LocalRequestOptions {
  readonly timeoutMilliseconds?: number;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly mutation?: boolean;
  readonly expectedConfigRevision?: number;
  readonly idempotencyKey?: string;
}

function normalizedEndpoint(endpoint: string): string {
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('LUMEN_CONTROL_URL must use http or https.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('LUMEN_CONTROL_URL cannot contain credentials, a query, or a fragment.');
  }
  return parsed.toString().replace(/\/+$/u, '');
}

function normalizedLocalEdgeEndpoint(endpoint: string): string {
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'https:') {
    throw new Error('The local edge endpoint must use https.');
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new Error(
      'The local edge endpoint must be an HTTPS origin without credentials, path, query, or fragment.',
    );
  }
  return parsed.origin;
}

function needsSharedAddress(endpoint: string) {
  // URL canonicalizes short IPv4 addresses and maps IPv6 to its compressed form.
  const host = new URL(endpoint).hostname.replace(/\.$/u, '');
  return ['localhost', '0.0.0.0', '[::]', '[::1]', '[::ffff:0:0]'].includes(host) || host.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/u.test(host) || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/u.test(host);
}

function normalizedLocalEdgeToken(token: string): string {
  const value = token.trim();
  if (
    value.length < 16 ||
    value.length > 4_096 ||
    value.includes('\r') ||
    value.includes('\n')
  ) {
    throw new Error('The local edge token is invalid.');
  }
  return value;
}

function localDiscoveryName(
  scopes: readonly string[],
  kind: 'name' | 'hardware' | 'manufacturer',
): string | undefined {
  const marker = `/${kind}/`;
  const scope = scopes.find((candidate) => candidate.includes(marker));
  if (!scope) return undefined;
  const value = scope.slice(scope.indexOf(marker) + marker.length);
  try {
    return decodeURIComponent(value).replaceAll('_', ' ');
  } catch {
    return value.replaceAll('_', ' ');
  }
}

function localHostHint(xaddrs: readonly string[]): string {
  for (const address of xaddrs) {
    try {
      return new URL(address).host;
    } catch {
      // Continue until a valid discovery address is found.
    }
  }
  return 'local network';
}

function tokensExpired(tokens: AuthTokens): boolean {
  return new Date(tokens.accessTokenExpiresAt).getTime() <= Date.now() + 5_000;
}

export class HttpControlPlaneClient implements ManagedHomeClient {
  readonly endpoint: string;
  readonly #sessions: SessionStore;
  readonly #fetch: typeof fetch;
  readonly #requestTimeoutMilliseconds: number;
  readonly #liveSocketFactory: HomeLiveSocketFactory | undefined;
  readonly #liveReconnectDelayMilliseconds: number | undefined;
  #refreshInFlight: {
    readonly original: SignedInSession;
    readonly renewal: Promise<AuthTokens>;
    readonly published: Promise<CliSession>;
  } | undefined;
  #sessionChanges: Promise<void> = Promise.resolve();
  #authGeneration = 0;
  #propertyLogin: LoginIdentity | undefined;
  readonly #unreachable = new WeakMap<TransportError, LoginIdentity>();
  #lastBindingCheck: {homeId: string; generation: string | undefined; until: number} | undefined;
  readonly #deviceRequests = new WeakMap<DeviceAuthorization, LoginIdentity>();
  #replacement: {id: string; authGeneration: string | undefined} | undefined;
  #deletedSession: (Pick<CliSession, 'endpoint' | 'authGeneration'> & {retired: readonly string[]}) | undefined;

  constructor(options: {
    readonly endpoint: string;
    readonly sessionStore: SessionStore;
    readonly fetchImplementation?: typeof fetch;
    readonly requestTimeoutMilliseconds?: number;
    readonly liveSocketFactory?: HomeLiveSocketFactory;
    readonly liveReconnectDelayMilliseconds?: number;
  }) {
    this.endpoint = normalizedEndpoint(options.endpoint);
    this.#sessions = options.sessionStore;
    this.#fetch = options.fetchImplementation ?? fetch;
    this.#requestTimeoutMilliseconds = options.requestTimeoutMilliseconds ?? 30_000;
    this.#liveSocketFactory = options.liveSocketFactory;
    this.#liveReconnectDelayMilliseconds =
      options.liveReconnectDelayMilliseconds;
  }

  async #clearDeletedSession(): Promise<void> {
    const deleted = this.#deletedSession;
    if (!deleted) return;
    try {
      await this.#sessions.clearIfCurrent(deleted, deleted.retired);
      if (this.#deletedSession === deleted) this.#deletedSession = undefined;
    } catch {
      throw new Error('Account deleted. Unlock the credential store and reopen Account to remove local credentials.');
    }
  }

  async #storedSession(): Promise<CliSession> {
    await this.#clearDeletedSession();
    return this.#sessions.load(this.endpoint);
  }

  #forEndpoint(session: CliSession): CliSession {
    try {
      if (normalizedEndpoint(session.endpoint) === this.endpoint) return session;
    } catch {
      // An invalid saved endpoint cannot authorize the configured control plane.
    }
    return {endpoint: this.endpoint};
  }

  async #session(): Promise<CliSession> {
    return this.#forEndpoint(await this.#storedSession());
  }

  // A second window can change the shared login without changing home ID or role.
  async #propertySession(loaded?: CliSession): Promise<CliSession> {
    const session = loaded ?? await this.#session();
    if (this.#propertyLogin && !sameLogin(loginIdentity(session), this.#propertyLogin)) {
      throw new ControlPlaneError(401, 'session_changed', 'The sign-in changed. Reopen the property and review it again.');
    }
    return session;
  }

  #updateSession(update: (session: CliSession) => CliSession, options: SessionUpdateOptions = {}) {
    return this.#updateStoredSession(saved => update(this.#forEndpoint(saved)), options);
  }

  #updateStoredSession(update: (saved: CliSession) => CliSession, options: SessionUpdateOptions = {}) {
    const result = this.#sessionChanges.then(() =>
      this.#sessions.update(this.endpoint, update, options));
    this.#sessionChanges = result.then(() => undefined, () => undefined);
    return result;
  }

  // A denial learned by another Studio window must also fence a pending
  // offline review. Merge only the affected bindings of this exact login.
  async #retireBindings(session: CliSession, ids: readonly string[], remove = false) {
    const affected = ids.filter(id => session.pendingBindings?.[id] ||
      (session.localEdges?.[id] && (remove || session.localEdges[id].pause !== null)));
    if (!affected.length) return session;
    return this.#updateSession(current => {
      assertSessionIdentity(current, session);
      const localEdges = {...current.localEdges};
      const pendingBindings = {...current.pendingBindings};
      for (const id of affected) {
        if (pendingBindings[id] === session.pendingBindings?.[id]) delete pendingBindings[id];
        const prior = session.localEdges?.[id];
        const binding = localEdges[id];
        if (!prior || !binding || !sameBinding(binding, prior)) continue;
        if (remove) delete localEdges[id];
        else localEdges[id] = {...binding, generation:randomUUID(), pause:null};
      }
      return {...current, localEdges, pendingBindings};
    }, {denyOnStorageFailure: bindingGenerations(session, affected)});
  }

  async #checkDenial(session: CliSession, path: string, status: number, code?: string) {
    if (!session.localEdges && !session.pendingBindings) return;
    if ((status === 401 && (code === 'account_disabled' || code === 'session_revoked')) ||
        (status === 403 && path === '/homes')) {
      await this.#retireBindings(session, boundHomes(session));
      return;
    }
    const home = /^\/homes\/([^/]+)/u.exec(path)?.[1];
    if (home && (status === 403 || (status === 404 && code === 'home_not_found'))) {
      const inaccessible = path === '/homes/' + home || path === '/homes/' + home + '/runtime';
      await this.#retireBindings(session, [decodeURIComponent(home)], inaccessible || code === 'home_not_found');
    }
  }

  async #checkLocalDenial(binding: LocalEdgeSessionBinding, status: number, code?: unknown) {
    if (!binding.pause || (status !== 401 && status !== 403 && code !== 'controller_changed')) return;
    const session = await this.#session();
    const id = binding.pause.homeId;
    if (sameBinding(session.localEdges?.[id], binding)) await this.#retireBindings(session, [id]);
  }

  async #propertyRead<T>(path: string, session: CliSession) {
    try {
      return await this.#request<T>(path, {}, undefined, session);
    } catch (error) {
      if (error instanceof TransportError) this.#unreachable.set(error, loginIdentity(session));
      throw error;
    }
  }

  async #refresh(session: CliSession): Promise<CliSession> {
    const joining = this.#refreshInFlight?.published;
    if (joining) {
      const refreshed = await joining;
      assertSessionIdentity(refreshed, session);
      return refreshed;
    }
    const current = await this.#session();
    assertSessionIdentity(current, session);
    if (this.#refreshInFlight) {
      const refreshed = await this.#refreshInFlight.published;
      assertSessionIdentity(refreshed, session);
      return refreshed;
    }
    if (
      session.tokens &&
      current.tokens &&
      current.tokens.refreshToken !== session.tokens.refreshToken
    ) {
      return current;
    }
    const renewal = this.#request<AuthTokens>('/auth/refresh', {
      method: 'POST', body: {refreshToken: current.tokens.refreshToken}, authenticated: false, retry: false,
    });
    const refresh = {original: current, renewal, published: this.#publishRefresh(current, renewal)};
    this.#refreshInFlight = refresh;
    try {
      return await refresh.published;
    } finally {
      if (this.#refreshInFlight === refresh) {
        this.#refreshInFlight = undefined;
      }
    }
  }

  async #endRejectedSession(session: CliSession): Promise<never> {
    try {
      await this.#updateSession(current => {
        assertSessionIdentity(current, session);
        if (current.tokens?.refreshToken !== session.tokens?.refreshToken) {
          throw new ControlPlaneError(409, 'token_rotated', 'The session was renewed. Retry the request.');
        }
        return {endpoint: this.endpoint, authGeneration: randomUUID()};
      }, {denyOnStorageFailure: bindingGenerations(session, boundHomes(session))});
    } catch (error) {
      if (error instanceof ControlPlaneError) throw error;
      throw new ControlPlaneError(401, 'session_cleanup_failed',
        'This session ended. Unlock your credential store and sign out to clear the saved credentials.');
    }
    throw new ControlPlaneError(401, 'session_ended', 'This session ended. Sign in again to continue.');
  }

  async #publishRefresh(session: SignedInSession, renewal: Promise<AuthTokens>): Promise<CliSession> {
    const generation = this.#authGeneration;
    let tokens: AuthTokens;
    try {
      tokens = await renewal;
    } catch (error) {
      if (!(error instanceof ControlPlaneError) || error.statusCode !== 401 ||
          !['invalid_refresh_token', 'account_disabled', 'session_revoked'].includes(error.code)) throw error;
      // Another process may already have exchanged this single-use token.
      // Never adopt an unrelated login or retry with the same rejected bearer.
      if (error.code === 'invalid_refresh_token' && session.authGeneration && generation === this.#authGeneration) {
        const current = await this.#session();
        assertSessionIdentity(current, session);
        if (current.tokens.refreshToken !== session.tokens.refreshToken &&
            current.tokens.accessToken !== session.tokens.accessToken && !tokensExpired(current.tokens)) return current;
      }
      return this.#endRejectedSession(session);
    }
    if (!tokens?.accessToken || !tokens.refreshToken ||
        !Number.isFinite(Date.parse(tokens.accessTokenExpiresAt)) || !Number.isFinite(Date.parse(tokens.refreshTokenExpiresAt))) {
      throw new ControlPlaneError(502, 'invalid_response', 'The server did not renew the session.');
    }
    return this.#updateSession((current) => {
      if (generation !== this.#authGeneration || current.authGeneration !== session.authGeneration ||
          current.tokens?.refreshToken !== session.tokens?.refreshToken) {
        throw new ControlPlaneError(401, 'signed_out', 'The session was signed out.');
      }
      return {...current, endpoint: this.endpoint, tokens};
    });
  }

  async #request<T>(
    path: string,
    options: RequestOptions = {},
    expectedSession?: CliSession,
    reservedSession?: CliSession,
  ): Promise<T> {
    const authenticated = options.authenticated !== false;
    // Public auth calls carry their own proof. Session identity is checked by
    // login/refresh publication, without reopening the OS provider on each poll.
    let session: CliSession = authenticated
      ? reservedSession ?? await (path.startsWith('/homes/') ? this.#propertySession() : this.#session())
      : {endpoint: this.endpoint};
    if (expectedSession) assertSessionIdentity(session, expectedSession);
    if (authenticated && session.tokens && tokensExpired(session.tokens)) {
      session = await this.#refresh(session);
    }
    if (authenticated && !session.tokens) {
      throw new ControlPlaneError(401, 'signed_out', 'Sign in to LumenSight first.');
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (authenticated && session.tokens) {
      headers.Authorization = `Bearer ${session.tokens.accessToken}`;
    }
    const idempotencyKey = options.mutation
      ? options.idempotencyKey ?? randomUUID()
      : undefined;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const {response, text: raw} = await fetchBoundedText(this.#fetch, `${this.endpoint}${API_PREFIX}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body !== undefined
        ? {body: JSON.stringify(toWire(options.body))}
        : {}),
    }, this.#requestTimeoutMilliseconds).catch((error: unknown) => {
      if (!(error instanceof TypeError)) throw error;
      const next = options.method && options.method !== 'GET'
        ? 'The result is unconfirmed. Check the current state before submitting again.'
        : 'Retry when you’re connected.';
      throw new TransportError('Could not reach the coordinator. Check your connection and server address. ' + next);
    });
    let decoded: unknown;
    try {
      decoded = raw.length > 0 ? fromWire(JSON.parse(raw) as unknown) : undefined;
    } catch {
      if (authenticated) await this.#checkDenial(session, path, response.status);
      throw new ControlPlaneError(
        response.status,
        'invalid_response',
        'The control plane returned an invalid response.',
      );
    }
    if (!response.ok) {
      const error =
        typeof decoded === 'object' && decoded !== null && 'error' in decoded
          ? (decoded as {
              error?: {code?: unknown; message?: unknown; details?: {blockers?: unknown}};
            }).error
          : undefined;
      const code =
        typeof error?.code === 'string' ? error.code : 'request_failed';
      const message =
        typeof error?.message === 'string'
          ? error.message
          : `Control plane request failed (${response.status}).`;
      if (authenticated) await this.#checkDenial(session, path, response.status, code);
      if (
        response.status === 401 && code !== 'invalid_invitation' &&
        authenticated &&
        options.retry !== false &&
        session.tokens
      ) {
        await this.#refresh(session);
        if (options.retry === 'refresh-only') {
          throw new ControlPlaneError(401, 'session_renewed', 'The session was renewed. Confirm the action again.');
        }
        return this.#request<T>(path, {
          ...options,
          retry: false,
          ...(idempotencyKey ? {idempotencyKey} : {}),
        }, expectedSession ?? session);
      }
      if (response.status === 401 && authenticated && options.retry === false &&
          ['session_revoked', 'account_disabled', 'unauthorized'].includes(code)) {
        return this.#endRejectedSession(session);
      }
      const blockers = error?.details?.blockers;
      const reasons = Array.isArray(blockers)
        ? blockers.filter((item): item is string => typeof item === 'string').slice(0, 24)
        : [];
      throw new ControlPlaneError(response.status, code,
        reasons.length ? `${message}\n${reasons.map(item => item.replaceAll('_', ' ')).join('\n')}` : message);
    }
    if ((session.localEdges || session.pendingBindings) && decoded && typeof decoded === 'object' &&
        'id' in decoded && typeof decoded.id === 'string' && path === '/homes/' + decoded.id &&
        (('role' in decoded && decoded.role !== 'owner') ||
          ('householdId' in decoded && session.localEdges?.[decoded.id]?.pause &&
            decoded.householdId !== session.localEdges[decoded.id]?.pause?.householdId))) {
      await this.#retireBindings(session, [decoded.id]);
    }
    return decoded as T;
  }

  async #localRequest<T>(
    binding: LocalEdgeSessionBinding,
    path: string,
    options: LocalRequestOptions = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${binding.token}`,
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.mutation) headers['Idempotency-Key'] = options.idempotencyKey ?? randomUUID();
    if (options.expectedConfigRevision !== undefined) {
      headers['If-Config-Revision'] = String(options.expectedConfigRevision);
    }
    let response: Response;
    let raw: string;
    try {
      const received = await fetchBoundedText(
        this.#fetch,
        `${binding.endpoint}${API_PREFIX}${path}`,
        {
          method: options.method ?? 'GET',
          headers,
          ...(options.body !== undefined
            ? {body: JSON.stringify(toWire(options.body))}
            : {}),
        },
        options.timeoutMilliseconds ?? this.#requestTimeoutMilliseconds,
      );
      response = received.response;
      raw = received.text;
    } catch {
      throw new ControlPlaneError(
        503,
        'local_edge_unreachable',
        'The bound local edge could not be reached securely.',
      );
    }
    let decoded: unknown;
    try {
      decoded = raw.length > 0 ? fromWire(JSON.parse(raw) as unknown) : undefined;
    } catch {
      await this.#checkLocalDenial(binding, response.status);
      throw new ControlPlaneError(
        response.status,
        'invalid_local_edge_response',
        'The local edge returned an invalid response.',
      );
    }
    if (!response.ok) {
      const error = decoded && typeof decoded === 'object' && 'error' in decoded &&
        decoded.error && typeof decoded.error === 'object' && 'code' in decoded.error ? decoded.error : undefined;
      await this.#checkLocalDenial(binding, response.status, error?.code);
      if (response.status === 409 && error?.code === 'revision_conflict' && 'current' in error) {
        throw new LocalRevisionConflict(error.current);
      }
      throw new ControlPlaneError(
        response.status,
        typeof error?.code === 'string'
          ? error.code
          : 'local_edge_request_failed',
        `The local edge rejected the request (${response.status}).`,
      );
    }
    return decoded as T;
  }

  async #requiredLocalBinding(
    homeId: string,
    session?: CliSession,
  ): Promise<LocalEdgeSessionBinding> {
    const binding = (await this.#propertySession(session)).localEdges?.[homeId];
    if (!binding) {
      throw new ControlPlaneError(
        428,
        'local_edge_binding_required',
        'An Owner must bind this property’s local HTTPS controller on this device first.',
      );
    }
    return binding;
  }

  async #localHome(
    binding: LocalEdgeSessionBinding,
    homeId: string,
  ): Promise<{
    readonly id: string;
    readonly configRevision: number;
  }> {
    const response = await this.#localRequest<{
      readonly homes: readonly {
        readonly id: string;
        readonly configRevision: number;
      }[];
    }>(binding, '/homes');
    const home = response.homes.find((candidate) => candidate.id === homeId);
    if (!home) {
      throw new ControlPlaneError(
        403,
        'local_edge_home_mismatch',
        'The local edge is not assigned to the requested home.',
      );
    }
    return home;
  }

  async #requireCloudHomeRole(
    homeId: string,
    minimum: 'owner' | 'manager',
    session?: CliSession,
  ): Promise<HomeSummary> {
    if (session && !session.tokens) throw new ControlPlaneError(401, 'signed_out', 'Sign in to LumenSight first.');
    const home = await this.#request<HomeSummary>(`/homes/${homeId}`, {}, session);
    if (home.id !== homeId) throw new Error('The response belongs to another property.');
    const rank = home.role === 'owner' ? 3 : home.role === 'manager' ? 2 : 1;
    const required = minimum === 'owner' ? 3 : 2;
    if (rank < required) {
      throw new ControlPlaneError(
        403,
        'forbidden',
        `${minimum === 'owner' ? 'Owner' : 'Manager'} access is required.`,
      );
    }
    return home;
  }

  async #revision(homeId: string): Promise<number> {
    const home = await this.#request<HomeSummary>(`/homes/${homeId}`);
    return home.configRevision;
  }

  async authenticated(): Promise<boolean> {
    return (await this.#session()).tokens !== undefined;
  }

  async registerOwner(email: string, password: string, householdName: string) {
    return this.#enrollment('/auth/register', {email, password, householdName});
  }

  async restartOwnerEnrollment(email: string, password: string) {
    return this.#enrollment('/auth/totp/restart', {email, password});
  }

  async #enrollment(path: string, body: Record<string, string>) {
    await this.#sessions.verifyProtection();
    const setup = await this.#request<unknown>(path, {method: 'POST', authenticated: false, body}).catch((error: unknown) => {
      if (error instanceof ControlPlaneError && error.code === 'email_exists') {
        throw new Error('Email already in use. Sign in or finish enrollment. If you lost the setup key before verification, choose Restart authenticator enrollment in Account.');
      }
      if (error instanceof ControlPlaneError && error.statusCode >= 400 && error.statusCode < 500) throw error;
      throw new Error('Setup was not confirmed. Check your connection. If the account was created without a setup key, choose Restart authenticator enrollment in Account.');
    });
    try { return parseAuthenticatorSetup(setup); }
    catch { throw new Error('Setup details were incomplete. Choose Restart authenticator enrollment in Account.'); }
  }

  async prepareAuthenticatorReplacement() {
    const session = await this.#session();
    const reply = await this.#request<unknown>('/auth/totp/replacement',
      {method: 'POST', body: {}, retry: 'refresh-only'}, session);
    assertSessionIdentity(await this.#session(), session);
    const setup = parseAuthenticatorReplacement(reply);
    if (Date.parse(setup.expiresAt) <= Date.now()) throw new Error('This setup expired. Request a new setup key.');
    this.#replacement = {id: setup.replacementId, authGeneration: session.authGeneration};
    return setup;
  }

  #forgetReplacement(id: string) {
    if (this.#replacement?.id === id) this.#replacement = undefined;
  }

  async #replacementSession(id: string) {
    const session = await this.#session();
    if (!this.#replacement || this.#replacement.id !== id) {
      throw new Error('This setup changed. Reopen Account details for a new setup key.');
    }
    if (!session.tokens || session.authGeneration !== this.#replacement.authGeneration) {
      throw new ControlPlaneError(401, 'session_changed', 'The session changed. Reopen Account details.');
    }
    return session;
  }

  async checkAuthenticatorReplacement(replacementId: string): Promise<'replaced' | 'unconfirmed'> {
    const session = await this.#replacementSession(replacementId);
    try {
      const reply = await this.#request<unknown>('/auth/totp/replacement/status',
        {method: 'POST', body: {replacementId}, retry: 'refresh-only'}, session);
      assertSessionIdentity(await this.#session(), session);
      if (parseAuthenticatorReplacementStatus(reply) === 'replaced') {
        this.#forgetReplacement(replacementId);
        return 'replaced';
      }
    } catch (error) {
      if (isAccessLoss(error)) throw error;
      assertSessionIdentity(await this.#session(), session);
    }
    return 'unconfirmed';
  }

  async replaceAuthenticator(replacementId: string, password: string, code: string,
      newCode: string): Promise<'replaced' | 'unconfirmed' | 'expired'> {
    const session = await this.#replacementSession(replacementId);
    try {
      const reply = await this.#request<unknown>('/auth/totp/replace',
        {method: 'POST', body: {replacementId, password, code, newCode}, retry: 'refresh-only'}, session);
      assertSessionIdentity(await this.#session(), session);
      parseAuthenticatorReplaced(reply);
      this.#forgetReplacement(replacementId);
      return 'replaced';
    } catch (error) {
      if (isAccessLoss(error)) throw error;
      assertSessionIdentity(await this.#session(), session);
      if (error instanceof ControlPlaneError && error.statusCode >= 400 && error.statusCode < 500 &&
          error.statusCode !== 408 && error.code !== 'invalid_response') {
        if (error.code === 'replacement_changed') {
          this.#forgetReplacement(replacementId);
          return 'expired';
        }
        if (error.code === 'session_renewed') throw new Error('The session was renewed. Confirm the action again.');
        if (error.code === 'invalid_new_totp') throw new Error('Enter the current code from the new authenticator.');
        if (error.code === 'confirmation_failed') throw new Error('Check your password and current authenticator or unused recovery code.');
        if (error.statusCode === 429) throw new Error('Too many attempts. Wait a minute before trying again.');
        throw new Error('Confirmation was refused. Check your sign-in and try again.');
      }
      // A transport error or malformed acknowledgement can arrive after the old codes were retired.
      return this.checkAuthenticatorReplacement(replacementId);
    }
  }

  async cancelAuthenticatorReplacement(replacementId: string) {
    const session = await this.#replacementSession(replacementId);
    try {
      const reply = await this.#request<unknown>('/auth/totp/replacement',
        {method: 'DELETE', body: {replacementId}, retry: 'refresh-only'}, session);
      assertSessionIdentity(await this.#session(), session);
      return !!reply && typeof reply === 'object' && 'cancelled' in reply && reply.cancelled === true;
    } catch (error) {
      if (isAccessLoss(error)) throw error;
      assertSessionIdentity(await this.#session(), session);
      return false;
    } finally {
      this.#forgetReplacement(replacementId);
    }
  }

  async #desktopLoginIdentity() {
    const stored = await this.#storedSession();
    if (this.#forEndpoint(stored).tokens) throw new Error('Sign out before signing in to another account.');
    await this.#sessions.verifyProtection();
    return loginIdentity(stored);
  }

  async signInFromDesktop(email: string, password: string, code: string, enroll: boolean): Promise<void> {
    const generation = ++this.#authGeneration;
    const starting = await this.#desktopLoginIdentity();
    const tokens = await this.#request<AuthTokens>(enroll ? '/auth/totp/verify' : '/auth/login', {
      method: 'POST', authenticated: false, body: {email, password, client: 'desktop', ...(enroll ? {code} : {totpCode: code})},
    });
    await this.#saveLogin(tokens, starting, generation);
  }

  async #confirmDeviceLogin(deviceCode: string, tokens: AuthTokens) {
    // Retry the receipt, never the token exchange, if the acknowledgement is lost.
    for (let attempt = 0; attempt < 2; ++attempt) {
      try {
        const reply = await this.#request<unknown>('/auth/device/confirm', {
          method: 'POST', authenticated: false, body: {deviceCode, refreshToken: tokens.refreshToken},
        });
        if (reply && typeof reply === 'object' && 'confirmed' in reply && reply.confirmed === true) return;
      } catch (error) {
        if (attempt === 0 && error instanceof ControlPlaneError && error.statusCode >= 400 &&
            error.statusCode < 500 && error.statusCode !== 408) {
          if (error.statusCode === 429) throw new ControlPlaneError(429, error.code, 'Too many attempts. Wait a minute.');
          throw new ControlPlaneError(error.statusCode, 'device_confirmation_refused',
            'Sign-in confirmation was refused. Request a fresh sign-in code.');
        }
      }
    }
    const cleanup = await this.#revokeToken(tokens.accessToken, true).catch(() => undefined);
    if (cleanup?.confirmed && !cleanup.deliveryCancelled) {
      throw new ControlPlaneError(0, 'device_code_used', 'The interrupted sign-in was revoked. Request a fresh sign-in code.');
    }
    const warning = cleanup?.confirmed ? '' : unconfirmedLogout;
    throw new ControlPlaneError(503, 'device_confirmation_pending', 'The connection was interrupted.' + warning);
  }

  async #saveLogin(grant: LoginGrant, starting: LoginIdentity, generation: number, deviceCode?: string) {
    if (!grant?.accessToken || typeof grant.accessToken !== 'string' ||
        !grant.refreshToken || typeof grant.refreshToken !== 'string') {
      throw new ControlPlaneError(0, 'invalid_response', 'Sign-in did not return a session.');
    }
    const {confirmationRequired, ...tokens} = grant;
    if (confirmationRequired !== undefined) {
      if (confirmationRequired !== true || !deviceCode) {
        throw new ControlPlaneError(0, 'invalid_response', 'Invalid sign-in confirmation request.');
      }
      await this.#confirmDeviceLogin(deviceCode, tokens);
    }
    try {
      await this.#updateStoredSession(current => {
        if (generation !== this.#authGeneration || !sameLogin(loginIdentity(current), starting)) {
          throw new ControlPlaneError(401, 'signed_out', 'The sign-in request is no longer active. Refresh the account.');
        }
        // Local controller capabilities and pending actions belong to the original sign-in.
        return {endpoint: this.endpoint, authGeneration: randomUUID(), tokens};
      });
      this.#propertyLogin = undefined;
    } catch (error) {
      // The server has consumed the browser code or second factor.
      const revoked = await this.#revokeToken(tokens.accessToken).then(result => result.confirmed, () => false);
      const warning = revoked ? '' : unconfirmedLogout;
      if (isAccessLoss(error)) throw new ControlPlaneError(error.statusCode, error.code, error.message + warning);
      if (error instanceof UnreadableSessionError) throw new UnreadableSessionError(error.message + warning, {cause: error});
      const detail = error instanceof Error ? error.message : 'Could not save the protected session.';
      const retry = deviceCode ? 'Request a fresh sign-in code.' : 'Sign in again.';
      throw new ControlPlaneError(0, 'session_save_failed', `${detail} ${retry}${warning}`);
    }
  }

  async beginDeviceLogin(): Promise<DeviceAuthorization> {
    const authorization = await this.#request<DeviceAuthorization>('/auth/device/start', {
      method: 'POST', authenticated: false,
    });
    if (!authorization?.deviceCode || typeof authorization.deviceCode !== 'string' ||
        !authorization.userCode || typeof authorization.userCode !== 'string' ||
        typeof authorization.verificationUri !== 'string' || !Number.isFinite(authorization.interval) ||
        !Number.isFinite(authorization.expiresIn) || authorization.expiresIn <= 0) {
      throw new Error('The server did not provide a valid sign-in code.');
    }
    return authorization;
  }

  async beginDesktopLogin(): Promise<DeviceAuthorization> {
    const identity = await this.#desktopLoginIdentity();
    const authorization = await this.beginDeviceLogin();
    // The user may leave the browser open while another window signs in or out.
    this.#deviceRequests.set(authorization, identity);
    return authorization;
  }

  async pollDeviceLogin(
    authorization: DeviceAuthorization,
    timeoutSeconds = authorization.expiresIn,
  ): Promise<void> {
    const generation = ++this.#authGeneration;
    const startingSession = loginIdentity(await this.#storedSession());
    const request = this.#deviceRequests.get(authorization);
    if (request && !sameLogin(startingSession, request)) {
      throw new ControlPlaneError(401, 'session_changed', 'The session changed. Request a fresh sign-in code.');
    }
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      let tokens: LoginGrant;
      try {
        tokens = await this.#request<LoginGrant>('/auth/device/token', {
          method: 'POST',
          body: {deviceCode: authorization.deviceCode, ...(request ? {client: 'desktop', confirmDelivery: true} : {})},
          authenticated: false,
        });
      } catch (error) {
        if (!(error instanceof ControlPlaneError) || error.code !== 'authorization_pending') throw error;
        await new Promise(resolve =>
          setTimeout(resolve, Math.min(deadline - Date.now(), Math.max(1, authorization.interval) * 1000)),
        );
        continue;
      }
      return this.#saveLogin(tokens, startingSession, generation, authorization.deviceCode);
    }
    throw new ControlPlaneError(
      408,
      'device_login_timeout',
      'Device authorization timed out.',
    );
  }

  async resetUnreadableSession(): Promise<void> {
    await this.#sessions.resetUnreadable(this.endpoint);
    ++this.#authGeneration;
    this.#replacement = undefined;
    this.#deletedSession = undefined;
  }

  // This token may belong to a login that failed before it reached local storage.
  // Never refresh or modify the current user's session to revoke it.
  async #revokeToken(accessToken: string, cancelDelivery = false) {
    const {response, text} = await fetchBoundedText(this.#fetch, `${this.endpoint}${API_PREFIX}/auth/logout`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${accessToken}`, 'Idempotency-Key': randomUUID(),
        ...(cancelDelivery ? {'Content-Type': 'application/json'} : {})},
      ...(cancelDelivery ? {body: JSON.stringify({cancel_delivery: true})} : {}),
    }, this.#requestTimeoutMilliseconds);
    const result: unknown = JSON.parse(text);
    const confirmed = response.ok && !!result && typeof result === 'object' &&
      'logged_out' in result && result.logged_out === true;
    const expired = response.status === 401 && !!result && typeof result === 'object' &&
      'error' in result && !!result.error && typeof result.error === 'object' &&
      'code' in result.error && result.error.code === 'unauthorized';
    const deliveryCancelled = confirmed && 'delivery_cancelled' in result && result.delivery_cancelled === true;
    return {confirmed, deliveryCancelled, expired, status: response.status};
  }

  async logout(): Promise<void> {
    ++this.#authGeneration;
    this.#replacement = undefined;
    const pending = this.#refreshInFlight;
    let departing: CliSession | undefined;
    await this.#updateSession(current => {
      departing = current;
      return {endpoint: this.endpoint, authGeneration: randomUUID()};
    }, {resetCorruptMetadata: true});
    const removed = departing?.tokens;
    if (!removed) return;
    let status = 0;
    const revoke = async (accessToken: string) => {
      const result = await this.#revokeToken(accessToken);
      status = result.status;
      return result.confirmed ? 'confirmed' : result.expired ? 'expired' : 'unconfirmed';
    };
    try {
      const result = tokensExpired(removed) ? 'expired' : await revoke(removed.accessToken);
      if (result === 'confirmed') return;
      if (result === 'expired') {
        // Renew only the departing session. A newer local sign-in must never be read or replaced.
        const sameLogin = pending && pending.original.authGeneration === departing?.authGeneration &&
          pending.original.tokens.refreshToken === removed.refreshToken;
        const fresh = sameLogin ? await pending.renewal :
          await this.#request<unknown>('/auth/refresh', {method: 'POST', authenticated: false,
            body: {refreshToken: removed.refreshToken}});
        if (fresh && typeof fresh === 'object' && 'accessToken' in fresh &&
            typeof fresh.accessToken === 'string' && fresh.accessToken && await revoke(fresh.accessToken) === 'confirmed') return;
      }
    } catch { /* Local sign-out is complete even when remote confirmation is unavailable. */ }
    throw new ControlPlaneError(status, 'logout_failed',
      'Signed out locally. The server could not confirm sign-out. If offline, reconnect and check Active sessions in Account details.');
  }

  async account(): Promise<AccountOverview> {
    const session = await this.#session();
    const account = parseAccount(await this.#request('/auth/account', {}, undefined, session));
    if (session.localEdges || session.pendingBindings) {
      const owned = new Set(account.households.filter(h => h.role === 'owner').flatMap(h => h.properties.map(p => p.id)));
      await this.#retireBindings(session, boundHomes(session).filter(id => !owned.has(id)));
    }
    return account;
  }

  async exportAccount(review: string): Promise<string> {
    const session = await this.#session();
    const account = parseAccount(await this.#request('/auth/account', {}, session));
    if (account.review !== review) throw new Error('Reopen Account to review the current properties.');
    const archive = await personalExport(account, path => this.#request(path, {}, session));
    assertSessionIdentity(await this.#session(), session);
    return archive;
  }

  async revokeSession(sessionId: string): Promise<void> {
    const result = await this.#request<unknown>('/auth/sessions/revoke', {method: 'POST', body: {sessionId}});
    if (!result || typeof result !== 'object' || !('revoked' in result) || result.revoked !== true) {
      throw new Error('Sign-out was not confirmed. Refresh active sessions.');
    }
  }

  async inviteMember(householdId: string, email: string, role: AccountHousehold['role']) {
    const recipient = email.trim().toLowerCase();
    return this.#postWithReceipt('/households/' + encodeURIComponent(householdId) + '/invitations',
      {email: recipient, role}, value => parseIssuedInvitation(value, householdId, recipient, role));
  }

  async acceptInvitation(invitationCode: string) {
    return this.#postWithReceipt('/invitations/accept',
      {invitationCode: invitationCode.trim(), acceptOwnership: true}, parseAcceptedInvitation);
  }

  async householdAccess(householdId: string) {
    const session = await this.#session();
    const access = parseHouseholdAccess(await this.#request(
      '/households/' + encodeURIComponent(householdId) + '/access', {}, session), householdId);
    assertSessionIdentity(await this.#session(), session);
    return access;
  }

  async withdrawInvitation(householdId: string, invitationId: string, review: string) {
    return this.#postWithReceipt('/households/' + encodeURIComponent(householdId) +
      '/invitations/' + encodeURIComponent(invitationId) + '/withdraw', {review},
      value => parseInvitationWithdrawn(value, householdId, invitationId));
  }

  async removeMember(householdId: string, userId: string, review: string) {
    return this.#postWithReceipt('/households/' + encodeURIComponent(householdId) +
      '/members/' + encodeURIComponent(userId) + '/remove', {review},
      value => parseMemberRemoved(value, householdId, userId));
  }

  async retireLight(lightId: string, homeId: string, review: RetirementReview): Promise<{cleanupWarning?: string}> {
    const id = await this.selectedHome(homeId);
    return this.#postWithReceipt('/homes/' + id + '/lights/' + encodeURIComponent(lightId) + '/retire', review,
      value => {
        confirmRetiredSelection(value, id, lightId, review.expectedEntityId, review.expectedConfigRevision);
        return {};
      }, undefined, () => ({cleanupWarning: 'Unlock secure storage to clear the local retry key.'}));
  }

  async deleteAccount(review: string, email: string, password: string, code: string): Promise<{cleanupPending: boolean}> {
    const session = await this.#session();
    const result = await this.#request<unknown>('/auth/account/delete', {
      method: 'POST', body: {review, email, password, code},
    }, session);
    if (!result || typeof result !== 'object' || !('deleted' in result) || result.deleted !== true) {
      throw new Error('Deletion was not confirmed. Check your account before retrying.');
    }
    ++this.#authGeneration;
    const {endpoint, authGeneration} = session;
    this.#deletedSession = {endpoint, ...(authGeneration !== undefined ? {authGeneration} : {}),
      retired: bindingGenerations(session, boundHomes(session))};
    try {
      await this.#clearDeletedSession();
      return {cleanupPending: false};
    } catch {
      return {cleanupPending: true};
    }
  }

  async whoami(): Promise<CurrentUser> {
    const session = await this.#session();
    const user = await this.#request<CurrentUser>('/auth/whoami', {}, undefined, session);
    if (session.localEdges) {
      const owned = new Set(user.memberships.filter(m => m.role === 'owner').map(m => m.householdId));
      await this.#retireBindings(session, Object.entries(session.localEdges)
        .filter(([, binding]) => binding.pause && !owned.has(binding.pause.householdId)).map(([id]) => id));
    }
    return user;
  }

  async listHomes(): Promise<readonly HomeSummary[]> {
    const session = await this.#session();
    const {homes} = await this.#propertyRead<{homes: readonly HomeSummary[]}>('/homes', session);
    if (!Array.isArray(homes) || !homes.every(home => home && typeof home.id === 'string' && home.id &&
        (home.role === 'owner' || home.role === 'manager' || home.role === 'viewer'))) {
      throw new Error('The server did not return a property list.');
    }
    if (session.localEdges || session.pendingBindings) {
      const listed = new Map(homes.map(h => [h.id, h]));
      const bound = boundHomes(session);
      await this.#retireBindings(session, bound.filter(id => !listed.has(id)), true);
      await this.#retireBindings(session, bound.filter(id => {
        const home = listed.get(id);
        const pause = session.localEdges?.[id]?.pause;
        return !!home && (home.role !== 'owner' || (!!pause && home.householdId !== pause.householdId));
      }));
    }
    return homes;
  }

  async createHome(input: {
    readonly name: string;
    readonly householdId?: string;
  }): Promise<RuntimeSnapshot> {
    return this.#postWithReceipt('/homes', input, (home: RuntimeSnapshot) => {
      if (!home?.homeId) throw new Error('Property creation returned an incomplete receipt. Retry the same name.');
      return home;
    }, {propertyIntent: [input.householdId ?? null, input.name], selectedHome: home => home.homeId});
  }

  async #postWithReceipt<Payload, Receipt>(
    path: string, body: unknown, read: (response: Payload, key: string) => Receipt,
    reservation?: {sectionPath: string; review: CountReview} | {
      propertyIntent: readonly [string | null, string];
      selectedHome: (receipt: Receipt) => string;
    },
    withCleanupWarning?: (receipt: Receipt) => Receipt,
  ): Promise<Receipt> {
    const creation = reservation && 'propertyIntent' in reservation ? reservation : undefined;
    const section = reservation && 'sectionPath' in reservation ? reservation : undefined;
    const bucket = creation ? 'pendingHomeCreations'
      : section ? 'pendingCountReviews' : 'pendingMutations';
    const starting = path.startsWith('/homes/') ? await this.#propertySession() : await this.#session();
    if (!starting.tokens) throw new ControlPlaneError(401, 'signed_out', 'Sign in to LumenSight first.');
    // Clear and correction supersede one another. Keep the existing scope of saved clear reviews.
    const scope = section
      ? createHash('sha256').update(JSON.stringify([starting.authGeneration, section.sectionPath + '/clear'])).digest('hex') : '';
    const writer = section?.review.edgeId;
    const intent = scope + createHash('sha256').update(JSON.stringify(
      creation?.propertyIntent ?? [starting.authGeneration, path, body])).digest('hex');
    // Reserve under the cross-process session lock before any network I/O.
    // Persist only the digest and UUID, never the invitation or form values.
    const reserved = await this.#updateSession(current => {
      assertSessionIdentity(current, starting);
      const pending = {...current[bucket]};
      const size = creation ? Object.keys(pending).length :
        Object.keys(current.pendingMutations ?? {}).length + Object.keys(current.pendingCountReviews ?? {}).length;
      if (!pending[intent] && size >= 32) {
        throw new Error(creation
          ? 'Too many unresolved property requests. Retry one of the original names first.'
          : 'Too many unconfirmed requests. Retry a previous correction or invitation first.');
      }
      // Clear-only callers without a writer keep their independent legacy reviews.
      // When a newer choice intervened, returning to an earlier one needs a fresh ID.
      if (section && pending[intent] && (writer || path.endsWith('/reconcile'))) {
        const latest = Object.keys(pending).findLast(candidate => candidate.startsWith(scope));
        if (latest !== intent) delete pending[intent];
      }
      pending[intent] ??= randomUUID();
      return {...current, [bucket]: pending};
    });
    const key = reserved[bucket]?.[intent];
    if (!key) throw new Error('Could not reserve the request.');
    const finish = (confirmed: boolean, created?: string) => this.#updateSession(current => {
      assertSessionIdentity(current, starting);
      if (current[bucket]?.[intent] !== key) return current;
      const pending = {...current[bucket]};
      // Only an accepted correction supersedes older reviews. Preserve a newer
      // in-flight request even if this receipt was delayed.
      if (confirmed && scope) for (const previous of Object.keys(pending)) {
        if (previous === intent) break;
        if (previous.startsWith(scope)) delete pending[previous];
      }
      delete pending[intent];
      return {...current, [bucket]: pending, ...(created ? {selectedHomeId: created} : {})};
    });
    let receipt: Receipt;
    try {
      receipt = read(await this.#request<Payload>(path, {
        method: 'POST', body, mutation: true, idempotencyKey: key,
      }, starting, reserved), key);
    } catch (error) {
      if (error instanceof ControlPlaneError && error.code !== 'invalid_response' &&
          ([400, 403, 404, 422, 428].includes(error.statusCode) ||
            (error.statusCode === 409 && ['household_changed', 'shadow_required', 'commands_pending', 'corrections_pending',
              'light_in_use', 'light_referenced'].includes(error.code)) || error.code === 'invalid_invitation' ||
            (error.statusCode === 410 && error.code === 'invitation_removed') ||
            error.code === 'edge_required' || error.code === 'revision_conflict')) await finish(false);
      throw error;
    }
    try {
      await finish(true, creation?.selectedHome(receipt));
      if (creation) this.#propertyLogin = loginIdentity(starting);
    } catch (error) {
      if (!withCleanupWarning || error instanceof ControlPlaneError) throw error;
      // Cleanup can fail before the locked identity check. Never expose the
      // previous account's receipt to a replacement login.
      const current = await this.#session().catch(() => {
        throw new UnreadableSessionError('Request accepted. Unlock secure storage to verify the account and clear the local retry key.');
      });
      assertSessionIdentity(current, starting);
      return withCleanupWarning(receipt);
    }
    return receipt;
  }

  async setHomeLifecycle(
    lifecycle: 'shadow' | 'active',
    homeId?: string,
    reviewedRevision?: number,
    reviewedWorldRevision?: number,
  ): Promise<HomeSummary> {
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
    return this.#request(`/homes/${id}/lifecycle`, {
      method: 'POST',
      body: {
        lifecycle,
        expectedConfigRevision: reviewedRevision ?? home.configRevision,
        ...(lifecycle === 'active' && reviewedWorldRevision !== undefined
          ? {expectedWorldRevision: reviewedWorldRevision} : {}),
      },
      mutation: true,
    });
  }

  async lastOpenedHome(): Promise<string | undefined> {
    return (await this.#session()).selectedHomeId;
  }

  async selectHome(homeId: string): Promise<HomeSummary> {
    const startingSession = await this.#session();
    const home = await this.#propertyRead<HomeSummary>(`/homes/${homeId}`, startingSession);
    if (home.id !== homeId) throw new Error('The response belongs to another property.');
    await this.#updateSession((session) => {
      assertSessionIdentity(session, startingSession);
      return {...session, selectedHomeId: home.id};
    });
    this.#propertyLogin = loginIdentity(startingSession);
    return home;
  }

  async selectedHome(explicit?: string): Promise<string> {
    if (explicit) return explicit;
    const session = await this.#session();
    if (session.selectedHomeId) return session.selectedHomeId;
    const homes = await this.listHomes();
    if (homes.length === 1) {
      await this.selectHome(homes[0]!.id);
      return homes[0]!.id;
    }
    throw new ControlPlaneError(
      400,
      'home_required',
      'Select a property first.',
    );
  }

  async homeStatus(homeId?: string): Promise<RuntimeSnapshot> {
    const id = await this.selectedHome(homeId);
    const session = await this.#propertySession();
    const report = await this.#propertyRead<RuntimeSnapshot>(`/homes/${id}/runtime`, session).catch((error: unknown) => {
      // A missing item or an Owner-only action being refused does not revoke viewer access.
      if (error instanceof ControlPlaneError && ((error.statusCode === 403 && error.code === 'forbidden') ||
          (error.statusCode === 404 && error.code === 'home_not_found'))) {
        throw new ControlPlaneError(error.statusCode, 'home_access_lost',
          'This property is no longer available to your account. Open Properties to check your access.');
      }
      throw error;
    });
    if (report.homeId !== id || report.home.id !== id || report.edge.homeId !== id) {
      throw new Error('The runtime belongs to another property.');
    }
    const checked = report.occupancyCorrections === undefined ? report :
      {...report, occupancyCorrections: parseOccupancyCorrections(report.occupancyCorrections)};
    const snapshot = observeFreshness(checked, Date.now()).snapshot;
    const binding = session.localEdges?.[id];
    if (snapshot.home.role !== 'owner' || (binding?.pause &&
        (binding.pause.edgeId !== snapshot.edge.id || binding.pause.householdId !== snapshot.home.householdId))) {
      await this.#retireBindings(session, [id]);
    } else if (binding && binding.pause === undefined && !session.pendingBindings?.[id]) {
      // Upgrade only after the same controller answers both online and locally.
      const pause = ownerGrant(session, snapshot);
      if (pause && await this.#verifyLegacyBinding(binding, pause)) await this.#updateSession(current => {
        assertSessionIdentity(current, session);
        const held = current.localEdges?.[id];
        if (!sameBinding(held, binding) || held?.pause !== undefined || current.pendingBindings?.[id]) return current;
        return {...current, localEdges: {...current.localEdges, [id]: {...binding, generation: randomUUID(), pause}}};
      });
    }
    return snapshot;
  }

  streamHome(
    homeId: string,
    initialSnapshot: RuntimeSnapshot,
    handlers: HomeLiveStreamHandlers,
  ): HomeLiveSubscription {
    let writer = initialSnapshot.edge.id;
    let role = initialSnapshot.home.role;
    const observe = async (snapshot: RuntimeSnapshot) => {
      const session = await this.#propertySession();
      const grant = session.localEdges?.[homeId]?.pause;
      if (grant && snapshot.eventSequence >= grant.eventSequence &&
          (snapshot.home.role !== 'owner' || snapshot.edge.id !== grant.edgeId)) {
        await this.#retireBindings(session, [homeId]);
      }
    };
    return new HomeLiveStream({
      endpoint: this.endpoint,
      homeId,
      initialSnapshot,
      accessToken: async (forceRefresh) => {
        let session = await this.#propertySession();
        if (!session.tokens) {
          throw new ControlPlaneError(
            401,
            'signed_out',
            'Sign in to LumenSight first.',
          );
        }
        if (forceRefresh || tokensExpired(session.tokens)) {
          session = await this.#refresh(session);
        }
        if (!session.tokens) {
          throw new ControlPlaneError(
            401,
            'signed_out',
            'Sign in to LumenSight first.',
          );
        }
        return session.tokens.accessToken;
      },
      fullResync: () => this.homeStatus(homeId),
      handlers: {
        ...handlers,
        onSnapshot(snapshot) {
          // Avoid reading the protected store for routine live events.
          if (snapshot.edge.id !== writer || snapshot.home.role !== role) {
            writer = snapshot.edge.id;
            role = snapshot.home.role;
            void observe(snapshot).catch((error: unknown) => {
              handlers.onError?.(error instanceof Error ? error : new Error('Could not verify the current controller.'));
            });
          }
          handlers.onSnapshot(snapshot);
        },
      },
      ...(this.#liveSocketFactory
        ? {socketFactory: this.#liveSocketFactory}
        : {}),
      ...(this.#liveReconnectDelayMilliseconds !== undefined
        ? {
            reconnectDelayMilliseconds:
              this.#liveReconnectDelayMilliseconds,
          }
        : {}),
    });
  }

  async readiness(homeId: string, local: boolean): Promise<ActivationReadiness> {
    const route = `/homes/${encodeURIComponent(homeId)}/readiness`;
    if (local) await this.#requireCloudHomeRole(homeId, 'owner');
    const result = local
      ? await this.#localRequest<ActivationReadiness>(await this.#requiredLocalBinding(homeId), route)
      : await this.#request<ActivationReadiness>(route);
    if (result?.homeId !== homeId || !Number.isSafeInteger(result.configRevision) || result.configRevision < 0 ||
        !Number.isSafeInteger(result.worldRevision) || result.worldRevision < 0 ||
        typeof result.activeLease !== 'boolean' || (!local && typeof result.canActivate !== 'boolean') ||
        !Array.isArray(result.blockers) || !result.blockers.every(reason => typeof reason === 'string')) {
      throw new Error('Unexpected activation readiness. Refresh this property.');
    }
    const {worldRevision, configRevision, activeLease, blockers} = result;
    const affected = activationExamples(result.affected, blockers);
    return {homeId, worldRevision, configRevision, activeLease, blockers,
      canActivate: (local || result.canActivate) && activeLease && blockers.length === 0,
      ...(affected.length ? {affected} : {})};
  }

  // Only failed coordinator reads from this login qualify. A rejected
  // request, invalid payload or unrelated network error is never enough.
  async offlinePauseTargets(error: unknown, homeId?: string): Promise<LocalPauseTarget[]> {
    if (!(error instanceof TransportError)) return [];
    const login = this.#unreachable.get(error);
    if (!login) return [];
    this.#unreachable.delete(error);
    const session = await this.#propertySession();
    if (!sameLogin(loginIdentity(session), login)) return [];
    const targets: LocalPauseTarget[] = [];
    for (const id of Object.keys(session.localEdges ?? {})) {
      if (homeId !== undefined && id !== homeId) continue;
      const target = pauseTarget(session, id);
      if (target) targets.push(target);
    }
    return targets;
  }

  async #verifyLegacyBinding(binding: LocalEdgeSessionBinding, grant: LocalPauseGrant) {
    // Do not wait on an offline controller each time an inventory opens.
    const previous = this.#lastBindingCheck;
    if (previous?.homeId === grant.homeId && previous.generation === binding.generation && previous.until > performance.now()) {
      return false;
    }
    this.#lastBindingCheck = {homeId: grant.homeId, generation: binding.generation, until: performance.now() + 60_000};
    try {
      if (normalizedLocalEdgeEndpoint(binding.endpoint) !== binding.endpoint ||
          normalizedLocalEdgeToken(binding.token) !== binding.token) return false;
      await this.#localPauseState(binding, grant);
      return true;
    } catch {
      // A missing controller must not prevent ordinary online reads.
      return false;
    }
  }

  async reviewLocalPause(target: LocalPauseTarget) {
    const session = await this.#propertySession();
    assertPauseTarget(session, target);
    const binding = await this.#requiredLocalBinding(target.homeId, session);
    const state = await this.#localPauseState(binding, target).catch(async (error: unknown) => {
      if (error instanceof ControlPlaneError && error.code === 'controller_changed') {
        await this.#retireBindings(session, [target.homeId]);
      }
      throw error;
    });
    assertPauseTarget(await this.#propertySession(), target);
    if (!state.activeLease) throw new Error('This controller does not have an active lease. Reopen Properties when connected.');
    return state;
  }

  async #localPauseState(binding: LocalEdgeSessionBinding, target: LocalPauseGrant) {
    const state = await this.#localRequest<unknown>(binding,
      '/homes/' + encodeURIComponent(target.homeId) + '/runtime', {timeoutMilliseconds: 5000});
    if (state && typeof state === 'object' && 'edgeId' in state && typeof state.edgeId === 'string' &&
        state.edgeId && state.edgeId !== target.edgeId) {
      throw new ControlPlaneError(409, 'controller_changed',
        'The local writer changed. Check the current controller and bind it again.');
    }
    if (!state || typeof state !== 'object' || !('edgeId' in state) || state.edgeId !== target.edgeId ||
        !('activeLease' in state) || typeof state.activeLease !== 'boolean' ||
        !('home' in state) || !state.home || typeof state.home !== 'object' ||
        !('id' in state.home) || state.home.id !== target.homeId) {
      throw new Error('The local controller could not confirm this property and its current writer. Check the controller before trying again.');
    }
    const {home} = state;
    if (!('configRevision' in home) || typeof home.configRevision !== 'number' ||
        !Number.isSafeInteger(home.configRevision) || home.configRevision < 0 ||
        home.configRevision === Number.MAX_SAFE_INTEGER ||
        !('lifecycle' in home) || (home.lifecycle !== 'active' && home.lifecycle !== 'shadow' &&
          home.lifecycle !== 'draft' && home.lifecycle !== 'degraded')) {
      throw new Error('The controller did not report a valid configuration. Review it again.');
    }
    const confirmed = home.lifecycle === 'shadow' && 'lifecycleStatus' in state && state.lifecycleStatus === 'local_pause' &&
      'appliedLifecycle' in state && state.appliedLifecycle === 'shadow' &&
      'appliedConfigRevision' in state && state.appliedConfigRevision === home.configRevision;
    return {revision: home.configRevision, mode: home.lifecycle, confirmed, activeLease: state.activeLease};
  }

  async localPause(homeId: string, revision: number, edgeId: string,
    expected?: LocalPauseTarget): Promise<number | {retryRevision: number}> {
    if (!edgeId) throw new Error('Open the property with its current controller before pausing.');
    if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
      throw new Error('Review the latest local revision first.');
    }
    // The per-account Owner-only binding is the local capability. An outage
    // must not turn an emergency stop into a request for a remote token.
    const session = await this.#session();
    const binding = await this.#requiredLocalBinding(homeId, session);
    if (binding.pause === null || (binding.pause && binding.pause.edgeId !== edgeId) ||
        (expected && (expected.homeId !== homeId || expected.edgeId !== edgeId))) {
      throw new ControlPlaneError(409, 'local_access_changed',
        'Local authority changed. Check this property and bind the current controller again.');
    }
    if (expected) assertPauseTarget(session, expected);
    const result = await this.#localRequest<unknown>(binding,
      `/homes/${encodeURIComponent(homeId)}/lifecycle`, {
        method: 'PUT', mutation: true, expectedConfigRevision: revision,
        idempotencyKey: `pause-${homeId}-${revision}`, body: {lifecycle: 'shadow', edgeId},
      }).catch((error: unknown) => {
        if (error instanceof LocalRevisionConflict) return error;
        if (error instanceof ControlPlaneError && ['controller_changed', 'inactive_edge_lease'].includes(error.code)) {
          throw new Error('Local pause was not confirmed. Reconnect this property’s current controller.');
        }
        throw error;
      });
    const latest = await this.#session();
    const bound = latest.localEdges?.[homeId];
    if (expected) assertPauseTarget(latest, expected);
    if (session.authGeneration !== latest.authGeneration || !sameBinding(bound, binding)) {
      throw new Error('The local controller changed. Check its current mode.');
    }
    const proof = result instanceof LocalRevisionConflict ? result.current : result;
    if (!proof || typeof proof !== 'object' || !('id' in proof) || proof.id !== homeId ||
        !('edgeId' in proof) || proof.edgeId !== edgeId || !('activeLease' in proof) || proof.activeLease !== true ||
        !('configRevision' in proof) || typeof proof.configRevision !== 'number' ||
        !Number.isSafeInteger(proof.configRevision) || proof.configRevision < 0) {
      throw new Error('Local pause was not confirmed.');
    }
    if (result instanceof LocalRevisionConflict) {
      if (proof.configRevision === revision || proof.configRevision === Number.MAX_SAFE_INTEGER) {
        throw new Error('Local pause was not confirmed. Review the current configuration.');
      }
      return {retryRevision: proof.configRevision};
    }
    if (!('lifecycle' in proof) || proof.lifecycle !== 'shadow' || proof.configRevision !== revision + 1) {
      throw new Error('Local pause was not confirmed.');
    }
    return proof.configRevision;
  }

  async restoreWorld(homeId: string, revision: number, digest: string): Promise<'queued' | 'complete'> {
    if (!/^[a-f0-9]{64}$/u.test(digest) || !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error('Review the current world and its retained copy.');
    }
    await this.#requireCloudHomeRole(homeId, 'owner');
    const result = await this.#localRequest<{worldRevision: number; digest: string; cloudSync: string}>(
      await this.#requiredLocalBinding(homeId), `/homes/${encodeURIComponent(homeId)}/world`, {
        method: 'PUT', mutation: true, timeoutMilliseconds: 90_000,
        idempotencyKey: `restore-${revision}-${digest}`,
        body: {previousDigest: digest, expectedWorldRevision: revision},
      });
    if (result.worldRevision !== revision + 1 || result.digest !== digest ||
        (result.cloudSync !== 'queued' && result.cloudSync !== 'complete')) {
      throw new Error('The controller did not confirm the expected world. Refresh before retrying.');
    }
    return result.cloudSync;
  }

  async localPlan(homeId: string): Promise<RoomPlan> {
    await this.#requireCloudHomeRole(homeId, 'owner');
    return decodePlan(await this.#localRequest(await this.#requiredLocalBinding(homeId),
      `/homes/${encodeURIComponent(homeId)}/plan`), homeId);
  }

  async openSightMonitor(homeId: string): Promise<() => Promise<SightReport>> {
    await this.#requireCloudHomeRole(homeId, 'owner');
    const binding = await this.#requiredLocalBinding(homeId);
    const path = `/homes/${encodeURIComponent(homeId)}/sight`;
    // A short-lived foreground monitor reuses one local capability rather
    // than unlocking the OS keyring or polling the coordinator per frame.
    const expires = performance.now() + 60_000;
    return async () => {
      if (performance.now() >= expires) throw new Error('Reopen the sight monitor.');
      return decodeSight(await this.#localRequest(binding, path, {timeoutMilliseconds: 3500}), homeId);
    };
  }

  async calibrationFrame(homeId: string, cameraId: string): Promise<Uint8Array> {
    const session = await this.#session();
    await this.#requireCloudHomeRole(homeId, 'owner');
    const binding = await this.#requiredLocalBinding(homeId);
    const size = 640 * 640 * 3;
    const {response, bytes} = await fetchBoundedBytes(this.#fetch,
      `${binding.endpoint}${API_PREFIX}/homes/${encodeURIComponent(homeId)}/cameras/${encodeURIComponent(cameraId)}/calibration-frame`,
      {cache: 'no-store', headers: {Authorization: `Bearer ${binding.token}`, Accept: 'application/octet-stream'}},
      Math.min(15_000, this.#requestTimeoutMilliseconds), size);
    assertSessionIdentity(await this.#session(), session);
    if (!response.ok || bytes.length !== size || response.headers.get('x-lumen-image-space') !== 'rtmo_640' ||
        response.headers.get('content-type') !== 'application/octet-stream') {
      throw new Error('No complete local frame. Check the controller lease and camera source.');
    }
    return bytes;
  }

  async edgeStatus(homeId?: string): Promise<EdgeStatus> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/edge`);
  }

  async pairEdge(homeId?: string, reviewedRevision?: number): Promise<{
    readonly pairingId: string;
    readonly pairingCode: string;
    readonly expiresAt: string;
    readonly home: HomeSummary;
  }> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/edge/pair`, {
      method: 'POST',
      body: {expectedConfigRevision: reviewedRevision ?? await this.#revision(id)},
      mutation: true,
    });
  }

  async releaseEdge(homeId?: string, reviewedRevision?: number): Promise<HomeSummary> {
    const startingSession = await this.#propertySession();
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner', startingSession);
    if (reviewedRevision !== undefined && home.configRevision !== reviewedRevision) {
      throw new Error('Configuration changed. Review this controller before releasing it.');
    }
    const binding = await this.#requiredLocalBinding(id, startingSession);
    await this.#localHome(binding, id);
    await this.#checkBinding(startingSession, id, binding);
    // Fence open confirmations before releasing the lease. Preserve the
    // binding for a retry even when the remote acknowledgement is lost.
    const retired = (await this.#retireBindings(startingSession, [id])).localEdges?.[id];
    if (!retired || retired.pause !== null || retired.endpoint !== binding.endpoint || retired.token !== binding.token) {
      throw new Error('The local controller changed. Review the current binding before releasing it.');
    }
    const released = await this.#localRequest<{
      readonly activeLease: false;
      readonly releaseAttestation: {
        readonly payload: string;
        readonly signature: string;
      };
    }>(binding, `/homes/${id}/lease/release`, {
      method: 'POST',
      body: {},
      mutation: true,
    });
    const result = await this.#request<{
      readonly released: true;
      readonly home: HomeSummary;
    }>(`/homes/${id}/edge/release`, {
      method: 'POST',
      body: {
        releaseAttestation: released.releaseAttestation,
        expectedConfigRevision: home.configRevision,
      },
      mutation: true,
    }, startingSession);
    await this.#updateSession((session) => {
      assertSessionIdentity(session, startingSession);
      if (!sameBinding(session.localEdges?.[id], retired)) return session;
      const localEdges = {...session.localEdges};
      delete localEdges[id];
      return {...session, localEdges};
    });
    return result.home;
  }

  async connectLocalEdge(
    homeId: string,
    endpoint: string,
    token: string,
  ): Promise<LocalEdgeBinding> {
    const address = normalizedLocalEdgeEndpoint(endpoint);
    const credential = normalizedLocalEdgeToken(token);
    const generation = randomUUID();
    const starting = await this.#propertySession();
    if (!starting.tokens) throw new ControlPlaneError(401, 'signed_out', 'Sign in to LumenSight first.');
    // A first bind has no previous generation to invalidate. Reserve one
    // before the network reads so another window can cancel delayed approval.
    const reserved = await this.#updateSession(current => {
      assertSessionIdentity(current, starting);
      return {...current, pendingBindings: {...current.pendingBindings, [homeId]: generation}};
    });
    try {
      return await this.#verifyBinding(homeId, address, credential, generation, reserved);
    } catch (error) {
      // A stale reservation carries no authority. The next attempt replaces it.
      await this.#updateSession(current => {
        assertSessionIdentity(current, reserved);
        if (current.pendingBindings?.[homeId] !== generation) return current;
        const pendingBindings = {...current.pendingBindings};
        delete pendingBindings[homeId];
        return {...current, pendingBindings};
      }).catch(() => undefined);
      throw error;
    }
  }

  async #verifyBinding(homeId: string, endpoint: string, token: string, generation: string, startingSession: CliSession) {
    const prior = startingSession.localEdges?.[homeId];
    const runtime = startingSession.authGeneration
      ? await this.#propertyRead<RuntimeSnapshot>('/homes/' + encodeURIComponent(homeId) + '/runtime', startingSession)
      : undefined;
    if (!runtime) await this.#requireCloudHomeRole(homeId, 'owner', startingSession);
    else if (runtime.homeId !== homeId || runtime.home.id !== homeId || runtime.edge.homeId !== homeId) {
      throw new Error('The runtime belongs to another property.');
    } else if (runtime.home.role !== 'owner') {
      await this.#retireBindings(startingSession, [homeId]);
      throw new ControlPlaneError(403, 'forbidden', 'Owner access is required.');
    }
    const pause = runtime && ownerGrant(startingSession, runtime);
    const binding: LocalEdgeSessionBinding = {
      endpoint, token, generation,
      ...(pause ? {pause} : {}),
    };
    if (pause) await this.#localPauseState(binding, pause);
    else await this.#localHome(binding, homeId);
    await this.#updateSession((session) => {
      assertSessionIdentity(session, startingSession);
      const current = session.localEdges?.[homeId];
      if (session.pendingBindings?.[homeId] !== generation || (prior ? !sameBinding(current, prior) : current !== undefined)) {
        throw new Error('The local controller or your access changed. Review it before binding again.');
      }
      const pendingBindings = {...session.pendingBindings};
      delete pendingBindings[homeId];
      return {
        ...session, pendingBindings,
        endpoint: this.endpoint,
        localEdges: {
          ...session.localEdges,
          [homeId]: binding,
        },
      };
    });
    return {homeId, endpoint: binding.endpoint};
  }

  async configureHomeAssistant(
    input: {
      readonly baseUrl: string;
      readonly accessToken: string;
    },
    homeId?: string,
  ): Promise<HomeAssistantConnectionStatus> {
    const id = await this.selectedHome(homeId);
    await this.#requireCloudHomeRole(id, 'owner');
    const binding = await this.#requiredLocalBinding(id);
    await this.#localHome(binding, id);
    return await this.#localRequest<HomeAssistantConnectionStatus>(
      binding,
      `/homes/${id}/home-assistant`,
      {
        method: 'PUT',
        body: input,
        mutation: true,
      },
    );
  }

  async createMobilePairing(homeId?: string): Promise<MobilePairing> {
    const id = await this.selectedHome(homeId);
    const session = await this.#propertySession();
    const home = await this.#requireCloudHomeRole(id, 'owner', session);
    if (home.id !== id) throw new Error('Reopen the selected property.');
    const binding = await this.#requiredLocalBinding(id, session);
    if (needsSharedAddress(binding.endpoint)) {
      throw new ControlPlaneError(409, 'phone_requires_shared_address',
        'The controller address only works on this computer. On a phone it would point to the phone itself. ' +
        'Use a trusted HTTPS address for this controller that both devices can reach on your Wi-Fi. ' +
        'In Controller, choose Bind local edge with that address, then Pair a phone for a fresh code.');
    }
    await this.#localHome(binding, id);
    await this.#checkBinding(session, id, binding);
    const pairing = await this.#localRequest<{
      readonly pairingId: string;
      readonly pairingCode: string;
      readonly expiresAt: string;
      readonly edgeFingerprint: string;
    }>(binding, `/homes/${id}/mobile-pairings`, {
      method: 'POST',
      body: {advertisedEndpoint: binding.endpoint},
      mutation: true,
    });
    await this.#checkBinding(session, id, binding);
    if (typeof pairing?.pairingCode !== 'string' || !pairing.pairingCode.trim() ||
        typeof pairing.edgeFingerprint !== 'string' || !/^[a-f0-9]{64}$/iu.test(pairing.edgeFingerprint)) {
      throw new Error('The controller did not confirm a complete phone pairing. Check its identity and request a fresh code.');
    }
    return {
      homeId: id, endpoint: binding.endpoint, pairingCode: pairing.pairingCode,
      pairingId: pairing.pairingId, expiresAt: pairing.expiresAt, edgeFingerprint: pairing.edgeFingerprint,
    };
  }

  async #checkBinding(session: CliSession, homeId: string, binding: LocalEdgeSessionBinding) {
    const current = await this.#session();
    assertSessionIdentity(current, session);
    const bound = current.localEdges?.[homeId];
    if (!sameBinding(bound, binding)) {
      throw new Error('The local controller changed. Reopen Controller to check the binding.');
    }
  }

  async #phoneRequest(homeId: string, sessionId?: string) {
    const session = await this.#session();
    const home = await this.#requireCloudHomeRole(homeId, 'owner', session);
    if (home.id !== homeId) throw new Error('Reopen the selected property.');
    const binding = await this.#requiredLocalBinding(homeId, session);
    await this.#localHome(binding, homeId);
    await this.#checkBinding(session, homeId, binding);
    const path = `/homes/${encodeURIComponent(homeId)}/mobile-sessions`;
    const result = sessionId === undefined ? await this.#localRequest<unknown>(binding, path)
      : await this.#localRequest<unknown>(binding, path + '/' + encodeURIComponent(sessionId), {method: 'DELETE'});
    assertSessionIdentity(await this.#session(), session);
    return result;
  }

  async pairedPhones(homeId: string) {
    const result = await this.#phoneRequest(homeId);
    if (!result || typeof result !== 'object' || !('sessions' in result) || !Array.isArray(result.sessions)) {
      throw new Error('The controller could not confirm the paired phones. Refresh the list.');
    }
    return result.sessions.map(mobileSession);
  }

  async revokePhone(homeId: string, sessionId: string): Promise<void> {
    if (!/^[\w-]{1,128}$/u.test(sessionId)) throw new Error('Choose a phone in Paired phones.');
    const result = mobileSession(await this.#phoneRequest(homeId, sessionId));
    if (result.sessionId !== sessionId || result.active || !result.revokedAt) {
      throw new Error('Revocation was not confirmed. Refresh Paired phones before trying again.');
    }
  }

  async listCameras(homeId?: string): Promise<readonly CameraStatus[]> {
    const id = await this.selectedHome(homeId);
    return (await this.#request<{cameras: readonly CameraStatus[]}>(
      `/homes/${id}/cameras`,
    )).cameras;
  }

  async discoverCameras(homeId?: string): Promise<CameraDiscoveryResult> {
    const id = await this.selectedHome(homeId);
    await this.#requireCloudHomeRole(id, 'manager');
    const binding = (await this.#session()).localEdges?.[id];
    if (binding) {
      await this.#localHome(binding, id);
      const discovered = await this.#localRequest<{
        readonly cameras: readonly {
          readonly endpointReference: string;
          readonly xaddrs: readonly string[];
          readonly scopes: readonly string[];
        }[];
      }>(binding, `/homes/${id}/cameras/discover`, {
        method: 'POST',
        body: {},
        mutation: true,
      });
      return {
        cameras: discovered.cameras
          .map((camera): DiscoveredCamera => ({
            discoveryId: camera.endpointReference,
            name:
              localDiscoveryName(camera.scopes, 'name') ??
              camera.endpointReference,
            manufacturer:
              localDiscoveryName(camera.scopes, 'manufacturer') ?? 'Unknown',
            model:
              localDiscoveryName(camera.scopes, 'hardware') ?? 'Unknown',
            profiles: [],
            hostHint: localHostHint(camera.xaddrs),
          }))
          .sort((left, right) =>
            left.discoveryId.localeCompare(right.discoveryId),
          ),
        discoveryState: 'complete',
        source: 'local_edge',
        edgeEndpoint: binding.endpoint,
      };
    }
    const discovery = await this.#request<{
      readonly cameras: readonly DiscoveredCamera[];
      readonly discoveryState: string;
    }>(`/homes/${id}/cameras/discover`, {
      method: 'POST',
      body: {expectedConfigRevision: await this.#revision(id)},
      mutation: true,
    });
    return {...discovery, source: 'control_plane'};
  }

  async connectCamera(
    cameraId: string,
    source: CameraSourceInput,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<CameraConnectionResult> {
    const id = await this.selectedHome(homeId);
    const cloudHome = await this.#requireCloudHomeRole(id, 'manager');
    if (reviewedRevision !== undefined && reviewedRevision !== cloudHome.configRevision) {
      throw new ControlPlaneError(409, 'revision_conflict',
        'Configuration changed. Refresh Cameras and review the authored camera before binding its source.');
    }
    let camera = (await this.listCameras(id)).find(
      (candidate) => candidate.id === cameraId,
    );
    let address: URL;
    try {
      address = new URL(source.sourceAddress);
    } catch {
      throw new ControlPlaneError(
        400,
        'invalid_camera_source',
        'The camera source JSON contains an invalid source_address.',
      );
    }
    const sourceKind =
      address.protocol === 'rtsp:' || address.protocol === 'rtsps:'
        ? 'rtsp'
        : address.protocol === 'http:' || address.protocol === 'https:'
          ? 'onvif'
          : undefined;
    if (!sourceKind) {
      throw new ControlPlaneError(
        400,
        'invalid_camera_source',
        'Camera sources must use ONVIF HTTP(S) or RTSP(S).',
      );
    }
    const profile = source.profile ?? (sourceKind === 'rtsp' ? 'manual' : 'T');
    if (
      (sourceKind === 'rtsp' && profile !== 'manual') ||
      (sourceKind === 'onvif' && profile === 'manual')
    ) {
      throw new ControlPlaneError(
        400,
        'invalid_camera_profile',
        'The camera profile does not match the source protocol.',
      );
    }
    if (
      sourceKind === 'onvif' &&
      (!source.username || source.password === undefined)
    ) {
      throw new ControlPlaneError(
        400,
        'camera_credentials_required',
        'The ONVIF source JSON requires username and password.',
      );
    }
    const binding = await this.#requiredLocalBinding(id);
    let edgeHome = await this.#localHome(binding, id);
    // Registration advances the catalog exactly once. An existing camera,
    // including a retry after a failed bind, uses the current catalog.
    const catalogRevision = cloudHome.configRevision + (camera ? 0 : 1);
    if (!camera) {
      camera = await this.#request<CameraStatus>(`/homes/${id}/cameras`, {
        method: 'POST',
        body: {
          cameraId,
          name: source.displayName?.trim() || cameraId,
          sourceKind,
          profile,
          expectedConfigRevision: cloudHome.configRevision,
        },
        mutation: true,
      });
      edgeHome = await this.#localHome(binding, id);
    }
    // Allow home.sync to arrive before sending credentials. Never adopt a
    // later revision on the operator's behalf or replay a rejected binding.
    for (const delay of [40, 120, 360, 1080]) {
      if (edgeHome.configRevision >= catalogRevision) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      edgeHome = await this.#localHome(binding, id);
    }
    if (edgeHome.configRevision !== catalogRevision) {
      throw new ControlPlaneError(
        409,
        'revision_conflict',
        'Refresh the property and confirm the controller has synced before binding the camera source.',
      );
    }
    if (
      (camera.sourceKind === 'onvif' &&
        address.protocol !== 'http:' &&
        address.protocol !== 'https:') ||
      (camera.sourceKind === 'rtsp' &&
        address.protocol !== 'rtsp:' &&
        address.protocol !== 'rtsps:')
    ) {
      throw new ControlPlaneError(
        400,
        'invalid_camera_source',
        'The camera source protocol does not match the authored camera.',
      );
    }
    if (
      camera.sourceKind === 'onvif' &&
      (!source.username || source.password === undefined)
    ) {
      throw new ControlPlaneError(
        400,
        'camera_credentials_required',
        'The ONVIF source JSON requires username and password.',
      );
    }
    const connected = await this.#localRequest<{readonly state?: unknown}>(
      binding,
      `/homes/${id}/cameras/connect`,
      {
        method: 'POST',
        body: {
          cameraId: camera.id,
          name: camera.name,
          sourceKind: camera.sourceKind,
          sourceAddress: source.sourceAddress,
          ...(source.username !== undefined
            ? {username: source.username}
            : {}),
          ...(source.password !== undefined
            ? {password: source.password}
            : {}),
          ...(source.profileToken !== undefined
            ? {profileToken: source.profileToken}
            : {}),
          cloudFallbackAllowed: camera.cloudInferenceEnabled,
        },
        mutation: true,
        expectedConfigRevision: edgeHome.configRevision,
      },
    );
    const state =
      connected.state === 'discovering' ||
      connected.state === 'connecting' ||
      connected.state === 'online' ||
      connected.state === 'degraded' ||
      connected.state === 'offline' ||
      connected.state === 'auth_error'
        ? connected.state
        : 'degraded';
    return {
      camera,
      localEdge: {homeId: id, endpoint: binding.endpoint},
      edgeState: state,
    };
  }

  async calibrateCamera(
    cameraId: string,
    calibration: CameraAlignment,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<CameraStatus> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/cameras/${cameraId}/calibrate`, {
      method: 'POST',
      body: {
        ...calibration,
        expectedConfigRevision: reviewedRevision ?? await this.#revision(id),
      },
      mutation: true,
    });
  }

  async removeCamera(
    cameraId: string,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<{readonly removed: boolean; readonly cameraId: string}> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/cameras/${cameraId}`, {
      method: 'DELETE',
      body: {expectedConfigRevision: reviewedRevision ?? await this.#revision(id)},
      mutation: true,
    });
  }

  async setCameraCloudInference(
    cameraId: string,
    enabled: boolean,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<CameraStatus> {
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
    return this.#request(
      `/homes/${id}/cameras/${cameraId}/cloud-inference`,
      {
        method: 'POST',
        body: {
          enabled,
          expectedConfigRevision: reviewedRevision ?? home.configRevision,
        },
        mutation: true,
      },
    );
  }

  async lightCandidates(homeId?: string): Promise<LightCandidateResult> {
    const id = await this.selectedHome(homeId);
    await this.#requireCloudHomeRole(id, 'manager');
    const binding = await this.#requiredLocalBinding(id);
    await this.#localHome(binding, id);
    const response = await this.#localRequest<{
      readonly lights: readonly HomeAssistantLightCandidate[];
    }>(binding, `/homes/${id}/lights/candidates`);
    return {
      lights: [...response.lights].sort(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          left.entityId.localeCompare(right.entityId),
      ),
      source: 'local_edge',
      edgeEndpoint: binding.endpoint,
    };
  }

  async listLights(homeId?: string): Promise<readonly LightRuntimeState[]> {
    const id = await this.selectedHome(homeId);
    return (await this.#request<{lights: readonly LightRuntimeState[]}>(
      `/homes/${id}/lights`,
    )).lights;
  }

  async addLight(
    input: {
      readonly entityId: string;
      readonly displayName: string;
    },
    homeId?: string,
    selection?: FixtureSelection,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    // A second picker read can silently substitute a replacement controller's
    // attestation for the same entity ID. Keep the exact selection from the UI.
    const candidate = selection ? selection.candidate
      : (await this.lightCandidates(id)).lights.find(value => value.entityId === input.entityId);
    if (!candidate || candidate.entityId !== input.entityId) {
      throw new ControlPlaneError(
        404,
        'light_candidate_not_found',
        `Home Assistant did not report ${input.entityId} as a selectable light.`,
      );
    }
    return this.#request(`/homes/${id}/lights`, {
      method: 'POST',
      body: {
        entityId: candidate.entityId,
        displayName: input.displayName || candidate.name,
        candidateAttestation: candidate.selectionAttestation,
        expectedConfigRevision: selection?.configRevision ?? await this.#revision(id),
        ...(selection ? {expectedEdgeId: selection.edgeId} : {}),
      },
      mutation: true,
    });
  }

  async assignLight(
    lightId: string,
    zoneIds: readonly string[],
    managed: boolean,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/assign`, {
      method: 'POST',
      body: {zoneIds, managed, expectedConfigRevision: reviewedRevision ?? await this.#revision(id)},
      mutation: true,
    });
  }

  async classifyLight(
    lightId: string,
    classification: SectionKind,
    inferredOccupancyEligible: boolean,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/classify`, {
      method: 'POST',
      body: {
        classification,
        inferredOccupancyEligible,
        expectedConfigRevision: reviewedRevision ?? await this.#revision(id),
      },
      mutation: true,
    });
  }

  async setLight(
    lightId: string,
    mode: Extract<LightOverrideMode, 'forced_on' | 'forced_off'>,
    homeId?: string,
    reviewedRevision?: number,
    reviewedMode?: LightOverrideMode,
    options?: {returnToAuto?: AutoReturn; overrideId?: string | null},
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    const policy = options?.returnToAuto ?? 'manual';
    const receipt = await this.#request<LightRuntimeState>(`/homes/${id}/lights/${lightId}/${policy === 'manual' ? 'set' : 'hold'}`, {
      method: 'POST',
      body: {mode, expectedConfigRevision: reviewedRevision ?? await this.#revision(id),
        ...(policy !== 'manual' && {returnToAuto: policy}),
        ...(options?.overrideId !== undefined && {expectedOverrideId: options.overrideId}),
        ...(reviewedMode ? {expectedOverrideMode: reviewedMode} : {})},
      mutation: true,
    });
    if (receipt?.homeId !== id || receipt.id !== lightId || !matchesLightMode(receipt, mode, policy)) {
      throw new Error('Could not verify the light override. Refresh the property before retrying.');
    }
    return receipt;
  }

  async resumeAuto(
    lightId: string,
    homeId?: string,
    reviewedRevision?: number,
    reviewedMode?: LightOverrideMode,
    overrideId?: string | null,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    const receipt = await this.#request<LightRuntimeState>(`/homes/${id}/lights/${lightId}/resume-auto`, {
      method: 'POST',
      body: {expectedConfigRevision: reviewedRevision ?? await this.#revision(id),
        ...(overrideId !== undefined && {expectedOverrideId: overrideId}),
        ...(reviewedMode ? {expectedOverrideMode: reviewedMode} : {})},
      mutation: true,
    });
    if (receipt?.homeId !== id || receipt.id !== lightId || !matchesLightMode(receipt, 'auto')) {
      throw new Error('Could not verify the light returned to Auto. Refresh the property before retrying.');
    }
    return receipt;
  }

  async setWallSwitchReturn(lightId: string, returnToAuto: AutoReturn, homeId: string,
                            expectedConfigRevision: number): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    const receipt = await this.#request<LightRuntimeState>(`/homes/${id}/lights/${lightId}/wall-switch`, {
      method: 'POST', mutation: true, body: {returnToAuto, expectedConfigRevision},
    });
    if (receipt?.homeId !== id || receipt.id !== lightId || receipt.wallSwitchReturn !== returnToAuto) {
      throw new Error('Could not verify the light’s wall-switch setting. Refresh the property before retrying.');
    }
    return receipt;
  }

  async resumeAll(homeId: string, expectedConfigRevision: number, expectedEdgeId: string,
                  expectedOverrides: readonly ReviewedOverride[]): Promise<void> {
    const id = await this.selectedHome(homeId);
    const receipt = await this.#request<{homeId: string; resumed: number}>(`/homes/${id}/lights/resume-all`, {
      method: 'POST', mutation: true, body: {expectedConfigRevision, expectedEdgeId, expectedOverrides},
    });
    if (receipt?.homeId !== id || receipt.resumed !== expectedOverrides.length) {
      throw new Error('Could not verify which overrides were accepted. Refresh the property before retrying.');
    }
  }

  async listOccupancy(
    homeId?: string,
  ): Promise<readonly SectionOccupancy[]> {
    const id = await this.selectedHome(homeId);
    return (await this.#request<{sections: readonly SectionOccupancy[]}>(
      `/homes/${id}/occupancy`,
    )).sections;
  }

  clearOccupancy(
    sectionId: string,
    homeId?: string,
    review?: CountReview,
  ): Promise<CountReceipt> {
    return this.#queueCount(sectionId, 0, homeId, review);
  }

  async reconcileOccupancy(sectionId: string, count: number, homeId: string, review: CountReview): Promise<CountReceipt> {
    if (!Number.isSafeInteger(count) || count < 0 || count > 10_000) {
      throw new Error('Enter a whole number from 0 to 10000.');
    }
    return this.#queueCount(sectionId, count, homeId, review);
  }

  async #queueCount(sectionId: string, count: number, homeId?: string, review?: CountReview): Promise<CountReceipt> {
    const id = await this.selectedHome(homeId);
    const sectionPath = `/homes/${id}/occupancy/${encodeURIComponent(sectionId)}`;
    const body = {...(count ? {count} : {}),
      ...(review ? {expectedWorldRevision: review.worldRevision, expectedCount: review.count} : {}),
      ...(review?.edgeId ? {expectedEdgeId: review.edgeId} : {})};
    return this.#postWithReceipt(sectionPath + (count ? '/reconcile' : '/clear'), body,
      (result, key) => parseOccupancyReceipt(result, id, sectionId, key, count), review ? {sectionPath, review} : undefined,
      receipt => ({...receipt, cleanupWarning:
        'Could not clear the local retry key. Unlock secure storage. Repeating this correction may return the same receipt.'}));
  }
}

export function createControlPlaneClient(
  paths: RuntimePaths,
  environment: NodeJS.ProcessEnv,
): HttpControlPlaneClient {
  const endpoint =
    environment.LUMEN_CONTROL_URL ?? 'http://127.0.0.1:8787';
  return new HttpControlPlaneClient({
    endpoint,
    sessionStore: new SessionStore(join(paths.config, 'session.json')),
  });
}

export function openDeviceAuthorization(
  authorization: DeviceAuthorization,
): void {
  openBrowser(authorization.verificationUri);
}
