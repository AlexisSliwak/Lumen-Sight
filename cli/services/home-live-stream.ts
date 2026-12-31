import {occupancyDetails, parseOccupancyCorrections} from '../../shared/occupancy.js';
import {overrideDetails} from '../../shared/light-overrides.js';
import {cameraIssue} from '../../shared/camera-health.js';
import {observeFreshness} from './live-freshness.js';
import WebSocket, {type RawData} from 'ws';
import type {
  ActivationReason,
  CameraState,
  EdgeState,
  HomeLifecycle as DomainHomeLifecycle,
  LightOverrideMode as DomainLightOverrideMode,
  LightReportedState,
  RuntimeSnapshot as DomainRuntimeSnapshot,
  SectionKind,
  ZoneTransition,
} from '../../shared/contracts.js';
import {
  CameraConnectionState,
  HomeLifecycle,
  LightOverrideMode,
  ReportedLightState,
  SectionClassification,
  SectionOccupancyConfidence,
  ZoneTransitionState,
  type RuntimeSnapshot as WireRuntimeSnapshot,
} from '../../shared/generated/lumen_v2.js';
import {
  LIVE_PROTOBUF_SUBPROTOCOL,
  decodeLiveEnvelope,
} from '../../shared/protocol-v2.js';

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const RECONNECT_SAFETY_MARGIN_MS = 30_000;
const MAX_CONNECTION_AGE_MS = 11 * 60_000 + 30_000;
const MAX_LIVE_MESSAGE_BYTES = 8 * 1024 * 1024;

export type HomeLiveConnectionState =
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'resyncing'
  | 'stopped';

export interface HomeLiveStreamHandlers {
  readonly onSnapshot: (snapshot: DomainRuntimeSnapshot) => void;
  readonly onState?: (state: HomeLiveConnectionState) => void;
  readonly onError?: (error: Error) => void;
}

export interface HomeLiveSubscription {
  stop(): void;
  refreshAtCursor?(snapshot: DomainRuntimeSnapshot): DomainRuntimeSnapshot | undefined;
}

export type HomeLiveSocketFactory = (
  url: string,
  subprotocol: string,
  authorization: string,
) => WebSocket;

interface HomeLiveStreamOptions {
  readonly endpoint: string;
  readonly homeId: string;
  readonly initialSnapshot: DomainRuntimeSnapshot;
  readonly accessToken: (forceRefresh: boolean) => Promise<string>;
  readonly fullResync: () => Promise<DomainRuntimeSnapshot>;
  readonly handlers: HomeLiveStreamHandlers;
  readonly socketFactory?: HomeLiveSocketFactory;
  readonly reconnectDelayMilliseconds?: number;
}

function liveEndpoint(endpoint: string, homeId: string, sequence: number): string {
  const result = new URL(endpoint);
  result.protocol = result.protocol === 'https:' ? 'wss:' : 'ws:';
  result.pathname =
    `${result.pathname.replace(/\/+$/u, '')}/api/v2/homes/${encodeURIComponent(homeId)}/events`;
  result.search = new URLSearchParams({
    after_sequence: String(sequence),
  }).toString();
  result.hash = '';
  return result.toString();
}

function validRevision(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function timestamp(unixMilliseconds: number): string | null {
  if (
    !Number.isSafeInteger(unixMilliseconds) ||
    unixMilliseconds <= 0
  ) {
    return null;
  }
  return new Date(unixMilliseconds).toISOString();
}

function lifecycle(value: HomeLifecycle): DomainHomeLifecycle {
  switch (value) {
    case HomeLifecycle.HOME_LIFECYCLE_DRAFT:
      return 'draft';
    case HomeLifecycle.HOME_LIFECYCLE_SHADOW:
      return 'shadow';
    case HomeLifecycle.HOME_LIFECYCLE_ACTIVE:
      return 'active';
    case HomeLifecycle.HOME_LIFECYCLE_DEGRADED:
      return 'degraded';
    default:
      throw new Error('Live snapshot contains an invalid home lifecycle.');
  }
}

function cameraState(value: CameraConnectionState): CameraState {
  switch (value) {
    case CameraConnectionState.CAMERA_CONNECTION_STATE_DISCOVERING:
      return 'discovering';
    case CameraConnectionState.CAMERA_CONNECTION_STATE_CONNECTING:
      return 'connecting';
    case CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE:
      return 'online';
    case CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED:
      return 'degraded';
    case CameraConnectionState.CAMERA_CONNECTION_STATE_OFFLINE:
      return 'offline';
    case CameraConnectionState.CAMERA_CONNECTION_STATE_AUTH_ERROR:
      return 'auth_error';
    default:
      throw new Error('Live snapshot contains an invalid camera state.');
  }
}

function reportedState(value: ReportedLightState): LightReportedState {
  switch (value) {
    case ReportedLightState.REPORTED_LIGHT_STATE_OFF:
      return 'off';
    case ReportedLightState.REPORTED_LIGHT_STATE_ON:
      return 'on';
    case ReportedLightState.REPORTED_LIGHT_STATE_UNKNOWN:
      return 'unknown';
    case ReportedLightState.REPORTED_LIGHT_STATE_UNAVAILABLE:
      return 'unavailable';
    default:
      throw new Error('Live snapshot contains an invalid reported light state.');
  }
}

function overrideMode(value: LightOverrideMode): DomainLightOverrideMode {
  switch (value) {
    case LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO:
      return 'auto';
    case LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_ON:
      return 'forced_on';
    case LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_OFF:
      return 'forced_off';
    case LightOverrideMode.LIGHT_OVERRIDE_MODE_EXTERNAL:
      return 'external_override';
    default:
      throw new Error('Live snapshot contains an invalid light override mode.');
  }
}

function sectionKind(value: SectionClassification): SectionKind {
  switch (value) {
    case SectionClassification.SECTION_CLASSIFICATION_INDOOR:
      return 'indoor';
    case SectionClassification.SECTION_CLASSIFICATION_OUTDOOR_PROPERTY:
      return 'outdoor_property';
    default:
      throw new Error('Live snapshot contains an invalid section classification.');
  }
}

function zoneTransition(value: ZoneTransitionState): ZoneTransition {
  switch (value) {
    case ZoneTransitionState.ZONE_TRANSITION_STATE_OFF:
      return 'off';
    case ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_ON:
      return 'turning_on';
    case ZoneTransitionState.ZONE_TRANSITION_STATE_ON:
      return 'on';
    case ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_OFF:
      return 'pending_off';
    default:
      throw new Error('Live snapshot contains an invalid zone transition.');
  }
}

function activationReasons(values: readonly string[]): ActivationReason[] {
  return values.map((value) => {
    if (
      value !== 'direct_visibility' &&
      value !== 'blind_occupancy' &&
      value !== 'manual_override'
    ) {
      throw new Error('Live snapshot contains an invalid activation reason.');
    }
    return value;
  });
}

function edgeState(connected: boolean, diagnostic: string): EdgeState {
  if (connected) return 'online';
  if (
    diagnostic === 'unpaired' ||
    diagnostic === 'pairing' ||
    diagnostic === 'degraded' ||
    diagnostic === 'offline'
  ) {
    return diagnostic;
  }
  return 'offline';
}

function requireScoped(
  actualHomeId: string,
  expectedHomeId: string,
  subject: string,
): void {
  if (actualHomeId !== expectedHomeId) {
    throw new Error(`${subject} is scoped to a different home.`);
  }
}

function snapshotFromWire(
  wire: WireRuntimeSnapshot,
  previous: DomainRuntimeSnapshot,
  expectedHomeId: string,
  emittedAtUnixMs = 0,
): DomainRuntimeSnapshot {
  requireScoped(wire.homeId, expectedHomeId, 'Live snapshot');
  if (
    !validRevision(wire.worldRevision) ||
    !validRevision(wire.configRevision) ||
    !validRevision(wire.eventSequence)
  ) {
    throw new Error('Live snapshot revisions are invalid.');
  }
  if (!wire.edge) throw new Error('Live snapshot is missing edge status.');
  requireScoped(wire.edge.homeId, expectedHomeId, 'Live edge status');
  const updateTime =
    timestamp(emittedAtUnixMs) ??
    previous.home.updatedAt;
  const cameraById = new Map(
    previous.cameras.map((camera) => [camera.id, camera]),
  );
  const occupancyById = new Map(
    previous.occupancy.map((section) => [section.sectionId, section]),
  );
  const zoneById = new Map(previous.zones.map((zone) => [zone.id, zone]));
  const lightById = new Map(previous.lights.map((light) => [light.id, light]));
  const status = wire.lifecycleStatus ?? 'unconfirmed';
  if (status !== 'unconfirmed' && status !== 'queued' && status !== 'applied' && status !== 'rejected') {
    throw new Error('Live snapshot contains an invalid lifecycle receipt.');
  }
  const applied = wire.appliedLifecycle === undefined ? null : lifecycle(wire.appliedLifecycle);
  const appliedRevision = wire.appliedConfigRevision ?? null;
  if ((appliedRevision !== null && (!validRevision(appliedRevision) || appliedRevision > wire.configRevision)) ||
      (status === 'applied' && (appliedRevision === null || applied !== lifecycle(wire.lifecycle)))) {
    throw new Error('Live snapshot contains inconsistent lifecycle evidence.');
  }
  const proof: Pick<DomainRuntimeSnapshot, 'lifecycleStatus' | 'appliedLifecycle' | 'appliedConfigRevision' | 'lifecycleError'> = {
    lifecycleStatus: status, appliedLifecycle: applied, appliedConfigRevision: appliedRevision,
    lifecycleError: wire.lifecycleError || null,
  };
  const sameEdge = previous.edge.id === wire.edge.edgeId;
  const pairingExpiresAt = timestamp(wire.edge.pairingExpiresAtUnixMs ?? 0);
  const occupancyCorrections = parseOccupancyCorrections(wire.occupancyCorrections);

  return {
    homeId: expectedHomeId,
    worldRevision: wire.worldRevision,
    configRevision: wire.configRevision,
    eventSequence: wire.eventSequence,
    lifecycle: lifecycle(wire.lifecycle),
    ...proof,
    home: {
      ...previous.home,
      lifecycle: lifecycle(wire.lifecycle),
      edgeOnline: wire.edge.connected,
      ...proof,
      worldRevision: wire.worldRevision,
      configRevision: wire.configRevision,
      eventSequence: wire.eventSequence,
      updatedAt: updateTime,
    },
    edge: {
      id: wire.edge.edgeId || null,
      architecture: sameEdge ? previous.edge.architecture : null,
      leaseExpiresAt: timestamp(wire.edge.leaseExpiresAtUnixMs ?? 0),
      ...(pairingExpiresAt && {pairingExpiresAt}),
      ...(wire.edge.edgeId ? {edgeId: wire.edge.edgeId} : {}),
      homeId: expectedHomeId,
      state: edgeState(wire.edge.connected, wire.edge.diagnostic),
      online: wire.edge.connected,
      lastSeenAt: timestamp(wire.edge.observedAtUnixMs),
      lastSeen: timestamp(wire.edge.observedAtUnixMs),
      version: wire.edge.version || null,
    },
    cameras: wire.cameras.map((camera) => {
      requireScoped(camera.homeId, expectedHomeId, 'Live camera');
      if (!camera.cameraId) throw new Error('Live camera ID is missing.');
      const prior = cameraById.get(camera.cameraId);
      const receipt = camera.calibrationStatus;
      if (receipt !== undefined && receipt !== 'queued' && receipt !== 'applied' && receipt !== 'rejected') {
        throw new Error('Live snapshot contains an invalid calibration status.');
      }
      return {
        id: camera.cameraId,
        homeId: expectedHomeId,
        name: camera.name,
        state: cameraState(camera.connection),
        sourceKind: prior?.sourceKind ?? 'rtsp',
        profile: prior?.profile ?? 'manual',
        ...(prior?.discoveryId ? {discoveryId: prior.discoveryId} : {}),
        calibrated: camera.calibrated,
        // Legacy omissions and explicit unknowns both omit the optional protobuf bool.
        eyeCalibrated: camera.eyeCalibrated ?? null,
        ...(receipt ? {calibrationStatus: receipt} : {}),
        calibrationError: camera.calibrationError || null,
        reprojectionError: prior?.reprojectionError ?? null,
        cloudInferenceEnabled: camera.cloudInferenceEnabled,
        cloudInferenceActive: camera.cloudInferenceActive ?? null,
        inferenceFps: prior?.inferenceFps ?? 5,
        lastFrameAt: timestamp(camera.lastFrameAtUnixMs ?? 0),
        lastHealthAt: timestamp(camera.observedAtUnixMs),
        healthIssue: cameraIssue(camera.diagnostic),
      };
    }),
    occupancy: wire.occupancy.map((section) => {
      requireScoped(section.homeId, expectedHomeId, 'Live occupancy');
      if (!section.sectionId) {
        throw new Error('Live occupancy section ID is missing.');
      }
      const classification = sectionKind(section.classification);
      const prior = occupancyById.get(section.sectionId);
      return {
        sectionId: section.sectionId,
        homeId: expectedHomeId,
        name: section.name,
        kind: classification,
        classification,
        count: section.count,
        confidence:
          section.confidence ===
          SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED
            ? 'confirmed'
            : section.confidence ===
                SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN
              ? 'uncertain'
              : (() => {
                  throw new Error(
                    'Live snapshot contains invalid occupancy confidence.',
                  );
                })(),
        ...occupancyDetails(section, section.count,
          section.confidence === SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED, prior),
        updatedAt: updateTime || prior?.updatedAt || previous.home.updatedAt,
      };
    }),
    ...(occupancyCorrections.length && {occupancyCorrections}),
    zones: wire.zones.map((zone) => {
      requireScoped(zone.homeId, expectedHomeId, 'Live zone');
      if (!zone.zoneId) throw new Error('Live zone ID is missing.');
      const transition = zoneTransition(zone.transition);
      const prior = zoneById.get(zone.zoneId);
      return {
        id: zone.zoneId,
        homeId: expectedHomeId,
        name: prior?.name ?? zone.zoneId,
        sectionId: prior?.sectionId ?? null,
        transition,
        active: transition === 'on' || transition === 'pending_off',
        reasons: activationReasons(zone.activationReasons),
      };
    }),
    lights: wire.lights.map((light) => {
      requireScoped(light.homeId, expectedHomeId, 'Live light');
      if (!light.lightId) throw new Error('Live light ID is missing.');
      const prior = lightById.get(light.lightId);
      const classification: SectionKind = light.outside
        ? 'outdoor_property'
        : 'indoor';
      const reason =
        light.lastReason === ''
          ? null
          : activationReasons([light.lastReason])[0]!;
      return {
        id: light.lightId,
        homeId: expectedHomeId,
        displayName: light.name,
        entityId: light.entityId ?? prior?.entityId ?? '',
        classification,
        zoneIds: [...light.zoneIds],
        inferredOccupancyEligible: light.inferredOccupancyEligible,
        managed: light.managed ?? prior?.managed ?? false,
        desiredOn: light.desiredOn,
        reportedState: reportedState(light.reported),
        connected: light.connected,
        overrideMode: overrideMode(light.overrideMode),
        ...overrideDetails(light),
        lastReason: reason,
        observedAt: timestamp(light.observedAtUnixMs),
      };
    }),
  };
}

function rawDataBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error('Live stream binary payload has an invalid representation.');
}

function defaultSocketFactory(
  url: string,
  subprotocol: string,
  authorization: string,
): WebSocket {
  return new WebSocket(url, subprotocol, {
    headers: {authorization},
    maxPayload: MAX_LIVE_MESSAGE_BYTES,
  });
}

export class HomeLiveStream implements HomeLiveSubscription {
  readonly #options: HomeLiveStreamOptions;
  readonly #socketFactory: HomeLiveSocketFactory;
  readonly #reconnectDelayMilliseconds: number;
  #snapshot: DomainRuntimeSnapshot;
  #sequence: number;
  #socket: WebSocket | undefined;
  #readySince: number | undefined;
  #nextReconnectDelayMs: number | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #rotationTimer: NodeJS.Timeout | undefined;
  #freshnessTimer: NodeJS.Timeout | undefined;
  #stopped = false;
  #resyncing = false;
  #needsResync = false;
  #generation = 0;
  #forceRefresh = false;

  constructor(options: HomeLiveStreamOptions) {
    requireScoped(
      options.initialSnapshot.homeId,
      options.homeId,
      'Initial runtime snapshot',
    );
    requireScoped(
      options.initialSnapshot.home.id,
      options.homeId,
      'Initial home summary',
    );
    if (
      !validRevision(options.initialSnapshot.eventSequence) ||
      !validRevision(options.initialSnapshot.worldRevision) ||
      !validRevision(options.initialSnapshot.configRevision)
    ) {
      throw new Error('Initial runtime snapshot revisions are invalid.');
    }
    this.#options = options;
    this.#socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.#reconnectDelayMilliseconds =
      options.reconnectDelayMilliseconds ?? DEFAULT_RECONNECT_DELAY_MS;
    this.#snapshot = options.initialSnapshot;
    this.#sequence = options.initialSnapshot.eventSequence;
    this.#trackFreshness();
    this.#options.handlers.onState?.('connecting');
    void this.#connect();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    clearTimeout(this.#freshnessTimer);
    this.#generation += 1;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#detachSocket()?.close(1000, 'dashboard closed');
    this.#options.handlers.onState?.('stopped');
  }

  // Refresh fields omitted from binary events without interrupting an unchanged stream.
  refreshAtCursor(snapshot: DomainRuntimeSnapshot): DomainRuntimeSnapshot | undefined {
    const prior = this.#snapshot;
    if (this.#stopped || this.#needsResync || this.#readySince === undefined ||
        snapshot.homeId !== prior.homeId || snapshot.home.id !== prior.home.id ||
        snapshot.home.householdId !== prior.home.householdId || snapshot.home.role !== prior.home.role ||
        snapshot.edge.homeId !== prior.homeId || snapshot.edge.id !== prior.edge.id ||
        snapshot.eventSequence !== this.#sequence || snapshot.configRevision !== prior.configRevision ||
        snapshot.worldRevision !== prior.worldRevision) return;
    this.#snapshot = snapshot;
    this.#trackFreshness();
    return this.#snapshot;
  }

  #detachSocket(): WebSocket | undefined {
    const socket = this.#socket;
    this.#socket = undefined;
    clearTimeout(this.#rotationTimer);
    this.#rotationTimer = undefined;
    // Ready can precede a failed subscription. A quiet home that stayed
    // connected for a full retry interval has recovered even without events.
    if (
      this.#readySince !== undefined &&
      performance.now() - this.#readySince >= MAX_RECONNECT_DELAY_MS
    ) {
      this.#nextReconnectDelayMs = undefined;
    }
    this.#readySince = undefined;
    return socket;
  }

  async #connect(): Promise<void> {
    if (this.#stopped || this.#socket) return;
    if (this.#needsResync) {
      await this.#fullResync();
      return;
    }
    const generation = ++this.#generation;
    try {
      const token = await this.#options.accessToken(this.#forceRefresh);
      this.#forceRefresh = false;
      if (this.#stopped || generation !== this.#generation) return;
      const socket = this.#socketFactory(
        liveEndpoint(
          this.#options.endpoint,
          this.#options.homeId,
          this.#sequence,
        ),
        LIVE_PROTOBUF_SUBPROTOCOL,
        `Bearer ${token}`,
      );
      this.#socket = socket;
      socket.on('open', () => {
        if (socket !== this.#socket || this.#stopped) return;
        if (socket.protocol !== LIVE_PROTOBUF_SUBPROTOCOL) {
          this.#contractFailure(
            new Error('Control plane did not negotiate protocol-v2 protobuf.'),
          );
          return;
        }
        this.#armRotation(MAX_CONNECTION_AGE_MS);
      });
      socket.on('message', (data, isBinary) => {
        if (socket !== this.#socket || this.#stopped) return;
        if (!isBinary) {
          this.#contractFailure(
            new Error('Live protocol-v2 stream sent a non-binary frame.'),
          );
          return;
        }
        try {
          const bytes = rawDataBytes(data);
          if (bytes.byteLength > MAX_LIVE_MESSAGE_BYTES) {
            throw new Error('Live protocol-v2 frame exceeds the 8 MiB limit.');
          }
          this.#handleEnvelope(bytes);
        } catch (error) {
          this.#contractFailure(
            error instanceof Error
              ? error
              : new Error('Live stream frame is invalid.'),
          );
        }
      });
      socket.on('error', (error) => {
        if (socket !== this.#socket || this.#stopped) return;
        this.#options.handlers.onError?.(error);
      });
      socket.on('close', (code) => {
        if (socket !== this.#socket) return;
        this.#detachSocket();
        if (this.#stopped || this.#resyncing) return;
        if (code === 4401) this.#forceRefresh = true;
        // The coordinator also uses 4403 for transport and subscription errors.
        // Confirm viewer access with a scoped read before retiring the room.
        if (code === 4403) { void this.#fullResync(); return; }
        this.#scheduleReconnect();
      });
    } catch (error) {
      if (this.#stopped || generation !== this.#generation) return;
      this.#options.handlers.onError?.(
        error instanceof Error
          ? error
          : new Error('Unable to authenticate the live stream.'),
      );
      this.#scheduleReconnect();
    }
  }

  #handleEnvelope(bytes: Uint8Array): void {
    const envelope = decodeLiveEnvelope(bytes);
    requireScoped(envelope.homeId, this.#options.homeId, 'Live envelope');
    if (!validRevision(envelope.sequence) || !envelope.payload) {
      throw new Error('Live envelope metadata is invalid.');
    }
    switch (envelope.payload.$case) {
      case 'ready': {
        const ready = envelope.payload.value;
        requireScoped(ready.homeId, this.#options.homeId, 'Live ready frame');
        if (
          !validRevision(ready.latestSequence) ||
          envelope.sequence !== ready.latestSequence
        ) {
          throw new Error('Live ready sequence is invalid.');
        }
        if (ready.latestSequence < this.#sequence) {
          throw new Error('Live ready sequence regressed.');
        }
        if (ready.reconnectAfterSeconds > 0) {
          this.#armRotation(
            Math.min(
              MAX_CONNECTION_AGE_MS,
              Math.max(
                1_000,
                ready.reconnectAfterSeconds * 1_000 -
                  RECONNECT_SAFETY_MARGIN_MS,
              ),
            ),
          );
        }
        this.#readySince ??= performance.now();
        this.#options.handlers.onState?.('live');
        return;
      }
      case 'runtimeSnapshot': {
        const value = envelope.payload.value;
        if (value.eventSequence !== envelope.sequence) {
          throw new Error('Live snapshot sequence metadata is inconsistent.');
        }
        if (value.eventSequence <= this.#sequence) return;
        if (
          value.worldRevision < this.#snapshot.worldRevision ||
          value.configRevision < this.#snapshot.configRevision
        ) {
          throw new Error('Live snapshot revision regressed.');
        }
        this.#applySnapshot(
          snapshotFromWire(
            value,
            this.#snapshot,
            this.#options.homeId,
          ),
        );
        return;
      }
      case 'runtimeEvent': {
        const event = envelope.payload.value;
        requireScoped(event.homeId, this.#options.homeId, 'Runtime event');
        if (event.sequence !== envelope.sequence) {
          throw new Error('Runtime event sequence metadata is inconsistent.');
        }
        if (event.sequence <= this.#sequence) return;
        if (event.sequence !== this.#sequence + 1) {
          throw new Error('Runtime event sequence gap detected.');
        }
        if (
          event.worldRevision < this.#snapshot.worldRevision ||
          event.worldRevision > this.#snapshot.worldRevision + 1 ||
          event.configRevision < this.#snapshot.configRevision ||
          event.configRevision > this.#snapshot.configRevision + 1
        ) {
          throw new Error('Runtime event revision gap detected.');
        }
        if (event.payload?.$case !== 'snapshot') {
          throw new Error('Runtime event does not contain a complete snapshot.');
        }
        const value = event.payload.value;
        if (
          value.eventSequence !== event.sequence ||
          value.worldRevision !== event.worldRevision ||
          value.configRevision !== event.configRevision
        ) {
          throw new Error('Runtime event snapshot metadata is inconsistent.');
        }
        this.#applySnapshot(
          snapshotFromWire(
            value,
            this.#snapshot,
            this.#options.homeId,
            event.emittedAtUnixMs,
          ),
        );
        return;
      }
      case 'resyncRequired':
        requireScoped(
          envelope.payload.value.homeId,
          this.#options.homeId,
          'Resync request',
        );
        void this.#fullResync();
        return;
    }
  }

  #applySnapshot(snapshot: DomainRuntimeSnapshot): void {
    if (snapshot.eventSequence > this.#sequence) this.#nextReconnectDelayMs = undefined;
    this.#snapshot = snapshot;
    this.#sequence = snapshot.eventSequence;
    this.#trackFreshness();
    this.#options.handlers.onSnapshot(this.#snapshot);
  }

  #trackFreshness(): void {
    clearTimeout(this.#freshnessTimer);
    const now = Date.now();
    const {snapshot, nextAt} = observeFreshness(this.#snapshot, now);
    this.#snapshot = snapshot;
    if (nextAt === undefined || this.#stopped) return;
    this.#freshnessTimer = setTimeout(() => {
      if (this.#stopped) return;
      const previous = this.#snapshot;
      this.#trackFreshness();
      if (this.#snapshot !== previous) this.#options.handlers.onSnapshot(this.#snapshot);
    }, Math.min(nextAt - now, 2_147_483_647));
    this.#freshnessTimer.unref();
  }

  #contractFailure(error: Error): void {
    this.#options.handlers.onError?.(error);
    void this.#fullResync();
  }

  async #fullResync(): Promise<void> {
    if (this.#stopped || this.#resyncing) return;
    const retryingHttp = this.#needsResync;
    this.#needsResync = true;
    this.#resyncing = true;
    this.#options.handlers.onState?.('resyncing');
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#detachSocket()?.close(1000, 'full runtime resync');
    try {
      const snapshot = await this.#options.fullResync();
      if (this.#stopped) return;
      requireScoped(snapshot.homeId, this.#options.homeId, 'Resync snapshot');
      requireScoped(snapshot.home.id, this.#options.homeId, 'Resync home');
      if (
        !validRevision(snapshot.eventSequence) ||
        !validRevision(snapshot.worldRevision) ||
        !validRevision(snapshot.configRevision)
      ) {
        throw new Error('Resync snapshot revisions are invalid.');
      }
      if (
        snapshot.eventSequence < this.#sequence ||
        snapshot.worldRevision < this.#snapshot.worldRevision ||
        snapshot.configRevision < this.#snapshot.configRevision
      ) {
        throw new Error('Resync snapshot revisions regressed.');
      }
      this.#applySnapshot(snapshot);
      this.#needsResync = false;
      // A recovered HTTP endpoint can return the same cursor in a quiet home.
      if (retryingHttp) this.#nextReconnectDelayMs = undefined;
    } catch (error) {
      if (!this.#stopped) {
        this.#options.handlers.onError?.(
          error instanceof Error
            ? error
            : new Error('Full runtime resync failed.'),
        );
      }
    } finally {
      this.#resyncing = false;
      if (!this.#stopped) this.#scheduleReconnect();
    }
  }

  #armRotation(delayMilliseconds: number): void {
    clearTimeout(this.#rotationTimer);
    this.#rotationTimer = setTimeout(() => {
      const socket = this.#socket;
      if (!socket || this.#stopped) return;
      this.#nextReconnectDelayMs = undefined;
      socket.close(1000, 'scheduled resumable reconnect');
    }, delayMilliseconds);
    this.#rotationTimer.unref();
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer) return;
    this.#options.handlers.onState?.('reconnecting');
    const delay = this.#nextReconnectDelayMs ?? this.#reconnectDelayMilliseconds;
    this.#nextReconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, delay * 2);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (!this.#stopped) void this.#connect();
    }, delay);
    this.#reconnectTimer.unref();
  }
}
