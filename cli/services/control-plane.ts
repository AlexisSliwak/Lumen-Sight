import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import type {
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
} from '../../shared/contracts.js';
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
  pairEdge(homeId?: string): Promise<{
    readonly pairingId: string;
    readonly pairingCode: string;
    readonly expiresAt: string;
    readonly home: HomeSummary;
  }>;
  releaseEdge(homeId?: string): Promise<HomeSummary>;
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
    calibration: {
      readonly correspondences: readonly {
        readonly imageX: number;
        readonly imageY: number;
        readonly worldX: number;
        readonly worldZ: number;
      }[];
      readonly floorY: number;
      readonly forwardWorld: readonly [number, number, number];
    },
    homeId?: string,
  ): Promise<CameraStatus>;
  removeCamera(
    cameraId: string,
    homeId?: string,
  ): Promise<{readonly removed: boolean; readonly cameraId: string}>;
  setCameraCloudInference(
    cameraId: string,
    enabled: boolean,
    homeId?: string,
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
  ): Promise<LightRuntimeState>;
  classifyLight(
    lightId: string,
    classification: SectionKind,
    inferredOccupancyEligible: boolean,
    homeId?: string,
  ): Promise<LightRuntimeState>;
  setLight(
    lightId: string,
    mode: Extract<LightOverrideMode, 'forced_on' | 'forced_off'>,
    homeId?: string,
  ): Promise<LightRuntimeState>;
  resumeAuto(lightId: string, homeId?: string): Promise<LightRuntimeState>;
  listOccupancy(homeId?: string): Promise<readonly SectionOccupancy[]>;
  clearOccupancy(
    sectionId: string,
    homeId?: string,
  ): Promise<SectionOccupancy>;
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly body?: unknown;
  readonly authenticated?: boolean;
  readonly mutation?: boolean;
  readonly retry?: boolean;
}

interface LocalRequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly mutation?: boolean;
  readonly expectedConfigRevision?: number;
}

function normalizedEndpoint(endpoint: string): string {
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('LUMEN_CONTROL_URL must use http or https.');
  }
  return parsed.toString().replace(/\/$/u, '');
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
  readonly #liveSocketFactory: HomeLiveSocketFactory | undefined;
  readonly #liveReconnectDelayMilliseconds: number | undefined;
  #refreshInFlight: Promise<CliSession> | undefined;

  constructor(options: {
    readonly endpoint: string;
    readonly sessionStore: SessionStore;
    readonly fetchImplementation?: typeof fetch;
    readonly liveSocketFactory?: HomeLiveSocketFactory;
    readonly liveReconnectDelayMilliseconds?: number;
  }) {
    this.endpoint = normalizedEndpoint(options.endpoint);
    this.#sessions = options.sessionStore;
    this.#fetch = options.fetchImplementation ?? fetch;
    this.#liveSocketFactory = options.liveSocketFactory;
    this.#liveReconnectDelayMilliseconds =
      options.liveReconnectDelayMilliseconds;
  }

  async #session(): Promise<CliSession> {
    return this.#sessions.load(this.endpoint);
  }

  async #refresh(session: CliSession): Promise<CliSession> {
    if (this.#refreshInFlight) return this.#refreshInFlight;
    const current = await this.#session();
    if (this.#refreshInFlight) return this.#refreshInFlight;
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
    if (!session.tokens) {
      throw new ControlPlaneError(401, 'signed_out', 'Run `lumen login` first.');
    }
    const tokens = await this.#request<AuthTokens>('/auth/refresh', {
      method: 'POST',
      body: {refreshToken: session.tokens.refreshToken},
      authenticated: false,
      retry: false,
    });
    const updated: CliSession = {...session, endpoint: this.endpoint, tokens};
    await this.#sessions.save(updated);
    return updated;
  }

  async #request<T>(
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    let session = await this.#session();
    const authenticated = options.authenticated !== false;
    if (authenticated && session.tokens && tokensExpired(session.tokens)) {
      session = await this.#refresh(session);
    }
    if (authenticated && !session.tokens) {
      throw new ControlPlaneError(401, 'signed_out', 'Run `lumen login` first.');
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (authenticated && session.tokens) {
      headers.Authorization = `Bearer ${session.tokens.accessToken}`;
    }
    if (options.mutation) headers['Idempotency-Key'] = randomUUID();
    const response = await this.#fetch(`${this.endpoint}${API_PREFIX}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body !== undefined
        ? {body: JSON.stringify(toWire(options.body))}
        : {}),
    });
    const raw = await response.text();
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
              error?: {code?: unknown; message?: unknown};
            }).error
          : undefined;
      const code =
        typeof error?.code === 'string' ? error.code : 'request_failed';
      const message =
        typeof error?.message === 'string'
          ? error.message
          : `Control plane request failed (${response.status}).`;
      if (
        response.status === 401 &&
        authenticated &&
        options.retry !== false &&
        session.tokens
      ) {
        await this.#refresh(session);
        return this.#request<T>(path, {...options, retry: false});
      }
      throw new ControlPlaneError(response.status, code, message);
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
    if (options.mutation) headers['Idempotency-Key'] = randomUUID();
    if (options.expectedConfigRevision !== undefined) {
      headers['If-Config-Revision'] = String(options.expectedConfigRevision);
    }
    let response: Response;
    try {
      response = await this.#fetch(
        `${binding.endpoint}${API_PREFIX}${path}`,
        {
          method: options.method ?? 'GET',
          headers,
          ...(options.body !== undefined
            ? {body: JSON.stringify(toWire(options.body))}
            : {}),
        },
      );
    } catch {
      throw new ControlPlaneError(
        503,
        'local_edge_unreachable',
        'The bound local edge could not be reached securely.',
      );
    }
    const raw = await response.text();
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
        `Bind this home's HTTPS edge with \`lumen edge connect-local --home ${homeId} --endpoint <https-origin>\`.`,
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
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      try {
        const tokens = await this.#request<AuthTokens>('/auth/device/token', {
          method: 'POST',
          body: {deviceCode: authorization.deviceCode},
          authenticated: false,
        });
        const existing = await this.#session();
        await this.#sessions.save({
          ...existing,
          endpoint: this.endpoint,
          tokens,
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
    if (await this.authenticated()) {
      await this.#request('/auth/logout', {method: 'POST', mutation: true});
    }
    await this.#sessions.clear(this.endpoint);
  }

  whoami(): Promise<CurrentUser> {
    return this.#request('/auth/whoami');
  }

  async listHomes(): Promise<readonly HomeSummary[]> {
    return (await this.#request<{homes: readonly HomeSummary[]}>('/homes')).homes;
  }

  createHome(input: {
    readonly name: string;
    readonly householdId?: string;
  }): Promise<RuntimeSnapshot> {
    return this.#request('/homes', {
      method: 'POST',
      body: input,
      mutation: true,
    });
  }

  async setHomeLifecycle(
    lifecycle: 'shadow' | 'active',
    homeId?: string,
  ): Promise<HomeSummary> {
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
    return this.#request(`/homes/${id}/lifecycle`, {
      method: 'POST',
      body: {
        lifecycle,
        expectedConfigRevision: home.configRevision,
      },
      mutation: true,
    });
  }

  async selectHome(homeId: string): Promise<HomeSummary> {
    const home = await this.#request<HomeSummary>(`/homes/${homeId}`);
    const session = await this.#session();
    await this.#sessions.save({...session, selectedHomeId: home.id});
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
      'Select a home with `lumen homes select <home-id>` or pass --home.',
    );
  }

  async homeStatus(homeId?: string): Promise<RuntimeSnapshot> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/runtime`);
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
            'Run `lumen login` first.',
          );
        }
        if (forceRefresh || tokensExpired(session.tokens)) {
          session = await this.#refresh(session);
        }
        if (!session.tokens) {
          throw new ControlPlaneError(
            401,
            'signed_out',
            'Run `lumen login` first.',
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

  async edgeStatus(homeId?: string): Promise<EdgeStatus> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/edge`);
  }

  async pairEdge(homeId?: string): Promise<{
    readonly pairingId: string;
    readonly pairingCode: string;
    readonly expiresAt: string;
    readonly home: HomeSummary;
  }> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/edge/pair`, {
      method: 'POST',
      body: {expectedConfigRevision: await this.#revision(id)},
      mutation: true,
    });
  }

  async releaseEdge(homeId?: string): Promise<HomeSummary> {
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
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
    const session = await this.#session();
    const localEdges = {...session.localEdges};
    delete localEdges[id];
    await this.#sessions.save({
      ...session,
      localEdges,
    });
    return result.home;
  }

  async connectLocalEdge(
    homeId: string,
    endpoint: string,
    token: string,
  ): Promise<LocalEdgeBinding> {
    await this.#requireCloudHomeRole(homeId, 'owner');
    const binding: LocalEdgeSessionBinding = {
      endpoint: normalizedLocalEdgeEndpoint(endpoint),
      token: normalizedLocalEdgeToken(token),
    };
    await this.#localHome(binding, homeId);
    const session = await this.#session();
    await this.#sessions.save({
      ...session,
      endpoint: this.endpoint,
      localEdges: {
        ...session.localEdges,
        [homeId]: binding,
      },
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
      // A ready edge may already have consumed the catalog sync. Either its
      // old or new revision is valid because local secret binding does not
      // mutate the authoritative configuration revision.
      edgeHome = await this.#localHome(binding, id);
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
    calibration: {
      readonly correspondences: readonly {
        readonly imageX: number;
        readonly imageY: number;
        readonly worldX: number;
        readonly worldZ: number;
      }[];
      readonly floorY: number;
      readonly forwardWorld: readonly [number, number, number];
    },
    homeId?: string,
  ): Promise<CameraStatus> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/cameras/${cameraId}/calibrate`, {
      method: 'POST',
      body: {
        ...calibration,
        expectedConfigRevision: await this.#revision(id),
      },
      mutation: true,
    });
  }

  async removeCamera(
    cameraId: string,
    homeId?: string,
  ): Promise<{readonly removed: boolean; readonly cameraId: string}> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/cameras/${cameraId}`, {
      method: 'DELETE',
      body: {expectedConfigRevision: await this.#revision(id)},
      mutation: true,
    });
  }

  async setCameraCloudInference(
    cameraId: string,
    enabled: boolean,
    homeId?: string,
  ): Promise<CameraStatus> {
    const id = await this.selectedHome(homeId);
    const home = await this.#requireCloudHomeRole(id, 'owner');
    return this.#request(
      `/homes/${id}/cameras/${cameraId}/cloud-inference`,
      {
        method: 'POST',
        body: {
          enabled,
          expectedConfigRevision: home.configRevision,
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
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/assign`, {
      method: 'POST',
      body: {zoneIds, managed, expectedConfigRevision: await this.#revision(id)},
      mutation: true,
    });
  }

  async classifyLight(
    lightId: string,
    classification: SectionKind,
    inferredOccupancyEligible: boolean,
    homeId?: string,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/classify`, {
      method: 'POST',
      body: {
        classification,
        inferredOccupancyEligible,
        expectedConfigRevision: await this.#revision(id),
      },
      mutation: true,
    });
  }

  async setLight(
    lightId: string,
    mode: Extract<LightOverrideMode, 'forced_on' | 'forced_off'>,
    homeId?: string,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/set`, {
      method: 'POST',
      body: {mode, expectedConfigRevision: await this.#revision(id)},
      mutation: true,
    });
  }

  async resumeAuto(
    lightId: string,
    homeId?: string,
  ): Promise<LightRuntimeState> {
    const id = await this.selectedHome(homeId);
    return this.#request(`/homes/${id}/lights/${lightId}/resume-auto`, {
      method: 'POST',
      body: {expectedConfigRevision: await this.#revision(id)},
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
  ): Promise<SectionOccupancy> {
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
