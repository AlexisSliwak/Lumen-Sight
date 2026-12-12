import {fetchBoundedBytes, fetchBoundedText} from './bounded-http.js';
import {createHash, randomUUID} from 'node:crypto';
import {join} from 'node:path';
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
import {parseAccount, personalExport, type AccountOverview} from '../../shared/account.js';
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
  type CliSession,
  type LocalEdgeSessionBinding,
} from './session-store.js';

const API_PREFIX = '/api/v2';

function assertSessionIdentity(current: CliSession, expected: CliSession): void {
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

export interface MobilePairing {
  readonly homeId: string;
  readonly endpoint: string;
  readonly pairingId: string;
  readonly pairingCode: string;
  readonly expiresAt: string;
  readonly edgeFingerprint: string;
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
  ): Promise<LightRuntimeState>;
  resumeAuto(lightId: string, homeId?: string, reviewedRevision?: number): Promise<LightRuntimeState>;
  listOccupancy(homeId?: string): Promise<readonly SectionOccupancy[]>;
  clearOccupancy(
    sectionId: string,
    homeId?: string,
  ): Promise<OccupancyReconciliationReceipt>;
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly body?: unknown;
  readonly authenticated?: boolean;
  readonly mutation?: boolean;
  readonly retry?: boolean;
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
  #refreshInFlight: Promise<CliSession> | undefined;
  #sessionChanges: Promise<void> = Promise.resolve();
  #authGeneration = 0;
  #deletedSession: Pick<CliSession, 'endpoint' | 'authGeneration'> | undefined;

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
      await this.#sessions.clearIfCurrent(deleted);
      if (this.#deletedSession === deleted) this.#deletedSession = undefined;
    } catch {
      throw new Error('Account deleted. Unlock the credential store and reopen Account to remove local credentials.');
    }
  }

  async #session(): Promise<CliSession> {
    await this.#clearDeletedSession();
    const session = await this.#sessions.load(this.endpoint);
    try {
      if (normalizedEndpoint(session.endpoint) === this.endpoint) return session;
    } catch {
      // An invalid saved endpoint cannot authorize the configured control plane.
    }
    return {endpoint: this.endpoint};
  }

  #updateSession(
    update: (session: CliSession) => CliSession,
    resetCorruptMetadata = false,
  ): Promise<CliSession> {
    const result = this.#sessionChanges.then(async () => {
      return this.#sessions.update(this.endpoint, (saved) => {
        let session: CliSession = {endpoint: this.endpoint};
        try {
          if (normalizedEndpoint(saved.endpoint) === this.endpoint) session = saved;
        } catch { /* Invalid endpoint cannot authorize this client. */ }
        return update(session);
      }, {resetCorruptMetadata});
    });
    this.#sessionChanges = result.then(() => undefined, () => undefined);
    return result;
  }

  async #refresh(session: CliSession): Promise<CliSession> {
    if (this.#refreshInFlight) {
      const refreshed = await this.#refreshInFlight;
      assertSessionIdentity(refreshed, session);
      return refreshed;
    }
    const current = await this.#session();
    assertSessionIdentity(current, session);
    if (this.#refreshInFlight) {
      const refreshed = await this.#refreshInFlight;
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
    const refresh = this.#performRefresh(current);
    this.#refreshInFlight = refresh;
    try {
      return await refresh;
    } finally {
      if (this.#refreshInFlight === refresh) {
        this.#refreshInFlight = undefined;
      }
    }
  }

  async #performRefresh(session: CliSession): Promise<CliSession> {
    const generation = this.#authGeneration;
    if (!session.tokens) {
      throw new ControlPlaneError(401, 'signed_out', 'Sign in to LumenSight first.');
    }
    const tokens = await this.#request<AuthTokens>('/auth/refresh', {
      method: 'POST',
      body: {refreshToken: session.tokens.refreshToken},
      authenticated: false,
      retry: false,
    });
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
      ? reservedSession ?? await this.#session()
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
    }, this.#requestTimeoutMilliseconds);
    let decoded: unknown;
    try {
      decoded = raw.length > 0 ? fromWire(JSON.parse(raw) as unknown) : undefined;
    } catch {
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
      if (
        response.status === 401 && code !== 'invalid_invitation' &&
        authenticated &&
        options.retry !== false &&
        session.tokens
      ) {
        await this.#refresh(session);
        return this.#request<T>(path, {
          ...options,
          retry: false,
          ...(idempotencyKey ? {idempotencyKey} : {}),
        }, expectedSession ?? session);
      }
      const blockers = error?.details?.blockers;
      const reasons = Array.isArray(blockers)
        ? blockers.filter((item): item is string => typeof item === 'string').slice(0, 24)
        : [];
      throw new ControlPlaneError(response.status, code,
        reasons.length ? `${message}\n${reasons.map(item => item.replaceAll('_', ' ')).join('\n')}` : message);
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
      throw new ControlPlaneError(
        response.status,
        'invalid_local_edge_response',
        'The local edge returned an invalid response.',
      );
    }
    if (!response.ok) {
      const error =
        typeof decoded === 'object' && decoded !== null && 'error' in decoded
          ? (decoded as {error?: {code?: unknown}}).error
          : undefined;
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
  ): Promise<LocalEdgeSessionBinding> {
    const binding = (await this.#session()).localEdges?.[homeId];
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
  ): Promise<HomeSummary> {
    const home = await this.#request<HomeSummary>(`/homes/${homeId}`);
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
    await this.#sessions.verifyProtection();
    return this.#request<{totpSecret: string; recoveryCodes: readonly string[]}>(
      '/auth/register', {method: 'POST', authenticated: false, body: {email, password, householdName}},
    );
  }

  async signInFromDesktop(email: string, password: string, code: string, enroll: boolean): Promise<void> {
    const starting = await this.#session();
    if (starting.tokens) throw new Error('Sign out before signing in to another account.');
    await this.#sessions.verifyProtection();
    const tokens = await this.#request<AuthTokens>(enroll ? '/auth/totp/verify' : '/auth/login', {
      method: 'POST', authenticated: false, body: {email, password, client: 'desktop', ...(enroll ? {code} : {totpCode: code})},
    });
    if (!tokens?.accessToken || !tokens.refreshToken) throw new Error('Sign-in did not return a session.');
    await this.#updateSession((current) => {
      if (current.tokens || current.authGeneration !== starting.authGeneration) {
        throw new Error('The desktop session changed during sign-in. Refresh the account.');
      }
      return {endpoint: this.endpoint, authGeneration: randomUUID(), tokens};
    });
  }

  beginDeviceLogin(): Promise<DeviceAuthorization> {
    return this.#request('/auth/device/start', {
      method: 'POST',
      authenticated: false,
    });
  }

  async pollDeviceLogin(
    authorization: DeviceAuthorization,
    timeoutSeconds = authorization.expiresIn,
  ): Promise<void> {
    const generation = ++this.#authGeneration;
    const startingSession = await this.#session();
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      try {
        const tokens = await this.#request<AuthTokens>('/auth/device/token', {
          method: 'POST',
          body: {deviceCode: authorization.deviceCode},
          authenticated: false,
        });
        await this.#updateSession((existing) => {
          if (generation !== this.#authGeneration || existing.authGeneration !== startingSession.authGeneration) {
            throw new ControlPlaneError(401, 'signed_out', 'The sign-in request is no longer active.');
          }
          return {...existing, endpoint: this.endpoint, authGeneration: randomUUID(), tokens};
        });
        return;
      } catch (error) {
        if (
          !(error instanceof ControlPlaneError) ||
          error.code !== 'authorization_pending'
        ) {
          throw error;
        }
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(1, authorization.interval) * 1000),
      );
    }
    throw new ControlPlaneError(
      408,
      'device_login_timeout',
      'Device authorization timed out.',
    );
  }

  async logout(): Promise<void> {
    ++this.#authGeneration;
    let accessToken: string | undefined;
    await this.#updateSession((current) => {
      accessToken = current.tokens?.accessToken;
      return {endpoint: this.endpoint, authGeneration: randomUUID()};
    }, true);
    if (accessToken) {
      const {response} = await fetchBoundedText(this.#fetch, `${this.endpoint}${API_PREFIX}/auth/logout`, {
        method: 'POST',
        headers: {Authorization: `Bearer ${accessToken}`, 'Idempotency-Key': randomUUID()},
      }, this.#requestTimeoutMilliseconds);
      if (!response.ok) throw new ControlPlaneError(response.status, 'logout_failed', 'Local credentials were removed, but server logout failed.');
    }
  }

  async account(): Promise<AccountOverview> {
    return parseAccount(await this.#request('/auth/account'));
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

  async inviteOwner(householdId: string, email: string): Promise<string> {
    const invitation = await this.#request<unknown>('/households/' + encodeURIComponent(householdId) + '/invitations',
      {method: 'POST', mutation: true, body: {email, role: 'owner'}});
    if (!invitation || typeof invitation !== 'object' || !('invitationCode' in invitation) ||
        typeof invitation.invitationCode !== 'string' || !invitation.invitationCode) {
      throw new Error('The invitation was not confirmed. Review the household before retrying.');
    }
    return invitation.invitationCode;
  }

  async acceptInvitation(invitationCode: string): Promise<void> {
    const result = await this.#request<unknown>('/invitations/accept', {
      method: 'POST', mutation: true, body: {invitationCode, acceptOwnership: true},
    });
    if (!result || typeof result !== 'object' || !('householdId' in result) || typeof result.householdId !== 'string') {
      throw new Error('Refresh your account to check whether the invitation was accepted.');
    }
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
    this.#deletedSession = authGeneration === undefined ? {endpoint} : {endpoint, authGeneration};
    try {
      await this.#clearDeletedSession();
      return {cleanupPending: false};
    } catch {
      return {cleanupPending: true};
    }
  }

  whoami(): Promise<CurrentUser> {
    return this.#request('/auth/whoami');
  }

  async listHomes(): Promise<readonly HomeSummary[]> {
    return (await this.#request<{homes: readonly HomeSummary[]}>('/homes')).homes;
  }

  async createHome(input: {
    readonly name: string;
    readonly householdId?: string;
  }): Promise<RuntimeSnapshot> {
    const intent = createHash('sha256').update(JSON.stringify([input.householdId ?? null, input.name])).digest('hex');
    const starting = await this.#session();
    if (!starting.tokens) throw new ControlPlaneError(401, 'signed_out', 'Sign in to LumenSight first.');
    // Publish the operation ID under the cross-process session lock before any
    // network I/O. Lost replies and process restarts must reuse the same receipt.
    const reserved = await this.#updateSession(current => {
      assertSessionIdentity(current, starting);
      const pending = {...current.pendingHomeCreations};
      if (!pending[intent] && Object.keys(pending).length >= 32) {
        throw new Error('Too many unresolved property requests. Retry one of the original names first.');
      }
      pending[intent] ??= randomUUID();
      return {...current, pendingHomeCreations: pending};
    });
    const key = reserved.pendingHomeCreations?.[intent];
    if (!key) throw new Error('Could not reserve the property request.');
    const finish = () => this.#updateSession(current => {
      assertSessionIdentity(current, starting);
      if (current.pendingHomeCreations?.[intent] !== key) return current;
      const pending = {...current.pendingHomeCreations};
      delete pending[intent];
      return {...current, pendingHomeCreations: pending};
    });
    let home: RuntimeSnapshot;
    try {
      home = await this.#request<RuntimeSnapshot>('/homes', {
        method: 'POST', body: input, mutation: true, idempotencyKey: key,
      }, starting, reserved);
    } catch (error) {
      if (error instanceof ControlPlaneError && [400, 403, 404, 422].includes(error.statusCode)) await finish();
      throw error;
    }
    if (!home?.homeId) throw new Error('Property creation returned an incomplete receipt. Retry the same name.');
    await finish();
    return home;
  }

  async setHomeLifecycle(
    lifecycle: 'shadow' | 'active',
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<HomeSummary> {
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
    return this.#request(`/homes/${id}/lifecycle`, {
      method: 'POST',
      body: {
        lifecycle,
        expectedConfigRevision: reviewedRevision ?? home.configRevision,
      },
      mutation: true,
    });
  }

  async selectHome(homeId: string): Promise<HomeSummary> {
    const startingSession = await this.#session();
    const home = await this.#request<HomeSummary>(`/homes/${homeId}`);
    await this.#updateSession((session) => {
      assertSessionIdentity(session, startingSession);
      return {...session, selectedHomeId: home.id};
    });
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
    const report = await this.#request<RuntimeSnapshot>(`/homes/${id}/runtime`);
    if (report.homeId !== id || report.home.id !== id || report.edge.homeId !== id) {
      throw new Error('The runtime belongs to another property.');
    }
    return observeFreshness(report, Date.now()).snapshot;
  }

  streamHome(
    homeId: string,
    initialSnapshot: RuntimeSnapshot,
    handlers: HomeLiveStreamHandlers,
  ): HomeLiveSubscription {
    return new HomeLiveStream({
      endpoint: this.endpoint,
      homeId,
      initialSnapshot,
      accessToken: async (forceRefresh) => {
        let session = await this.#session();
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
      handlers,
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
    return {...result, canActivate: (local || result.canActivate) && result.activeLease && result.blockers.length === 0};
  }

  async localPause(homeId: string, revision: number): Promise<number> {
    if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
      throw new Error('Review the latest local revision first.');
    }
    // The per-account Owner-only binding is the local capability. An outage
    // must not turn an emergency stop into a request for a remote token.
    const binding = await this.#requiredLocalBinding(homeId);
    const result = await this.#localRequest<unknown>(binding,
      `/homes/${encodeURIComponent(homeId)}/lifecycle`, {
        method: 'PUT', mutation: true, expectedConfigRevision: revision,
        idempotencyKey: `pause-${homeId}-${revision}`, body: {lifecycle: 'shadow'},
      });
    if (typeof result !== 'object' || !result || !('id' in result) || result.id !== homeId ||
        !('lifecycle' in result) || result.lifecycle !== 'shadow' ||
        !('configRevision' in result) || result.configRevision !== revision + 1) {
      throw new Error('Local pause was not confirmed.');
    }
    return result.configRevision;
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
    const startingSession = await this.#session();
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
    if (reviewedRevision !== undefined && home.configRevision !== reviewedRevision) {
      throw new Error('Configuration changed. Review this controller before releasing it.');
    }
    const binding = await this.#requiredLocalBinding(id);
    await this.#localHome(binding, id);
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
    });
    await this.#updateSession((session) => {
      assertSessionIdentity(session, startingSession);
      if (session.localEdges?.[id]?.endpoint !== binding.endpoint || session.localEdges?.[id]?.token !== binding.token) return session;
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
    const startingSession = await this.#session();
    await this.#requireCloudHomeRole(homeId, 'owner');
    const binding: LocalEdgeSessionBinding = {
      endpoint: normalizedLocalEdgeEndpoint(endpoint),
      token: normalizedLocalEdgeToken(token),
    };
    await this.#localHome(binding, homeId);
    await this.#updateSession((session) => {
      assertSessionIdentity(session, startingSession);
      return {
        ...session,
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
    await this.#requireCloudHomeRole(id, 'owner');
    const binding = await this.#requiredLocalBinding(id);
    await this.#localHome(binding, id);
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
    return {
      homeId: id,
      endpoint: binding.endpoint,
      ...pairing,
    };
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
  ): Promise<CameraConnectionResult> {
    const id = await this.selectedHome(homeId);
    const cloudHome = await this.#requireCloudHomeRole(id, 'manager');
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
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    const candidates = await this.lightCandidates(id);
    const candidate = candidates.lights.find(
      (value) => value.entityId === input.entityId,
    );
    if (!candidate) {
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
        expectedConfigRevision: await this.#revision(id),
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
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/set`, {
      method: 'POST',
      body: {mode, expectedConfigRevision: reviewedRevision ?? await this.#revision(id)},
      mutation: true,
    });
  }

  async resumeAuto(
    lightId: string,
    homeId?: string,
    reviewedRevision?: number,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/resume-auto`, {
      method: 'POST',
      body: {expectedConfigRevision: reviewedRevision ?? await this.#revision(id)},
      mutation: true,
    });
  }

  async listOccupancy(
    homeId?: string,
  ): Promise<readonly SectionOccupancy[]> {
    const id = await this.selectedHome(homeId);
    return (await this.#request<{sections: readonly SectionOccupancy[]}>(
      `/homes/${id}/occupancy`,
    )).sections;
  }

  async clearOccupancy(
    sectionId: string,
    homeId?: string,
  ): Promise<OccupancyReconciliationReceipt> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/occupancy/${sectionId}/clear`, {
      method: 'POST',
      body: {},
      mutation: true,
    });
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
