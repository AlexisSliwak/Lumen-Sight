import {randomUUID} from 'node:crypto';
import {holdTiming, isAutoReturn, isOverrideUntil, type AutoReturn, type OverrideUntil,
  type ReviewedOverride} from './generated/light-overrides.js';
import {parseHomeLifecycle, parseManualLightMode} from './types.js';
import type {
  CameraConnectionState,
  EdgeCamera,
  EdgeHome,
  EdgeLight,
  EdgeOccupancy,
  EdgeZone,
  DiscoveredCamera,
  HomeLifecycle,
  LightOverrideMode,
  RuntimeSnapshot,
} from './types.js';
import type {CloudLink} from './services/cloud.js';
import {InactiveEdgeLeaseError} from './services/authored-world.js';
import {cameraTelemetry} from './protocol-v2.js';
import type {HaLightState} from './services/home-assistant.js';
import {
  discoverOnvif,
  OnvifClient,
  type OnvifProfile,
} from './services/onvif.js';
import {
  solvePlanarCalibration,
  type CalibrationCorrespondence,
  type CalibrationOptions,
  type CameraCalibration,
} from './services/calibration.js';
import {cameraCredentialsAvailable, cameraSecret, cameraStreamUri, currentCalibration, paired, sourceFingerprint} from './services/camera-source.js';
import {FfmpegDecoder} from './services/rtsp.js';
import {ActivationIssues} from './services/activation-issues.js';
import {WorldBindings} from './services/world-bindings.js';
import type {SecretStore} from './services/secret-store.js';
import type {EdgeStore, FrameVersion} from './services/store.js';
import type {CoreControlPort} from './services/core-oracle.js';
import type {
  ActiveWorldConfiguration,
} from './services/world-configuration.js';

export interface RuntimeOptions {
  readonly edgeId: string;
  readonly store: EdgeStore;
  readonly secrets: SecretStore;
  readonly homeAssistant?: HomeAssistantPort;
  readonly cloud?: CloudLink;
  readonly ffmpegPath?: string;
  readonly pairedHomeId?: string;
  readonly leaseDisabled?: boolean;
}

export interface HomeAssistantPort {
  readonly connected: boolean;
  on(event: 'light-state', listener: (state: HaLightState) => void): unknown;
  on(event: 'connected', listener: () => void): unknown;
  on(event: 'disconnected', listener: () => void): unknown;
  disconnect(): void;
  lightCandidates(): Promise<readonly HaLightState[]>;
  setLight(entityId: string, on: boolean): Promise<void>;
}

export interface ConnectCameraInput {
  readonly cameraId?: string;
  readonly name: string;
  readonly kind: 'onvif' | 'rtsp';
  readonly address: string;
  readonly username?: string;
  readonly password?: string;
  readonly profileToken?: string;
  readonly cloudFallbackAllowed?: boolean;
}

export interface AddLightInput {
  readonly lightId?: string;
  readonly entityId: string;
  readonly name?: string;
}

export interface LightUpdate {
  readonly wallSwitchReturn?: AutoReturn;
  readonly zoneIds?: readonly string[];
  readonly outside?: boolean;
  readonly allowInferredOccupancy?: boolean;
  readonly managed?: boolean;
}

interface ManualOptions {
  readonly previousOverrideId?: string | null;
  readonly overrideId?: string;
  readonly overrideUntil?: OverrideUntil;
  readonly returnToAuto?: AutoReturn;
}

interface Hold {
  readonly light: EdgeLight;
  readonly rooms?: ReadonlyMap<string, string>;
  timer?: NodeJS.Timeout;
}

export interface ZoneSight {
  readonly zoneId: string;
  readonly state: 'clear' | 'blocked' | 'uncertain' | 'empty' | 'out_of_view';
  readonly cameraId?: string;
  readonly origin?: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly blockerId?: string;
  readonly policy?: 'legacy' | 'reachable' | 'in_view' | 'unknown';
  readonly reflection?: readonly [number, number, number];
  readonly errorM?: number;
}

export interface SightSnapshot {
  readonly worldRevision: number;
  readonly ageMs: number | null;
  readonly zones: readonly (ZoneSight & {readonly calibrated: boolean})[];
}

export interface ZoneDemand {
  readonly sight?: ZoneSight;
  readonly zoneId: string;
  readonly active: boolean;
  readonly outdoorOccupancy?: boolean;
  readonly reason:
    | 'none'
    | 'direct_visibility'
    | 'blind_occupancy'
    | 'manual_override';
  readonly transition?: EdgeZone['transition'];
}

export type CoreFrameSource = 'fresh' | 'missing' | 'reconcile';

const MAX_RECONNECT_COMMANDS = 16;

interface IdleCheckpoint {
  readonly home: EdgeHome;
  readonly source: CoreFrameSource;
  readonly authority: number;
  readonly session: symbol | undefined;
  lastFrameMs: number;
  readonly savedAtUnixMs: number;
  readonly body: string;
}

interface StableFrame {
  readonly homeId: string;
  readonly source: CoreFrameSource;
  readonly session: symbol | undefined;
  readonly authority: number;
  readonly awaiting: boolean;
  readonly version: FrameVersion;
  readonly occupancy: readonly EdgeOccupancy[] | undefined;
  readonly demands: readonly ZoneDemand[];
  readonly heldOnly: ReadonlySet<string>;
}

function sameOccupancy(value: EdgeOccupancy, previous: EdgeOccupancy | undefined): boolean {
  return previous !== undefined && previous.sectionId === value.sectionId &&
    previous.name === value.name && previous.count === value.count &&
    previous.uncertainCount === value.uncertainCount &&
    previous.coverageUncertain === value.coverageUncertain && previous.coverage === value.coverage &&
    previous.inferredOccupancyEnabled === value.inferredOccupancyEnabled &&
    previous.confidence === value.confidence && previous.outdoor === value.outdoor &&
    previous.lastEvidenceMonotonicMs === value.lastEvidenceMonotonicMs &&
    previous.expiresMonotonicMs === value.expiresMonotonicMs;
}

function sameDemand(value: ZoneDemand, previous: ZoneDemand | undefined): boolean {
  return previous !== undefined && previous.zoneId === value.zoneId && previous.active === value.active &&
    previous.reason === value.reason && previous.transition === value.transition &&
    previous.outdoorOccupancy === value.outdoorOccupancy;
}

// Unknown checkpoint extensions may carry restore state even without tokens.
function emptyCheckpointTime(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 2 ||
      !('captured_at_ms' in value) || typeof value.captured_at_ms !== 'number' ||
      !Number.isSafeInteger(value.captured_at_ms) || value.captured_at_ms < 0 ||
      !('tokens' in value) || !Array.isArray(value.tokens) || value.tokens.length !== 0) return;
  return value.captured_at_ms;
}

interface PendingLightCommand {
  readonly desiredOn: boolean;
  superseded: number;
  retryDue: boolean;
  // At least one send for this target may still produce a physical report.
  awaitingReport: boolean;
}

// A single-room hold can reject a busy room on sight. Across several
// rooms, build one index per frame. Repeated IDs cannot prove vacancy.
function matchingReadings<T>(readings: readonly T[], key: (item: T) => string,
                             qualifies: (item: T) => boolean, single: boolean) {
  if (single) return (id: string) => {
    let seen = false;
    for (const item of readings) {
      if (key(item) !== id) continue;
      if (seen || !qualifies(item)) return false;
      seen = true;
    }
    return seen;
  };
  const matches = new Map<string, boolean>();
  for (const item of readings) {
    const id = key(item);
    matches.set(id, !matches.has(id) && qualifies(item));
  }
  return (id: string) => matches.get(id) === true;
}

function lightTopology(bindings: WorldBindings | undefined) {
  if (!bindings) return;
  const {sections, zones} = bindings.configuration;
  const confirmedSections = new Set(sections.filter(section => section.confirmed).map(section => section.id));
  return {
    bindings,
    zones: new Map(zones.map(zone => [zone.id, {
      sectionId: zone.sectionId,
      confirmed: zone.confirmed,
      sectionConfirmed: confirmedSections.has(zone.sectionId),
      fixtureIds: new Set(zone.fixtureIds),
    }])),
  };
}

export class EdgeRuntime {
  readonly #edgeId: string;
  readonly #pairedHomeId: string | undefined;
  readonly #store: EdgeStore;
  readonly #secrets: SecretStore;
  readonly #homeAssistant: HomeAssistantPort | undefined;
  readonly #cloud: CloudLink | undefined;
  readonly #pendingCommands = new Map<string, PendingLightCommand>();
  #confirmation: {
    readonly generation: number;
    readonly touched: Set<string>;
    readonly read: Promise<ReadonlyMap<string, HaLightState> | undefined>;
  } | undefined;
  readonly #retryTimers = new Map<string, NodeJS.Timeout>();
  readonly #latestMode = new Map<string, symbol>();
  readonly #holds = new Map<string, Map<string, Hold>>();
  readonly #cameraFrames = new Map<string, number>();
  readonly #cloudRequests = new Map<string, {camera: EdgeCamera; controller: AbortController}>();
  readonly #awaitingDemand = new Set<string>();
  readonly #recoveringAuto = new Map<string, Set<string>>();
  readonly #idleCheckpoints = new Map<string, IdleCheckpoint>();
  #stableFrame: StableFrame | undefined;
  // A pending-off zone can sustain a lamp, but cannot initiate a physical ON.
  readonly #heldOnly = new Map<string, ReadonlySet<string>>();
  readonly #commandAttempts = new Map<string, number>();
  readonly #bindings = new Map<string, WorldBindings>();
  readonly #latestSight = new Map<string, {
    readonly worldRevision: number;
    readonly at: number;
    readonly zones: readonly ZoneSight[];
  }>();
  readonly #ffmpegPath: string | undefined;
  #preview: AbortController | undefined;
  #haGeneration = 0;
  #haBatch: {readonly touched: Set<string>} | undefined;
  readonly #liveObservations = new Map<string, symbol>();
  #cloudConnected = false;
  #outboxWakePending = false;
  readonly #leaseDisabled: boolean;
  #activeLease = false;
  #core: CoreControlPort | undefined;
  #stopped = false;

  constructor(options: RuntimeOptions) {
    this.#edgeId = options.edgeId;
    this.#pairedHomeId = options.pairedHomeId;
    this.#ffmpegPath = options.ffmpegPath;
    this.#store = options.store;
    this.#secrets = options.secrets;
    this.#homeAssistant = options.homeAssistant;
    this.#cloud = options.cloud;
    this.#store.bindAuthority(this.#edgeId);
    this.#leaseDisabled = options.leaseDisabled === true;
    if (this.#leaseDisabled && !this.authorityReleased) this.#store.setActiveLease(false);
    this.#activeLease = !this.authorityReleased && options.store.activeLease();
    for (const home of this.listHomes()) this.#awaitingDemand.add(home.id);
    this.#cloud?.on('connected', () => {
      this.#cloudConnected = true;
    });
    this.#cloud?.on('disconnected', () => {
      this.#cloudConnected = false;
    });
    this.#homeAssistant?.on('light-state', (state: HaLightState) => {
      void this.observeLightState(state).catch(reportRuntimeFailure);
    });
    this.#homeAssistant?.on('connected', () => {
      void this.reconcileLights().catch(reportRuntimeFailure);
    });
    this.#homeAssistant?.on('disconnected', () => {
      this.#haGeneration += 1;
      const batch = {touched: new Set<string>()};
      this.#haBatch = batch;
      void this.#markMissingLights(new Set(), batch).finally(() => {
        if (this.#haBatch === batch) this.#haBatch = undefined;
      }).catch(reportRuntimeFailure);
    });
  }

  start(): void {
    this.#stopped = false;
    if (this.authorityReleased) return;
    for (const home of this.listHomes()) this.#restoreHolds(home.id);
    this.#cloud?.start();
  }

  attachCore(core: CoreControlPort): void {
    this.#core = core;
  }

  stop(): void {
    this.#store.invalidateAuthority();
    this.#stopped = true;
    this.#clearHolds();
    this.#preview?.abort();
    this.#latestSight.clear();
    this.#idleCheckpoints.clear();
    this.#stableFrame = undefined;
    this.#cameraFrames.clear();
    this.#cancelFallbacks();
    this.#haGeneration += 1;
    this.#haBatch = undefined;
    this.#cloud?.stop();
    this.#homeAssistant?.disconnect();
    this.#cancelLightCommands();
  }

  #cancelLightCommands(): void {
    for (const timer of this.#retryTimers.values()) clearTimeout(timer);
    this.#retryTimers.clear();
    this.#confirmation = undefined;
    this.#commandAttempts.clear();
    this.#pendingCommands.clear();
    this.#recoveringAuto.clear();
  }

  get authorityGeneration(): number {
    return this.#store.authorityGeneration;
  }

  get authorityReleased(): boolean {
    return !this.#store.ownsAuthority(this.#edgeId);
  }

  acceptsHome(homeId: string): boolean {
    return !this.#pairedHomeId || this.#pairedHomeId === homeId;
  }

  releaseAuthority(homeId?: string): void {
    if (homeId) this.#requiredHome(homeId);
    if (this.authorityReleased) return;
    this.#store.releaseAuthority(this.#edgeId);
    this.#clearHolds();
    this.#activeLease = false;
    this.#idleCheckpoints.clear();
    this.#stableFrame = undefined;
    this.#cancelFallbacks();
    this.#preview?.abort();
    this.#cancelLightCommands();
    this.#cloud?.stop();
    this.#cloudConnected = false;
  }

  setActiveLease(active: boolean): void {
    if (this.authorityReleased || (active && (this.#stopped || this.#leaseDisabled))) return;
    this.#store.setActiveLease(active);
    if (active !== this.#activeLease) {
      for (const home of this.listHomes()) this.#awaitingDemand.add(home.id);
    }
    this.#activeLease = active;
    if (!active) this.#cancelLightCommands();
  }

  listHomes(): EdgeHome[] {
    return this.#store.listHomes().filter(home => this.acceptsHome(home.id));
  }

  upsertHome(input: {
    readonly id: string;
    readonly name: string;
    readonly lifecycle?: HomeLifecycle;
    readonly worldRevision?: number;
    readonly configRevision?: number;
  }): EdgeHome {
    if (!this.acceptsHome(input.id)) throw new Error('The property is not paired with this edge.');
    const previous = this.#store.home(input.id);
    const home: EdgeHome = {
      id: input.id,
      name: input.name,
      lifecycle: parseHomeLifecycle(input.lifecycle === undefined ? previous?.lifecycle ?? 'draft' : input.lifecycle),
      worldRevision: input.worldRevision ?? previous?.worldRevision ?? 0,
      configRevision: input.configRevision ?? previous?.configRevision ?? 0,
      eventSequence: previous?.eventSequence ?? 0,
    };
    this.#store.upsertHome(home);
    this.#event(home.id, 'home_updated', home);
    return this.#requiredHome(home.id);
  }

  syncHome(input: {
    readonly id: string;
    readonly name: string;
    readonly lifecycle: HomeLifecycle;
    readonly worldRevision: number;
    readonly configRevision: number;
    readonly eventSequence: number;
  }): EdgeHome {
    if (!this.acceptsHome(input.id)) throw new Error('The property is not paired with this edge.');
    const home: EdgeHome = {
      id: input.id,
      name: input.name,
      lifecycle: parseHomeLifecycle(input.lifecycle),
      worldRevision: input.worldRevision,
      configRevision: input.configRevision,
      eventSequence: input.eventSequence,
    };
    this.#store.upsertHome(home);
    return this.#requiredHome(home.id);
  }

  syncWorldRevision(homeId: string, worldRevision: number): EdgeHome {
    const previous = this.#requiredHome(homeId);
    if (
      !Number.isSafeInteger(worldRevision) ||
      worldRevision < previous.worldRevision
    ) {
      throw new Error('World revision must be monotonic.');
    }
    this.#store.upsertHome({...previous, worldRevision});
    return this.#requiredHome(homeId);
  }

  worldConfiguration(homeId: string): ActiveWorldConfiguration | undefined {
    this.#requiredHome(homeId);
    return this.#bindings.get(homeId)?.configuration;
  }

  setWorldConfiguration(
    homeId: string,
    configuration: ActiveWorldConfiguration,
  ): void {
    this.#requiredHome(homeId);
    this.#bindings.set(homeId, new WorldBindings(configuration));
    this.#restoreHolds(homeId);
    this.#idleCheckpoints.delete(homeId);
    this.#stableFrame = undefined;
    this.#awaitingDemand.add(homeId);
    this.#cancelLightCommands();
    this.#latestSight.clear();
  }

  homeSynchronized(homeId: string): void {
    this.#requiredHome(homeId);
    this.#restoreHolds(homeId);
    this.#idleCheckpoints.delete(homeId);
    this.#stableFrame = undefined;
    this.#awaitingDemand.add(homeId);
    this.#latestSight.delete(homeId);
    this.#cancelLightCommands();
    this.#cancelFallbacks(homeId);
    this.#cameraFrames.clear();
  }

  publishReconstruction(
    homeId: string,
    captureId: string,
    result: Readonly<Record<string, unknown>>,
  ): void {
    this.#requiredHome(homeId);
    this.#event(homeId, 'reconstruction_preview', {
      captureId,
      ...result,
    });
  }

  async syncCatalog(
    homeId: string,
    cameras: readonly Record<string, unknown>[],
    lights: readonly Record<string, unknown>[],
  ): Promise<void> {
    const publish = await this.prepareCatalogSync(homeId, cameras, lights);
    this.#store.transaction(publish);
    this.homeSynchronized(homeId);
  }

  /** Fetch adapter observations without exposing an uncommitted catalog. */
  async prepareCatalogSync(
    homeId: string,
    cameras: readonly Record<string, unknown>[],
    lights: readonly Record<string, unknown>[],
  ): Promise<() => void> {
    const preparationStartedAt = Date.now();
    let candidates: Map<string, HaLightState> | undefined;
    if (this.#homeAssistant) {
      try {
        candidates = new Map(
          (await this.#homeAssistant.lightCandidates()).map((state) => [
            state.entityId,
            state,
          ]),
        );
      } catch {
        // Preserve cached telemetry while Home Assistant is temporarily offline.
      }
    }
    return () => this.#syncCatalog(homeId, cameras, lights, candidates, preparationStartedAt);
  }

  #syncCatalog(
    homeId: string,
    cameras: readonly Record<string, unknown>[],
    lights: readonly Record<string, unknown>[],
    candidates: ReadonlyMap<string, HaLightState> | undefined,
    preparationStartedAt: number,
  ): void {
    this.#requiredHome(homeId);
    const priorCameras = new Map(
      this.#store.cameras(homeId).map((camera) => [camera.id, camera]),
    );
    const synchronizedCameraIds = new Set<string>();
    for (const source of cameras) {
      const id = wireString(source, 'id');
      if (synchronizedCameraIds.has(id)) throw new Error('Duplicate camera ID in catalog.');
      synchronizedCameraIds.add(id);
      const previous = priorCameras.get(id);
      const sourceKind = wireString(source, 'source_kind', previous?.sourceKind ?? 'onvif');
      if (sourceKind !== 'rtsp' && sourceKind !== 'onvif') throw new Error('Unknown camera source kind.');
      const local = previous && paired(previous) && previous.sourceKind === sourceKind ? previous : undefined;
      const fit = local ? this.#store.calibration(homeId, id) : undefined;
      // A snapshot queued immediately after calibration can predate our
      // receipt. Only a matching, locally committed fit can survive that race.
      const pending = source.calibrated === false && source.calibration_status === 'queued';
      const calibrated = Boolean(local && currentCalibration(local, fit) && (source.calibrated === true || pending));
      const allowed = source.cloud_inference_enabled === true;
      const consentChanged = allowed !== previous?.cloudFallbackAllowed;
      const sampleFps = wireNumber(source, 'inference_fps', 5);
      if (sampleFps <= 0 || sampleFps > 60) throw new Error('Invalid camera inference frame rate.');
      if (previous && !calibrated) this.#store.removeCamera(homeId, id);
      this.#store.upsertCamera({
        homeId,
        id,
        name: wireString(source, 'name', id),
        sourceKind,
        sourceAddress: local?.sourceAddress ?? '',
        secretRef: local?.secretRef ?? `unpaired-${id}`,
        // Only local camera discovery supplies a device stream token. Preserve
        // the exact local identity used to validate the calibration.
        ...(local?.profileToken ? {profileToken: local.profileToken} : {}),
        state: local?.state ?? 'offline',
        calibrated,
        ...(calibrated && local?.calibrationId ? {calibrationId: local.calibrationId} : {}),
        eyeCalibrated: calibrated && Boolean(fit?.vertical),
        ...(calibrated && fit?.sightPolicy ? {sightPolicy: fit.sightPolicy} : {}),
        ...(calibrated && fit ? {reprojectionErrorPixels: fit.reprojectionErrorPixels} : {}),
        cloudFallbackAllowed: allowed,
        consentRevision: (previous?.consentRevision ?? 0) + Number(consentChanged),
        cloudFallbackActive: calibrated && allowed && local?.cloudFallbackActive === true,
        sampleFps,
        healthIssue: local ? local.healthIssue ?? null : 'source_unbound',
        ...(local
          ? local.diagnostic ? {diagnostic: local.diagnostic} : {}
          : {diagnostic: 'Authored camera awaits local source credentials.'}),
        ...(local?.lastFrameAt ? {lastFrameAt: local.lastFrameAt} : {}),
        observedAt: local?.observedAt ?? Date.now(),
      });
    }
    for (const cameraId of priorCameras.keys()) {
      if (!synchronizedCameraIds.has(cameraId)) {
        this.#store.removeCamera(homeId, cameraId);
      }
    }

    const priorLights = new Map(
      this.#store.lights(homeId).map((light) => [light.id, light]),
    );
    const synchronizedLightIds = new Set<string>();
    for (const source of lights) {
      const id = wireString(source, 'id');
      if (synchronizedLightIds.has(id)) throw new Error('Duplicate light ID in catalog.');
      synchronizedLightIds.add(id);
      const entityId = wireString(source, 'entity_id');
      const previous = priorLights.get(id);
      const previousTelemetry = previous?.entityId === entityId ? previous : undefined;
      const observed = candidates?.get(entityId);
      // A live event received during preparation outranks the older HA snapshot.
      const actual = previousTelemetry && (observed
        ? previousTelemetry.observedAt > observed.observedAt
        : previousTelemetry.observedAt >= preparationStartedAt)
        ? previousTelemetry : observed;
      const reportedState =
        actual?.reportedState ??
        (candidates ? 'unavailable' : previousTelemetry?.reportedState ?? 'unknown');
      // A permanent force is a fixture setting. A temporary hold or a wall
      // switch belongs to the physical device that was under control.
      const reset = previous && !previousTelemetry &&
        (previous.overrideUntil !== undefined || previous.overrideMode === 'external_override');
      const mode = reset ? 'auto' : previous?.overrideMode ?? wireString(source, 'override_mode', 'auto');
      const overrideMode = mode === 'external_override' ? mode : parseManualLightMode(mode);
      const overrideId = previous ? previous.overrideId : source.override_id;
      const overrideUntil = previous ? previous.overrideUntil : source.override_until;
      const wallSwitchReturn = source.wall_switch_return;
      if ((wallSwitchReturn !== undefined && !isAutoReturn(wallSwitchReturn)) ||
          (overrideUntil !== undefined && !isOverrideUntil(overrideUntil))) {
        throw new Error('Invalid synchronized override settings.');
      }
      this.#store.upsertLight({
        homeId,
        id,
        name: wireString(source, 'display_name', entityId),
        entityId,
        zoneIds: wireArray(source, 'zone_ids').map(String).sort(),
        outside: wireString(source, 'classification', 'indoor') === 'outdoor_property',
        allowInferredOccupancy: source.inferred_occupancy_eligible === true,
        managed: source.managed === true,
        desiredOn: overrideMode === 'forced_on' || overrideMode === 'forced_off'
          ? overrideMode === 'forced_on'
          : reset ? reportedState === 'on' : previous?.desiredOn ?? (reportedState === 'on' || source.desired_on === true),
        reportedState,
        overrideMode,
        ...(overrideMode !== 'auto' && typeof overrideId === 'string' && {overrideId}),
        ...(overrideMode !== 'auto' && overrideUntil !== undefined && {overrideUntil}),
        ...(wallSwitchReturn && {wallSwitchReturn}),
        connected: actual?.connected ?? (candidates ? false : previousTelemetry?.connected ?? false),
        lastReason: reset ? 'resume_auto' : previous?.lastReason ?? wireString(source, 'last_reason', 'catalog_sync'),
        observedAt: actual?.observedAt ?? (candidates ? Date.now() : previousTelemetry?.observedAt ?? 0),
      });
    }
    for (const lightId of priorLights.keys()) {
      if (!synchronizedLightIds.has(lightId)) {
        this.#store.removeLight(homeId, lightId);
      }
    }
  }

  homeStatus(homeId: string): Omit<RuntimeSnapshot, 'cameras' | 'lights' | 'occupancy' | 'zones'> {
    const home = this.#requiredHome(homeId);
    const paused = this.#store.localPauseRevision(homeId);
    return {
      home,
      ...(paused === undefined ? {} : {
        appliedLifecycle: 'shadow',
        lifecycleStatus: 'local_pause',
        appliedConfigRevision: paused,
      }),
      edgeId: this.#edgeId,
      connectedToCloud: this.#cloudConnected,
      activeLease: this.#activeLease && !this.#stopped && !this.authorityReleased,
    };
  }

  snapshot(homeId: string): RuntimeSnapshot {
    return {
      ...this.homeStatus(homeId),
      cameras: this.#cameraRows(homeId),
      lights: this.#store.lights(homeId),
      occupancy: this.#store.occupancy(homeId),
      zones: this.#store.zones(homeId),
    };
  }

  lights(homeId: string): EdgeLight[] {
    this.#requiredHome(homeId);
    return this.#store.lights(homeId);
  }

  occupancy(homeId: string): EdgeOccupancy[] {
    this.#requiredHome(homeId);
    return this.#store.occupancy(homeId);
  }

  cameras(homeId: string): EdgeCamera[] {
    this.#requiredHome(homeId);
    return this.#cameraRows(homeId);
  }

  #cameraRows(homeId: string): EdgeCamera[] {
    return this.#store.cameras(homeId).map(camera => this.#frameTelemetry(camera));
  }

  camera(homeId: string, cameraId: string): EdgeCamera | undefined {
    this.#requiredHome(homeId);
    const camera = this.#store.camera(homeId, cameraId);
    return camera ? this.#frameTelemetry(camera) : undefined;
  }

  #frameTelemetry(camera: EdgeCamera): EdgeCamera {
    const lastFrameAt = this.#cameraFrames.get(camera.secretRef);
    return lastFrameAt ? {...camera, lastFrameAt} : camera;
  }

  noteDecodedFrame(camera: EdgeCamera, atUnixMs: number): void {
    if (!this.#stopped && Number.isSafeInteger(atUnixMs) && atUnixMs > 0) {
      this.#cameraFrames.set(camera.secretRef, atUnixMs);
    }
  }

  #cancelFallbacks(homeId?: string, cameraId?: string): void {
    for (const [key, request] of this.#cloudRequests) {
      if (homeId && request.camera.homeId !== homeId) continue;
      if (cameraId && request.camera.id !== cameraId) continue;
      if (homeId && !cameraId && this.fallbackCurrent(request.camera)) continue;
      request.controller.abort();
      this.#cloudRequests.delete(key);
    }
  }

  fallbackCurrent(source: EdgeCamera): boolean {
    if (this.#stopped || this.authorityReleased || !source.cloudFallbackAllowed) return false;
    const current = this.#store.camera(source.homeId, source.id);
    return current?.cloudFallbackAllowed === true && current.calibrated &&
      current.calibrationId === source.calibrationId && current.secretRef === source.secretRef &&
      current.consentRevision === source.consentRevision;
  }

  async withCloudConsent<T>(
    camera: EdgeCamera,
    signal: AbortSignal,
    infer: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!this.fallbackCurrent(camera)) throw new Error('Cloud inference approval changed.');
    const controller = new AbortController();
    const key = camera.secretRef;
    this.#cloudRequests.get(key)?.controller.abort();
    this.#cloudRequests.set(key, {camera, controller});
    try {
      const active = AbortSignal.any([signal, controller.signal]);
      active.throwIfAborted();
      const result = await infer(active);
      active.throwIfAborted();
      if (!this.fallbackCurrent(camera)) throw new Error('Cloud inference approval changed.');
      return result;
    } finally {
      if (this.#cloudRequests.get(key)?.controller === controller) this.#cloudRequests.delete(key);
    }
  }

  /** One bounded local preview, including cameras awaiting their first calibration. */
  async calibrationFrame(
    homeId: string,
    cameraId: string,
    signal?: AbortSignal,
  ): Promise<{width: number; height: number; rgb: Uint8Array}> {
    this.#requiredHome(homeId);
    const camera = this.#requiredCamera(homeId, cameraId);
    if (this.#stopped || this.#preview) throw new Error('Camera preview is unavailable or busy.');
    const preview = new AbortController();
    this.#preview = preview;
    const deadline = AbortSignal.any([preview.signal, AbortSignal.timeout(12_000),
      ...(signal ? [signal] : [])]);
    try {
      deadline.throwIfAborted();
      const uri = await cameraStreamUri(camera, this.#secrets, deadline);
      deadline.throwIfAborted();
      const decoder = new FfmpegDecoder(cameraId, uri, {
        ...(this.#ffmpegPath ? {ffmpegPath: this.#ffmpegPath} : {}),
        width: 640, height: 640, fps: 2, queueCapacity: 1,
      });
      for await (const frame of decoder.frames(deadline)) {
        deadline.throwIfAborted();
        if (this.#requiredCamera(homeId, cameraId).secretRef !== camera.secretRef) break;
        return {width: frame.width, height: frame.height, rgb: frame.rgb};
      }
    } catch {
      // A decoder may include a private endpoint or profile in its diagnostic.
    } finally {
      preview.abort();
      this.#preview = undefined;
    }
    throw new Error('No live calibration frame is available for this source.');
  }

  /** Memory-only evidence. The device UI never needs native track or actor IDs. */
  latestSight(homeId: string): SightSnapshot {
    const {worldRevision} = this.#requiredHome(homeId);
    const frame = this.#latestSight.get(homeId);
    const ageMs = frame ? Math.max(0, monotonicMs() - frame.at) : null;
    if (this.#stopped || !frame || frame.worldRevision !== worldRevision || ageMs === null || ageMs > 5_000) {
      return {worldRevision, ageMs: null, zones: []};
    }
    const bindings = this.#bindings.get(homeId);
    const sources = new Map(this.cameras(homeId).map(camera => [
      bindings?.camera(camera.id)?.id ?? camera.id, camera,
    ]));
    return {worldRevision, ageMs, zones: frame.zones.map(({cameraId, ...sight}) => {
      const camera = cameraId ? sources.get(cameraId) : undefined;
      return {...sight, ...(camera ? {cameraId: camera.id} : {}),
        calibrated: camera?.calibrated === true && paired(camera)};
    })};
  }

  authoredCameraId(homeId: string, cameraId: string): string {
    const bindings = this.#bindings.get(homeId);
    if (!bindings) return cameraId;
    const definition = bindings.camera(cameraId);
    if (!definition) throw new Error('Camera does not identify a unique authored source.');
    return definition.id;
  }

  async discoverCameras(): Promise<readonly DiscoveredCamera[]> {
    return await discoverOnvif();
  }

  async pauseLocally(homeId: string, expectedRevision: number, idempotencyKey: string): Promise<EdgeHome> {
    if (!this.homeStatus(homeId).activeLease) throw new InactiveEdgeLeaseError();
    const receipt = await this.#store.runCommand<EdgeHome>(idempotencyKey, homeId, ['local.pause', expectedRevision],
      async record => this.setLifecycle(homeId, 'shadow', expectedRevision, undefined, {origin: 'local', record}));
    // An exact retry can replay a durable receipt after a later Owner resumed automation.
    const current = this.homeStatus(homeId);
    if (!current.activeLease) throw new InactiveEdgeLeaseError();
    if (current.home.lifecycle !== 'shadow' || current.home.configRevision !== receipt.configRevision ||
        current.appliedConfigRevision !== receipt.configRevision) {
      throw new RevisionConflictError(expectedRevision, current.home.configRevision);
    }
    return receipt;
  }

  setLifecycle(
    homeId: string,
    lifecycle: HomeLifecycle,
    expectedConfigRevision?: number,
    candidateConfiguration?: ActiveWorldConfiguration,
    request?: {
      readonly origin: 'local' | 'coordinator';
      readonly acknowledgedLocalPauseRevision?: number;
      readonly record: (home: EdgeHome) => void;
    },
  ): EdgeHome {
    parseHomeLifecycle(lifecycle);
    const previous = this.#requiredHome(homeId);
    if (expectedConfigRevision !== undefined) {
      this.#expectRevision(homeId, expectedConfigRevision);
    }
    const origin = request?.origin ?? 'coordinator';
    if (origin === 'local' && (lifecycle !== 'shadow' || expectedConfigRevision === undefined)) {
      throw new Error('A local lifecycle command may only pause automation.');
    }
    const pause = this.#store.localPauseRevision(homeId);
    if (lifecycle === 'active') {
      if (pause !== undefined && request?.acknowledgedLocalPauseRevision !== pause) {
        throw new ActivationReadinessError(['local_pause_acknowledgement_required']);
      }
      const blockers = this.#activationReadiness(homeId, candidateConfiguration).blockers;
      if (blockers.length > 0) {
        throw new ActivationReadinessError(blockers);
      }
    }
    const home: EdgeHome = {
      ...previous,
      lifecycle,
      configRevision:
        expectedConfigRevision === undefined
          ? previous.configRevision
          : expectedConfigRevision + 1,
    };
    const committed = this.#store.transaction(() => {
      this.#store.upsertHome(home);
      if (origin === 'local') this.#store.setLocalPauseRevision(homeId, home.configRevision);
      if (lifecycle === 'active' && pause !== undefined) this.#store.setLocalPauseRevision(homeId, undefined);
      this.#event(homeId, 'home_lifecycle', {lifecycle, origin, configRevision: home.configRevision});
      const current = this.#requiredHome(homeId);
      request?.record(current);
      return current;
    });
    if (previous.lifecycle !== lifecycle) {
      this.#awaitingDemand.add(homeId);
      if (lifecycle !== 'active') this.#cancelLightCommands();
    }
    return committed;
  }

  async connectCamera(
    homeId: string,
    input: ConnectCameraInput,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<EdgeCamera> {
    return await this.#store.runCommand(idempotencyKey, homeId,
      ['camera.connect', expectedRevision, input], async (record) => {
      this.#expectRevision(homeId, expectedRevision);
      const cameraId = input.cameraId ?? randomUUID();
      const previous = this.#store.camera(homeId, cameraId);
      const secretRef = `camera-${randomUUID()}`;
      const requireCurrentBinding = (): void => {
        this.#expectRevision(homeId, expectedRevision);
        if (this.#store.camera(homeId, cameraId)?.secretRef !== previous?.secretRef) {
          throw new Error('Camera source binding changed while replacement was being prepared.');
        }
      };
      let secret: string;
      let profileToken = input.profileToken;
      let sourceAddress = input.address;
      let profile: OnvifProfile | undefined;

      if (input.kind === 'onvif') {
        if (!input.username || input.password === undefined) {
          throw new Error('ONVIF connection requires a username and password.');
        }
        secret = JSON.stringify({
          endpoint: input.address,
          username: input.username,
          password: input.password,
        });
        const client = new OnvifClient(input.address, {
          username: input.username,
          password: input.password,
        });
        const profiles = await client.profiles();
        profile = profileToken
          ? profiles.find((candidate) => candidate.token === profileToken)
          : chooseInferenceProfile(profiles);
        if (!profile) throw new Error('Requested ONVIF profile was not found.');
        profileToken = profile.token;
        sourceAddress = new URL(input.address).origin;
      } else {
        const parsed = new URL(input.address);
        if (!['rtsp:', 'rtsps:'].includes(parsed.protocol)) {
          throw new Error('Camera stream URL must use RTSP or RTSPS.');
        }
        const safeAddress = new URL(input.address);
        safeAddress.username = '';
        safeAddress.password = '';
        safeAddress.search = '';
        safeAddress.hash = '';
        sourceAddress = safeAddress.toString();
        secret = JSON.stringify({
          stream_uri: parsed.toString(),
          username: input.username,
          password: input.password,
        });
      }

      requireCurrentBinding();

      const camera: EdgeCamera = {
        homeId,
        id: cameraId,
        name: input.name,
        sourceKind: input.kind,
        sourceAddress,
        secretRef,
        ...(profileToken ? {profileToken} : {}),
        state: 'offline',
        calibrated: false,
        cloudFallbackAllowed: input.cloudFallbackAllowed ?? false,
        cloudFallbackActive: false,
        sampleFps: 5,
        diagnostic: profile
          ? `ONVIF Profile ${profile.profile} ${profile.width ?? '?'}x${profile.height ?? '?'}`
          : 'Manual RTSP source',
        observedAt: Date.now(),
      };
      try {
        // Immutable references keep the prior camera usable until the catalog
        // and receipt commit, even if validation, persistence or a rival fails.
        await this.#secrets.set(secretRef, secret);
        await this.#store.serializeWorldMutation(homeId, async () => {
          requireCurrentBinding();
          this.#store.transaction(() => {
            if (this.#requiredHome(homeId).lifecycle === 'active') {
              throw new Error('Switch the property to shadow before changing camera sources.');
            }
            this.#store.removeCamera(homeId, cameraId);
            this.#store.upsertCamera(camera);
            // Local source binding does not own the cloud configuration revision.
            this.#event(homeId, 'camera_connected', cameraTelemetry(camera));
            record(camera);
          });
          this.#latestSight.delete(homeId);
          this.#cancelFallbacks(homeId, cameraId);
          if (previous) this.#cameraFrames.delete(previous.secretRef);
          try {
            if (previous?.secretRef && !this.#store.listHomes().some((home) =>
              this.#store.cameras(home.id).some((value) => value.secretRef === previous.secretRef))) {
              await this.#secrets.remove(previous.secretRef);
            }
          } catch {
            // Cleanup cannot turn an already committed binding into a failed request.
          }
        });
      } catch (error) {
        await this.#secrets.remove(secretRef).catch(() => undefined);
        throw error;
      }
      return camera;
    });
  }

  async updateCameraState(
    homeId: string,
    cameraId: string,
    state: CameraConnectionState,
    report: {diagnostic?: string; cloudFallbackActive?: boolean; healthIssue?: EdgeCamera['healthIssue']} = {},
  ): Promise<EdgeCamera> {
    const previous = this.#requiredCamera(homeId, cameraId);
    const camera: EdgeCamera = {
      ...this.#frameTelemetry(previous),
      state,
      healthIssue: report.healthIssue ?? null,
      ...(report.diagnostic ? {diagnostic: report.diagnostic} : {}),
      cloudFallbackActive: report.cloudFallbackActive ?? previous.cloudFallbackActive,
      observedAt: Date.now(),
    };
    this.#store.upsertCamera(camera);
    this.#event(homeId, 'camera_state', cameraTelemetry(camera));
    return camera;
  }

  async calibrateCamera(
    homeId: string,
    cameraId: string,
    correspondences: readonly CalibrationCorrespondence[],
    floorY: number,
    forwardWorld: readonly [number, number, number],
    idempotencyKey: string,
    expectedRevision: number,
    options: CalibrationOptions = {imageSpace: 'rtmo_640'},
  ): Promise<EdgeCamera> {
    return await this.#store.runCommand(idempotencyKey, homeId,
      ['camera.calibrate', expectedRevision, cameraId, correspondences, floorY, forwardWorld, options], async (record) => {
      this.#expectRevision(homeId, expectedRevision);
      const camera = this.#requiredCamera(homeId, cameraId);
      const authority = this.authorityGeneration;
      await cameraSecret(camera, this.#secrets);
      const fit = solvePlanarCalibration(correspondences, floorY, forwardWorld, options);
      const maximumErrorPixels = 3;
      const calibration = {...fit, calibrationId: randomUUID(), sourceFingerprint: sourceFingerprint(camera)};
      const reprojectionErrorPixels = calibration.reprojectionErrorPixels;
      if (
        !Number.isFinite(reprojectionErrorPixels) ||
        reprojectionErrorPixels < 0 ||
        reprojectionErrorPixels > maximumErrorPixels
      ) {
        throw new Error(
          `Camera calibration reprojection error must be at most ${maximumErrorPixels} px.`,
        );
      }
      return this.#store.transaction(() => {
        this.#expectRevision(homeId, expectedRevision);
        const previous = this.#requiredCamera(homeId, cameraId);
        if (authority !== this.authorityGeneration || sourceFingerprint(previous) !== calibration.sourceFingerprint) {
          throw new Error('Camera source or authority changed during calibration.');
        }
        if (this.#requiredHome(homeId).lifecycle === 'active') {
          throw new Error('Switch the property to shadow before recalibrating a camera.');
        }
        const camera: EdgeCamera = {
          ...previous,
          calibrated: true,
          calibrationId: calibration.calibrationId,
          eyeCalibrated: Boolean(calibration.vertical),
          sightPolicy: calibration.sightPolicy ?? 'reachable',
          reprojectionErrorPixels,
          ...(previous.healthIssue === 'calibration_missing' ? {healthIssue: null} : {}),
          diagnostic: `Calibration confirmed (${reprojectionErrorPixels.toFixed(2)} px reprojection error)`,
        };
        this.#store.upsertCalibration(homeId, cameraId, calibration);
        this.#store.upsertCamera(camera);
        this.#advanceConfig(homeId);
        this.#event(homeId, 'camera_calibrated', {
          cameraId,
          eyeCalibrated: camera.eyeCalibrated,
          reprojectionErrorPixels,
        });
        record(camera);
        this.#latestSight.delete(homeId);
        return camera;
      });
    });
  }

  calibration(homeId: string, cameraId: string): CameraCalibration | undefined {
    const camera = this.#requiredCamera(homeId, cameraId);
    const fit = this.#store.calibration(homeId, cameraId);
    return currentCalibration(camera, fit) ? fit : undefined;
  }

  async removeCamera(
    homeId: string,
    cameraId: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<{readonly removed: true}> {
    return await this.#store.runCommand(idempotencyKey, homeId,
      ['camera.remove', expectedRevision, cameraId], async (record) => this.#store.transaction(() => {
      this.#expectRevision(homeId, expectedRevision);
      const previous = this.#requiredCamera(homeId, cameraId);
      if (this.#requiredHome(homeId).lifecycle === 'active') {
        throw new Error('Switch the property to shadow before removing a camera.');
      }
      this.#store.removeCamera(homeId, cameraId);
      this.#latestSight.delete(homeId);
      this.#cancelFallbacks(homeId, cameraId);
      this.#cameraFrames.delete(previous.secretRef);
      this.#advanceConfig(homeId);
      const result = {removed: true as const};
      this.#event(homeId, 'camera_removed', {cameraId});
      record(result);
      return result;
    }));
  }

  async setCameraCloudFallback(
    homeId: string,
    cameraId: string,
    allowed: boolean,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<EdgeCamera> {
    return await this.#store.runCommand(idempotencyKey, homeId,
      ['camera.cloud_inference', expectedRevision, cameraId, allowed], async (record) => this.#store.transaction(() => {
      this.#expectRevision(homeId, expectedRevision);
      const previous = this.#requiredCamera(homeId, cameraId);
      const camera: EdgeCamera = {
        ...previous,
        cloudFallbackAllowed: allowed,
        consentRevision: (previous.consentRevision ?? 0) + 1,
        cloudFallbackActive: false,
        observedAt: Date.now(),
      };
      this.#store.upsertCamera(camera);
      this.#advanceConfig(homeId);
      this.#event(homeId, 'camera_cloud_inference_consent', {
        cameraId,
        allowed,
      });
      if (previous.cloudFallbackActive) this.#event(homeId, 'camera_state', cameraTelemetry(camera));
      record(camera);
      this.#cancelFallbacks(homeId, cameraId);
      return camera;
    }));
  }

  async lightCandidates(): Promise<readonly HaLightState[]> {
    if (!this.#homeAssistant) {
      throw new Error('Home Assistant is not configured on this edge.');
    }
    return await this.#homeAssistant.lightCandidates();
  }

  async addLights(
    homeId: string,
    inputs: readonly AddLightInput[],
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<readonly EdgeLight[]> {
    return await this.#store.runCommand(idempotencyKey, homeId,
      ['light.add', expectedRevision, inputs], async (record) => {
      this.#expectRevision(homeId, expectedRevision);
      if (!this.#homeAssistant) {
        throw new Error('Home Assistant is not configured on this edge.');
      }
      if (inputs.length === 0) throw new Error('Select at least one Home Assistant light.');
      const candidates = new Map(
        (await this.#homeAssistant.lightCandidates()).map((state) => [state.entityId, state]),
      );
      this.#expectRevision(homeId, expectedRevision);
      const existing = this.#store.lights(homeId);
      const existingEntities = new Set(existing.map((light) => light.entityId));
      const existingIds = new Set(existing.map((light) => light.id));
      const added: EdgeLight[] = [];
      for (const input of inputs) {
        if (existingEntities.has(input.entityId)) {
          throw new Error(`Light ${input.entityId} is already managed by this home.`);
        }
        const state = candidates.get(input.entityId);
        if (!state) throw new Error(`Home Assistant light ${input.entityId} is unavailable.`);
        const lightId = input.lightId ?? randomUUID();
        if (existingIds.has(lightId)) throw new Error(`Light ID ${lightId} is already in use.`);
        const light: EdgeLight = {
          homeId,
          id: lightId,
          name: input.name ?? state.name,
          entityId: input.entityId,
          zoneIds: [],
          outside: false,
          allowInferredOccupancy: false,
          managed: false,
          desiredOn: state.reportedState === 'on',
          reportedState: state.reportedState,
          overrideMode: 'auto',
          connected: state.connected,
          lastReason: 'initialized_from_home_assistant',
          observedAt: state.observedAt,
        };
        added.push(light);
        existingEntities.add(input.entityId);
        existingIds.add(light.id);
      }
      this.#store.transaction(() => {
        for (const light of added) this.#store.upsertLight(light);
        this.#advanceConfig(homeId);
        this.#event(homeId, 'lights_added', added);
        record(added);
      });
      return added;
    });
  }

  async updateLight(
    homeId: string,
    lightId: string,
    update: LightUpdate,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<EdgeLight> {
    const result = await this.#store.runCommand<EdgeLight>(idempotencyKey, homeId,
      ['light.update', expectedRevision, lightId, update], async (record) => this.#store.transaction(() => {
      this.#expectRevision(homeId, expectedRevision);
      const previous = this.#requiredLight(homeId, lightId);
      if (
        update.allowInferredOccupancy === true &&
        update.outside !== true &&
        !previous.outside
      ) {
        throw new Error('Inferred outdoor occupancy can only be enabled for an outside light.');
      }
      const light: EdgeLight = {
        ...previous,
        ...(update.zoneIds ? {zoneIds: [...new Set(update.zoneIds)].sort()} : {}),
        ...(update.outside !== undefined ? {outside: update.outside} : {}),
        ...(update.allowInferredOccupancy !== undefined
          ? {allowInferredOccupancy: update.allowInferredOccupancy}
          : {}),
        ...(update.managed !== undefined ? {managed: update.managed} : {}),
        ...(update.wallSwitchReturn !== undefined ? {wallSwitchReturn: update.wallSwitchReturn} : {}),
      };
      if (update.wallSwitchReturn !== undefined && (!isAutoReturn(update.wallSwitchReturn) ||
          (update.wallSwitchReturn === 'when_empty' && (!light.managed || !light.zoneIds.length)))) {
        throw new Error('Invalid wall-switch setting for this light.');
      }
      if (update.zoneIds !== undefined || update.managed === true) {
        const blockers = this.#lightTopologyBlockers(light, lightTopology(this.#bindings.get(homeId)));
        if (blockers.length > 0) {
          throw new LightTopologyError(blockers);
        }
      }
      if (!light.outside && light.allowInferredOccupancy) {
        throw new Error('Outside inferred occupancy requires outside classification.');
      }
      if (previous.managed && !light.managed && this.#requiredHome(homeId).lifecycle === 'active') {
        throw new Error('Switch the property to shadow before unmanaging a fixture.');
      }
      this.#store.upsertLight(light);
      this.#advanceConfig(homeId);
      this.#event(homeId, 'light_configuration', light);
      record(light);
      return light;
    }));
    if (update.zoneIds || update.managed !== undefined) {
      const current = this.#store.light(homeId, lightId);
      if (current) this.#trackHold(current);
    }
    return result;
  }

  async setManualMode(
    homeId: string,
    lightId: string,
    mode: Exclude<LightOverrideMode, 'external_override'>,
    idempotencyKey: string,
    options?: ManualOptions,
  ): Promise<EdgeLight> {
    parseManualLightMode(mode);
    const request = ['light.mode', lightId, mode, ...(options ? [options] : [])];
    return await this.#store.runCommand<EdgeLight>(idempotencyKey, homeId, request, async record => {
      const until = options?.returnToAuto
        ? holdTiming(options.returnToAuto, Date.now()).overrideUntil : options?.overrideUntil;
      const light = this.#requiredLight(homeId, lightId);
      if (until === 'when_empty' && (!light.managed || !light.zoneIds.length)) {
        throw new Error('Assign and manage a fixture before using room occupancy.');
      }
      const expired = typeof until === 'number' && until <= Date.now();
      const replaces = options?.previousOverrideId !== undefined &&
        options.previousOverrideId === (light.overrideId ?? null);
      if ((expired && light.overrideId !== options?.overrideId && !replaces) ||
          (options?.previousOverrideId !== undefined && light.overrideMode !== 'auto' &&
            light.overrideId !== options.overrideId && !replaces)) {
        // Delayed commands cannot replace a newer local override.
        this.#event(homeId, 'light_runtime', light);
        return light;
      }
      return await this.#changeMode(light, mode, options?.overrideId, until, record);
    });
  }

  async resumeOverrides(homeId: string, reviewed: readonly (ReviewedOverride & {previousOverrideId?: string})[],
                        key: string, revision: number): Promise<void> {
    if (!reviewed.length || new Set(reviewed.map(item => item.id)).size !== reviewed.length) {
      throw new Error('Review each override once.');
    }
    await this.#store.runCommand(key, homeId, ['light.resume_all', revision, reviewed], async () => {
      this.#expectRevision(homeId, revision);
      const authority = this.authorityGeneration;
      for (const item of reviewed) {
        if (authority !== this.authorityGeneration || this.#stopped) throw new Error('Authority changed.');
        this.#expectRevision(homeId, revision);
        const light = this.#requiredLight(homeId, item.id);
        // Queued commands can outlive both a local switch change and an expiry.
        const matches = (light.overrideMode === item.mode && light.overrideId === item.overrideId) ||
          (item.previousOverrideId !== undefined && item.previousOverrideId === light.overrideId);
        if (!matches || this.#latestMode.has(JSON.stringify([homeId, item.id]))) {
          this.#event(homeId, 'light_runtime', light);
          continue;
        }
        await this.#changeMode(light, 'auto');
      }
      return {completed: true};
    });
  }

  async #changeMode(
    previous: EdgeLight,
    mode: Exclude<LightOverrideMode, 'external_override'>,
    overrideId?: string,
    until?: OverrideUntil,
    record?: (light: EdgeLight) => void,
  ): Promise<EdgeLight> {
    const {homeId, id: lightId} = previous;
    const core = this.#core;
    const authority = this.authorityGeneration;
    const nonce = Symbol();
    const slot = JSON.stringify([homeId, lightId]);
    this.#latestMode.set(slot, nonce);
    try {
      const expired = () => typeof until === 'number' && until <= Date.now();
      if (expired()) mode = 'auto';
      if (core && (previous.managed || !this.#bindings.has(homeId))) {
        const fixture = this.#authoredFixtureId(previous);
        await core.mode(fixture, mode);
        if (mode !== 'auto' && expired() && this.#latestMode.get(slot) === nonce &&
            this.#core === core && this.authorityGeneration === authority) {
          await core.mode(fixture, 'auto');
          mode = 'auto';
        }
      }
      const current = this.#requiredLight(homeId, lightId);
      if (this.#latestMode.get(slot) !== nonce) return current;
      if (authority !== this.authorityGeneration || this.#stopped ||
          current.entityId !== previous.entityId || this.#core !== core) {
        throw new Error('Light binding or authority changed during mode update.');
      }
      if (mode === 'auto' && (current.overrideId !== previous.overrideId ||
          current.overrideMode !== previous.overrideMode)) return current;
      const {overrideId: _priorId, overrideUntil: _priorUntil, ...fixture} = current;
      const light: EdgeLight = {
        ...fixture,
        ...(mode !== 'auto' && {overrideId: overrideId ?? randomUUID(),
          ...(until !== undefined && {overrideUntil: until})}),
        desiredOn: mode === 'auto' ? current.desiredOn : mode === 'forced_on',
        overrideMode: mode,
        lastReason: mode === 'auto' ? 'resume_auto' : 'manual_override',
      };
      this.#store.transaction(() => {
        this.#store.upsertLight(light);
        this.#event(homeId, 'light_runtime', light);
        record?.(light);
      });
      this.#latestMode.delete(slot);
      this.#trackHold(light);
      // Keep outstanding command attribution. Auto must wait for fresh demand.
      if (mode !== 'auto') await this.#sendDesiredIfActive(homeId, lightId);
      return light;
    } finally {
      if (this.#latestMode.get(slot) === nonce) this.#latestMode.delete(slot);
    }
  }

  #clearHolds(): void {
    for (const holds of this.#holds.values()) {
      for (const hold of holds.values()) clearTimeout(hold.timer);
    }
    this.#holds.clear();
  }

  #restoreHolds(homeId: string): void {
    for (const hold of this.#holds.get(homeId)?.values() ?? []) clearTimeout(hold.timer);
    this.#holds.delete(homeId);
    if (this.#stopped || this.authorityReleased) return;
    let topology: ReturnType<typeof lightTopology>;
    for (const light of this.#store.lights(homeId)) {
      if (light.overrideUntil === undefined) continue;
      if (light.overrideUntil === 'when_empty') topology ??= lightTopology(this.#bindings.get(homeId));
      this.#trackHold(light, topology);
    }
  }

  #trackHold(light: EdgeLight, topology?: ReturnType<typeof lightTopology>): void {
    const {homeId, id, overrideUntil} = light;
    const existing = this.#holds.get(homeId);
    clearTimeout(existing?.get(id)?.timer);
    if (existing?.delete(id) && !existing.size) this.#holds.delete(homeId);
    if (overrideUntil === undefined || light.overrideMode === 'auto' || this.#stopped || this.authorityReleased) return;
    let hold: Hold;
    if (overrideUntil === 'when_empty') {
      topology ??= lightTopology(this.#bindings.get(homeId));
      if (!topology || !light.managed || this.#lightTopologyBlockers(light, topology).length) return;
      const rooms = new Map<string, string>();
      for (const zone of light.zoneIds) {
        const section = topology.zones.get(zone)?.sectionId;
        if (!section) return;
        rooms.set(zone, section);
      }
      hold = {light, rooms};
    } else {
      hold = {light};
      this.#scheduleReturn(hold);
    }
    const holds = existing ?? new Map<string, Hold>();
    holds.set(id, hold);
    this.#holds.set(homeId, holds);
  }

  #scheduleReturn(hold: Hold, minimumDelay = 0): void {
    if (typeof hold.light.overrideUntil !== 'number') return;
    const delay = Math.min(2_147_483_647, Math.max(minimumDelay, hold.light.overrideUntil - Date.now()));
    hold.timer = setTimeout(() => this.#releaseHold(hold), delay);
    hold.timer.unref();
  }

  #releaseHold(hold: Hold): void {
    const {homeId, id, overrideUntil} = hold.light;
    const current = () => this.#holds.get(homeId)?.get(id) === hold;
    if (!current()) return;
    if (typeof overrideUntil === 'number' && overrideUntil > Date.now()) {
      this.#scheduleReturn(hold);
      return;
    }
    if (this.#latestMode.has(JSON.stringify([homeId, id]))) {
      this.#scheduleReturn(hold, 1_000);
      return;
    }
    const light = this.#store.light(homeId, id);
    if (!light || light.entityId !== hold.light.entityId || light.overrideMode !== hold.light.overrideMode ||
        light.overrideId !== hold.light.overrideId || light.overrideUntil !== overrideUntil) return;
    void this.#changeMode(light, 'auto').catch(() => {
      if (current()) this.#scheduleReturn(hold, 5_000);
      reportRuntimeFailure();
    });
  }

  #releaseEmptyRooms(homeId: string, occupancy: readonly EdgeOccupancy[], demands: readonly ZoneDemand[]): void {
    const holds = this.#holds.get(homeId);
    if (!holds || !occupancy.length || !demands.length) return;
    let emptySection: ((id: string) => boolean) | undefined;
    let inactiveZone: ((id: string) => boolean) | undefined;
    for (const hold of holds.values()) {
      if (!hold.rooms) continue;
      const single = holds.size === 1 && hold.rooms.size === 1;
      emptySection ??= matchingReadings(occupancy, section => section.sectionId,
        section => section.count === 0 && section.confidence === 'confirmed' &&
          !section.uncertainCount && !section.coverageUncertain, single);
      let empty = true;
      for (const [zoneId, sectionId] of hold.rooms) {
        if (!emptySection(sectionId)) {
          empty = false;
          break;
        }
        inactiveZone ??= matchingReadings(demands, zone => zone.zoneId,
          zone => !zone.active && (zone.transition === undefined || zone.transition === 'off'), single);
        if (!inactiveZone(zoneId)) {
          empty = false;
          break;
        }
      }
      if (empty) this.#releaseHold(hold);
    }
  }

  /** Native-frame entry point: commit state changes before physical dispatch. */
  applyCoreFrame(
    homeId: string,
    occupancy: readonly EdgeOccupancy[],
    demands: readonly ZoneDemand[],
    checkpoint: unknown,
    source: CoreFrameSource = 'fresh',
    session?: symbol,
  ): void {
    if (occupancy.some((section) => section.homeId !== homeId)) {
      throw new Error('Native occupancy frame contains another home.');
    }
    const freshEvidence = source === 'fresh';
    const awaiting = this.#awaitingDemand.has(homeId);
    const dispatch = freshEvidence || !awaiting;
    const prior = this.#idleCheckpoints.get(homeId);
    const last = this.#stableFrame;
    const authority = this.authorityGeneration;
    const sameContext = last && last.homeId === homeId && last.session === session &&
      last.authority === authority && last.source === source && last.awaiting === awaiting &&
      (!dispatch || last.heldOnly === this.#heldOnly.get(homeId));
    const sameSections = sameContext && occupancy.length === last.occupancy?.length &&
      last.occupancy.every((section, i) => sameOccupancy(section, occupancy[i]));
    const sameZones = sameContext && demands.length === last.demands.length &&
      last.demands.every((demand, i) => sameDemand(demand, demands[i]));
    const capturedAtMs = source === 'reconcile' ? undefined : emptyCheckpointTime(checkpoint);
    // With no tokens the native restore loop has no timestamps to rebase.
    // Require a completely unchanged store before skipping the write lock.
    if (sameSections && sameZones && prior && capturedAtMs !== undefined &&
        capturedAtMs >= prior.lastFrameMs && this.#store.frameUnchanged(last.version)) {
      prior.lastFrameMs = capturedAtMs;
      this.#updateSight(homeId, prior.home.worldRevision, demands);
      if (freshEvidence && this.#holds.size) this.#releaseEmptyRooms(homeId, occupancy, demands);
      return;
    }
    // Only a successful commit can establish either form of reuse.
    if (prior) this.#idleCheckpoints.delete(homeId);
    this.#stableFrame = undefined;
    const {updated, idle, stable, worldRevision} = this.#store.transaction(() => {
      const {worldRevision} = this.#requiredHome(homeId);
      const before = this.#store.frameVersion();
      const sameVersion = last && before && last.version.external === before.external &&
        last.version.demandWrites === before.demandWrites;
      const reuseOccupancy = sameSections && sameVersion && last.version.writes === before.writes;
      const stageOccupancy = !reuseOccupancy && occupancy.length > 0;
      if (stageOccupancy) {
        const previous = this.#store.occupancyBySection(homeId, occupancy.map((section) => section.sectionId));
        for (const section of occupancy) {
          this.#stageOccupancy(section, previous.get(section.sectionId));
          previous.set(section.sectionId, section);
        }
      }
      // A new evidence time writes occupancy and its event, but a trigger
      // might also have changed a zone or fixture during those writes.
      const reuseDemand = sameZones && sameVersion &&
        (!stageOccupancy || this.#store.frameVersion()?.demandWrites === before.demandWrites);
      const updated = reuseDemand ? {lights: [], heldOnly: last.heldOnly}
        : this.#stageZoneDemand(homeId, demands, freshEvidence);
      let idle: IdleCheckpoint | undefined;
      if (capturedAtMs === undefined) {
        this.#store.saveCoreCheckpoint(homeId, checkpoint);
      } else {
        // Staging publishes an event for each occupancy, zone or light change.
        // Recheck the durable row in case a writer replaced it.
        const home = this.#requiredHome(homeId);
        if (before && source === 'missing' && prior?.source === source &&
            prior.authority === authority && prior.session === session &&
            prior.home.eventSequence === home.eventSequence && prior.home.lifecycle === home.lifecycle &&
            prior.home.worldRevision === home.worldRevision && prior.home.configRevision === home.configRevision &&
            capturedAtMs >= prior.lastFrameMs && (!dispatch || !updated.lights.length) &&
            this.#store.matchesCoreCheckpoint(homeId, prior.body, prior.savedAtUnixMs)) {
          idle = prior;
        } else {
          const savedAtUnixMs = Date.now();
          const body = this.#store.saveCoreCheckpoint(homeId, checkpoint, savedAtUnixMs);
          idle = {home, source, authority, session, lastFrameMs: capturedAtMs, savedAtUnixMs, body};
        }
      }
      // Remember only stages with no changes of their own. Repeated IDs can
      // transition twice in one batch even when the final values agree.
      const version = this.#store.frameVersion();
      const writes = idle && idle === prior ? 0 : 1;
      let stable: StableFrame | undefined;
      if (before && version && version.demandWrites === before.demandWrites + writes &&
          (!dispatch || !updated.lights.length) && !this.#stopped) {
        stable = {
          homeId, source, session, authority, awaiting, version, heldOnly: updated.heldOnly,
          occupancy: version.writes !== before.writes + writes ? undefined :
            reuseOccupancy ? last.occupancy : occupancy.map(section => ({...section})),
          demands: reuseDemand ? last.demands : demands.map(({sight: _sight, ...demand}) => demand),
        };
      }
      return {updated, idle: before ? idle : undefined, stable, worldRevision};
    });
    this.#stableFrame = stable;
    if (idle && capturedAtMs !== undefined) {
      idle.lastFrameMs = capturedAtMs;
      this.#idleCheckpoints.set(homeId, idle);
    }
    this.#updateSight(homeId, worldRevision, demands);
    if (dispatch) this.#dispatchZoneDemand(homeId, updated, freshEvidence);
    if (freshEvidence && this.#holds.size) this.#releaseEmptyRooms(homeId, occupancy, demands);
  }

  #updateSight(homeId: string, worldRevision: number, demands: readonly ZoneDemand[]): void {
    const sights = demands.flatMap(demand => demand.sight ? [demand.sight] : []);
    if (!this.#stopped && sights.length > 0) {
      this.#latestSight.set(homeId, {worldRevision, at: monotonicMs(), zones: sights});
    } else {
      this.#latestSight.delete(homeId);
    }
  }

  async applyZoneDemand(
    homeId: string,
    demands: readonly ZoneDemand[],
  ): Promise<readonly EdgeLight[]> {
    this.#requiredHome(homeId);
    const frame = this.#store.transaction(() => this.#stageZoneDemand(homeId, demands, true));
    this.#dispatchZoneDemand(homeId, frame, true);
    return frame.lights;
  }

  #dispatchZoneDemand(homeId: string, {lights, heldOnly}: {
    lights: readonly EdgeLight[]; heldOnly: ReadonlySet<string>;
  }, freshEvidence: boolean): void {
    // Install the physical gate only after the entire SQLite frame committed.
    if (freshEvidence) this.#recoveringAuto.delete(homeId);
    this.#heldOnly.set(homeId, heldOnly);
    if (this.#stopped || !this.#activeLease || (!lights.length && !this.#awaitingDemand.has(homeId))) return;
    if (this.#requiredHome(homeId).lifecycle !== 'active') return;
    this.#awaitingDemand.delete(homeId);
    for (const light of lights) {
      // Device acknowledgements must not hold up camera fusion or occupancy time.
      void this.#sendDesiredIfActive(homeId, light.id).catch(reportRuntimeFailure);
    }
  }

  #stageZoneDemand(homeId: string, demands: readonly ZoneDemand[], freshEvidence: boolean) {
    const byZone = new Map(demands.map((demand) => [demand.zoneId, demand]));
    const previousZones = new Map(this.#store.zones(homeId).map((zone) => [zone.id, zone]));
    for (const demand of demands) {
      const reasons: EdgeZone['reasons'] =
        demand.reason === 'none' ? [] : [demand.reason];
      const zone: EdgeZone = {
        homeId,
        id: demand.zoneId,
        transition:
          demand.transition ?? (demand.active ? 'on' : 'off'),
        active: demand.active,
        reasons,
      };
      const previous = previousZones.get(zone.id);
      if (
        !previous ||
        previous.transition !== zone.transition ||
        previous.active !== zone.active ||
        previous.reasons.join('\0') !== zone.reasons.join('\0')
      ) {
        this.#store.upsertZone(zone);
        previousZones.set(zone.id, zone);
        this.#event(homeId, 'zone_runtime', zone);
      }
    }
    const updated: EdgeLight[] = [];
    const heldOnly = new Set<string>();
    const priorHolds = this.#heldOnly.get(homeId);
    const recovering = this.#recoveringAuto.get(homeId);
    const reconcile = this.#awaitingDemand.has(homeId) && this.#activeLease &&
      !this.#stopped && this.#requiredHome(homeId).lifecycle === 'active';
    for (const previous of this.#store.lights(homeId)) {
      if (!previous.managed || previous.overrideMode === 'external_override') continue;
      if (previous.overrideMode !== 'auto') {
        if (reconcile) updated.push(previous);
        continue;
      }
      if (!freshEvidence && (previous.lastReason === 'resume_auto' || recovering?.has(previous.id))) continue;
      let desiredOn = false;
      let live = false;
      let reason = 'no_active_zone';
      for (const zoneId of previous.zoneIds) {
        const demand = byZone.get(zoneId);
        if (!demand?.active) continue;
        if (demand.reason === 'blind_occupancy') {
          if ((demand.outdoorOccupancy && !previous.outside) ||
              (previous.outside && !previous.allowInferredOccupancy)) continue;
          if (reason !== 'direct_visibility') reason = 'blind_occupancy';
        }
        desiredOn = true;
        if (demand.transition !== 'pending_off') live = true;
        if (demand.reason === 'direct_visibility') reason = 'direct_visibility';
        if (live && reason === 'direct_visibility') break;
      }
      if (desiredOn && !live) heldOnly.add(previous.id);
      if (desiredOn === previous.desiredOn && reason === previous.lastReason) {
        if (reconcile || recovering?.has(previous.id) || (live && priorHolds?.has(previous.id))) updated.push(previous);
        continue;
      }
      const light: EdgeLight = {
        ...previous,
        desiredOn,
        lastReason: reason,
      };
      this.#store.upsertLight(light);
      this.#event(homeId, 'light_runtime', light);
      updated.push(light);
    }
    return {lights: updated, heldOnly};
  }

  checkpointOccupancy(value: EdgeOccupancy): EdgeOccupancy {
    this.#requiredHome(value.homeId);
    return this.#store.transaction(() =>
      this.#stageOccupancy(value, this.#store.sectionOccupancy(value.homeId, value.sectionId)));
  }

  #stageOccupancy(value: EdgeOccupancy, previous: EdgeOccupancy | undefined): EdgeOccupancy {
    if (value.count < 0 || !Number.isInteger(value.count)) {
      throw new Error('Occupancy count must be a non-negative integer.');
    }
    if ((value.uncertainCount !== undefined && (!Number.isSafeInteger(value.uncertainCount) ||
        value.uncertainCount < 0 || value.uncertainCount > value.count)) ||
        (value.coverageUncertain !== undefined && typeof value.coverageUncertain !== 'boolean') ||
        (value.inferredOccupancyEnabled !== undefined && typeof value.inferredOccupancyEnabled !== 'boolean') ||
        (value.coverage !== undefined && !['covered', 'partial', 'blind'].includes(value.coverage)) ||
        (value.confidence === 'confirmed' && (value.uncertainCount || value.coverageUncertain))) {
      throw new Error('Inconsistent section coverage or uncertainty.');
    }
    if (previous && sameOccupancy(value, previous)) return previous;
    this.#store.upsertOccupancy(value);
    this.#event(value.homeId, 'section_occupancy', value);
    return value;
  }

  async clearOccupancy(homeId: string, sectionId?: string): Promise<void> {
    this.#requiredHome(homeId);
    const reconciledSections = sectionId
      ? [sectionId]
      : this.#store.occupancy(homeId).map((value) => value.sectionId);
    const core = this.#core;
    if (core) await Promise.all(reconciledSections.map((id) => core.clear(id)));
    this.#store.clearOccupancy(homeId, sectionId);
    this.#event(homeId, 'occupancy_reconciled', {sectionId: sectionId ?? null});
  }

  async reconcileOccupancy(
    homeId: string,
    sectionId: string,
    count: number,
  ): Promise<void> {
    this.#requiredHome(homeId);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error('Occupancy count must be a non-negative integer.');
    }
    if (!this.#core) {
      throw new Error('The deterministic property runtime is not available.');
    }
    const observedAtMs = Number(process.hrtime.bigint() / 1_000_000n);
    await this.#core.reconcile(sectionId, count, observedAtMs);
    this.#event(homeId, 'occupancy_reconciled', {sectionId, count});
  }

  async observeLightState(state: HaLightState): Promise<void> {
    if (this.#stopped) return;
    if (this.#haBatch && this.listHomes().some(home =>
      this.#store.lightByEntity(home.id, state.entityId) !== undefined)) {
      this.#haBatch.touched.add(state.entityId);
    }
    if (this.#retryTimers.has(state.entityId)) this.#confirmation?.touched.add(state.entityId);
    const observation = Symbol();
    const generation = this.#haGeneration;
    this.#liveObservations.set(state.entityId, observation);
    try {
      await this.#applyLightState(state, () => generation === this.#haGeneration &&
        this.#liveObservations.get(state.entityId) === observation, 'live');
    } finally {
      if (this.#liveObservations.get(state.entityId) === observation) {
        this.#liveObservations.delete(state.entityId);
      }
    }
  }

  async #applyLightState(
    state: HaLightState, current: () => boolean, source: 'catalog' | 'live' | 'readback' = 'catalog',
  ): Promise<void> {
    for (const home of this.listHomes()) {
      if (this.#stopped || !current()) return;
      const light = this.#store.lightByEntity(home.id, state.entityId);
      if (!light) continue;
      const pending = this.#pendingCommands.get(state.entityId);
      const actualOn = state.reportedState === 'on';
      const known = state.connected && (state.reportedState === 'on' || state.reportedState === 'off');
      const atTarget = actualOn === pending?.desiredOn;
      // A refused reversal leaves only older requests. The most recent one
      // is for the opposite state, so a stale target value proves nothing.
      const commanded = pending !== undefined && known && (atTarget
        ? pending.awaitingReport || pending.superseded >= 2
        : pending.superseded > 0);
      const external =
        light.managed &&
        known &&
        ((light.overrideMode === 'auto' && light.lastReason !== 'resume_auto' && actualOn !== light.desiredOn) ||
          light.overrideMode === 'external_override') &&
        !commanded &&
        (light.reportedState === 'on' || light.reportedState === 'off') &&
        light.reportedState !== state.reportedState;
      const {overrideUntil: _priorUntil, ...prior} = light;
      const updated: EdgeLight = {
        ...(external ? prior : light),
        reportedState: state.reportedState,
        connected: state.connected,
        ...(external
          ? {
              overrideMode: 'external_override' as const,
              overrideId: randomUUID(),
              ...holdTiming(light.wallSwitchReturn ?? 'manual', Date.now()),
              desiredOn: actualOn,
              lastReason: 'external_override',
            }
          : {}),
        observedAt: state.observedAt,
      };
      // Reconnect reads repeat the last observation for most lamps. The same
      // report at the same time changes no stored state and needs no event.
      if (external || light.reportedState !== updated.reportedState ||
          light.connected !== updated.connected || light.observedAt !== updated.observedAt) {
        this.#persistLightReport(updated);
      }
      if (commanded) {
        // ON/OFF/ON can all precede the first ON event. Count superseded
        // transitions without queuing reports. An authoritative readback can
        // settle the target even when HA coalesced the intervening events.
        if (atTarget && pending.awaitingReport && (source === 'readback' || pending.superseded < 2)) {
          this.#clearRetry(state.entityId);
        } else {
          pending.superseded -= 1;
          // The refused target still needs its retry, but owns no report.
          if (!pending.awaitingReport && !pending.superseded) this.#pendingCommands.delete(state.entityId);
        }
      } else if (external) {
        this.#clearRetry(state.entityId);
        this.#trackHold(updated);
      }
      if (!known) this.#recoveringAuto.get(home.id)?.delete(updated.id);
      if (source === 'live' && updated.managed && known && actualOn !== updated.desiredOn &&
          (light.reportedState === 'unavailable' || light.reportedState === 'unknown') &&
          !pending && !this.#retryTimers.has(state.entityId)) {
        // A single lamp can rejoin while HA stays online. Wait for new Auto
        // evidence, but a current explicit hold needs no camera observations.
        if (updated.overrideMode === 'auto') {
          const recovering = this.#recoveringAuto.get(home.id) ?? new Set<string>();
          recovering.add(updated.id);
          this.#recoveringAuto.set(home.id, recovering);
        } else if (updated.overrideMode === 'forced_on' || updated.overrideMode === 'forced_off') {
          void this.#sendDesiredIfActive(home.id, updated.id).catch(reportRuntimeFailure);
        }
      }
      if (updated.managed) {
        await this.#core?.reported(
          this.#authoredFixtureId(updated),
          updated.reportedState,
          updated.observedAt,
          commanded,
        );
      }
    }
  }

  #persistLightReport(light: EdgeLight): void {
    // Settle pending commands only after both the observation and its event commit.
    this.#store.transaction(() => {
      this.#store.upsertLight(light);
      this.#event(light.homeId, 'light_runtime', light);
    });
  }

  async reconcileLights(): Promise<void> {
    if (!this.#homeAssistant || this.#stopped) return;
    this.#haGeneration += 1;
    const batch = {touched: new Set<string>()};
    this.#haBatch = batch;
    const current = () => !this.#stopped && this.#haBatch === batch;
    try {
      const states = await this.#homeAssistant.lightCandidates();
      for (const state of states) {
        if (!current()) return;
        await this.#applyLightState(state, () => current() && !batch.touched.has(state.entityId));
      }
      await this.#markMissingLights(new Set(states.map(state => state.entityId)), batch);
      // Initial pairing may grant authority during the read. Bind the
      // command batch to the lease in force when dispatch actually starts.
      const authority = this.authorityGeneration;
      for (const home of this.listHomes()) {
        if (!current() || authority !== this.authorityGeneration) return;
        if (home.lifecycle !== 'active' || !this.#activeLease) continue;
        // Apply catalog observations in order above. Independent receipts may
        // overlap, but every claim must still belong to this connection.
        const lights = this.#store.lights(home.id);
        let next = 0;
        const send = async () => {
          while (current() && this.#activeLease && authority === this.authorityGeneration) {
            const light = lights[next++];
            if (!light) return;
            if (light.managed && light.overrideMode !== 'external_override') {
              await this.#sendDesiredIfActive(home.id, light.id);
            }
          }
        };
        await Promise.all(Array.from({length: Math.min(lights.length, MAX_RECONNECT_COMMANDS)}, send));
      }
    } finally {
      if (this.#haBatch === batch) this.#haBatch = undefined;
    }
  }

  #requiredHome(homeId: string): EdgeHome {
    if (!this.acceptsHome(homeId)) throw new Error('The property is not paired with this edge.');
    const home = this.#store.home(homeId);
    if (!home) throw new Error(`Unknown home: ${homeId}`);
    return home;
  }

  async #markMissingLights(
    present: ReadonlySet<string>,
    batch: {readonly touched: Set<string>},
  ): Promise<void> {
    for (const home of this.listHomes()) {
      for (const light of this.#store.lights(home.id)) {
        if (this.#stopped || this.#haBatch !== batch) return;
        if (present.has(light.entityId) || batch.touched.has(light.entityId) ||
            (!light.connected && light.reportedState === 'unavailable')) continue;
        await this.#applyLightState({entityId: light.entityId, name: light.name,
          reportedState: 'unavailable', connected: false, observedAt: Date.now()},
        () => this.#haBatch === batch && !batch.touched.has(light.entityId));
      }
    }
  }

  #requiredCamera(homeId: string, cameraId: string): EdgeCamera {
    if (!this.acceptsHome(homeId)) throw new Error('The property is not paired with this edge.');
    const camera = this.#store.camera(homeId, cameraId);
    if (!camera) throw new Error(`Unknown camera: ${cameraId}`);
    return camera;
  }

  #requiredLight(homeId: string, lightId: string): EdgeLight {
    if (!this.acceptsHome(homeId)) throw new Error('The property is not paired with this edge.');
    const light = this.#store.light(homeId, lightId);
    if (!light) throw new Error(`Unknown light: ${lightId}`);
    return light;
  }

  #authoredFixtureId(light: EdgeLight): string {
    const bindings = this.#bindings.get(light.homeId);
    if (!bindings) return light.id;
    const fixture = bindings.fixture(light);
    if (!fixture || fixture.entityBindingId !== light.entityId) {
      throw new Error('Light does not identify a unique authored fixture.');
    }
    return fixture.id;
  }

  #lightTopologyBlockers(light: EdgeLight, topology: ReturnType<typeof lightTopology>): string[] {
    const blockers = new Set<string>();
    if (light.managed && light.zoneIds.length === 0) blockers.add('managed_light_unassigned');
    if (light.zoneIds.length === 0 && !light.managed) return [...blockers];
    if (!topology) return [...blockers, 'schema_v3_world_required'];
    const fixture = topology.bindings.fixture(light);
    if (fixture === null) return [...blockers, 'fixture_binding_ambiguous'];
    if (!fixture) return [...blockers, 'authored_fixture_missing'];
    if (fixture.entityBindingId !== light.entityId) blockers.add('fixture_binding_mismatch');
    const assigned = new Set(light.zoneIds);
    const authored = new Set(fixture.zoneIds);
    if (light.managed && fixture.zoneIds.some(zoneId => !assigned.has(zoneId))) {
      blockers.add('fixture_zone_mapping_mismatch');
    }
    if (light.managed && !fixture.managed) blockers.add('authored_fixture_unmanaged');
    for (const zoneId of assigned) {
      const zone = topology.zones.get(zoneId);
      if (!zone) {
        blockers.add('authored_zone_missing');
        continue;
      }
      if (!zone.confirmed) blockers.add('authored_zone_unconfirmed');
      if (!authored.has(zoneId) || !zone.fixtureIds.has(fixture.id)) {
        blockers.add('fixture_zone_mapping_mismatch');
      }
      if (!zone.sectionConfirmed) blockers.add('zone_section_unconfirmed');
    }
    return [...blockers];
  }

  activationBlockers(homeId: string): readonly string[] {
    return this.activationReadiness(homeId).blockers;
  }

  activationReadiness(homeId: string) {
    return this.#activationReadiness(homeId);
  }

  /** Replacing an active world requires the same evidence and topology as promotion. */
  assertWorldPublication(homeId: string, candidate?: ActiveWorldConfiguration): void {
    const home = this.#requiredHome(homeId);
    if (home.lifecycle !== 'active') return;
    const blockers = candidate
      ? this.#activationReadiness(homeId, candidate, false).blockers
      : ['schema_v3_world_required'];
    if (blockers.length) throw new ActivationReadinessError(blockers);
  }

  #activationReadiness(
    homeId: string,
    configuration = this.#bindings.get(homeId)?.configuration,
    requireReview = true,
  ) {
    const blockers = new ActivationIssues();
    const home = this.#requiredHome(homeId);
    if (!this.#activeLease || this.#stopped) blockers.add('edge_lease_inactive');
    if (requireReview && home.lifecycle !== 'shadow') blockers.add('shadow_review_required');
    if (!configuration) {
      blockers.add('schema_v3_world_required');
      return blockers.report();
    }
    const cameras = this.#store.cameras(homeId);
    const lights = this.#store.lights(homeId);
    const bindings = new WorldBindings(configuration);
    const operational = new Map<string, string>();
    let hasEyeCalibration = false;
    for (const camera of cameras) {
      const authored = bindings.camera(camera.id);
      const fit = this.calibration(homeId, camera.id);
      if (!fit || authored?.calibration !== 'calibrated') {
        blockers.add('camera_calibration_incomplete', 'camera', camera.id);
        continue;
      }
      if (!cameraCredentialsAvailable(camera, this.#secrets)) {
        blockers.add('camera_credentials_unavailable', 'camera', camera.id);
      }
      operational.set(authored.id, camera.id);
      if (fit.vertical) hasEyeCalibration = true;
    }
    bindings.checkCatalog(cameras, lights, blockers);
    blockers.checkWorld(configuration, operational, hasEyeCalibration);
    const selected = new Set<string>();
    const topology = lightTopology(bindings);
    for (const light of lights) {
      if (!light.managed) continue;
      if (!light.connected || (light.reportedState !== 'on' && light.reportedState !== 'off') ||
          !this.#homeAssistant?.connected) {
        blockers.add('managed_fixture_unavailable', 'light', light.id);
      }
      for (const blocker of this.#lightTopologyBlockers(light, topology)) blockers.add(blocker, 'light', light.id);
      const fixture = bindings.fixture(light);
      if (fixture?.entityBindingId === light.entityId) selected.add(fixture.id);
    }
    for (const fixture of configuration.fixtures) {
      if (fixture.managed && !selected.has(fixture.id)) {
        blockers.add('managed_fixture_not_selected', 'model_fixture', fixture.id);
      }
    }
    return blockers.report();
  }

  #expectRevision(homeId: string, expectedRevision: number): void {
    const current = this.#requiredHome(homeId).configRevision;
    if (current !== expectedRevision) {
      throw new RevisionConflictError(expectedRevision, current);
    }
  }

  #advanceConfig(homeId: string): void {
    const home = this.#requiredHome(homeId);
    this.#store.upsertHome({...home, configRevision: home.configRevision + 1});
  }

  #event(homeId: string, kind: string, value: unknown): void {
    this.#store.appendEvent(homeId, kind, value);
    // One wake reads the committed window for the entire synchronous burst.
    if (!this.#cloud || this.#outboxWakePending) return;
    this.#outboxWakePending = true;
    queueMicrotask(() => {
      this.#outboxWakePending = false;
      this.#cloud?.notifyOutbox();
    });
  }

  async #sendDesiredIfActive(homeId: string, lightId: string): Promise<void> {
    if (this.#stopped) return;
    const home = this.#store.home(homeId);
    const light = this.#store.light(homeId, lightId);
    if (!home || !light || !this.acceptsHome(homeId) || this.authorityReleased) return;
    if (
      home.lifecycle !== 'active' ||
      !this.#activeLease ||
      !light.managed ||
      light.overrideMode === 'external_override' ||
      (typeof light.overrideUntil === 'number' && light.overrideUntil <= Date.now()) ||
      (light.overrideMode === 'auto' &&
        (this.#awaitingDemand.has(homeId) || this.#recoveringAuto.get(homeId)?.has(lightId) ||
          light.lastReason === 'resume_auto' ||
          (light.desiredOn && this.#heldOnly.get(homeId)?.has(lightId))))
    ) {
      return;
    }
    const pending = this.#pendingCommands.get(light.entityId);
    const reversed = pending !== undefined && pending.desiredOn !== light.desiredOn;
    if (!pending && (
      (light.reportedState === 'on' && light.desiredOn) ||
      (light.reportedState === 'off' && !light.desiredOn)
    )) {
      if (this.#commandAttempts.has(light.entityId)) this.#clearRetry(light.entityId);
      return;
    }
    if (!this.#homeAssistant?.connected) return;
    if (pending && !reversed && !pending.retryDue) return;
    let superseded = pending?.superseded ?? 0;
    let earlierRequest = pending?.awaitingReport ?? false;
    if (reversed) {
      this.#clearRetry(light.entityId);
      // Returning after a refused reversal restores the previous request.
      // A failed resend must not erase its outstanding physical report.
      earlierRequest = !pending.awaitingReport && superseded > 0;
      superseded = pending.awaitingReport ? superseded + 1 : Math.max(0, superseded - 1);
    } else if (this.#retryTimers.has(light.entityId)) {
      // A reconnect can resend before the old backoff expires. Retire its
      // deadline before awaiting HA so it cannot start another send.
      clearTimeout(this.#retryTimers.get(light.entityId));
      this.#retryTimers.delete(light.entityId);
    }
    const command: PendingLightCommand = {
      desiredOn: light.desiredOn,
      superseded,
      retryDue: false,
      awaitingReport: true,
    };
    this.#pendingCommands.set(light.entityId, command);
    try {
      await this.#homeAssistant.setLight(light.entityId, light.desiredOn);
      if (this.#pendingCommands.get(light.entityId) !== command) return;
      // A service receipt acknowledges transport, not the physical lamp. Keep one
      // deadline per outstanding request until a matching observation arrives.
      this.#retryLight(light, true);
    } catch (error) {
      if (this.#pendingCommands.get(light.entityId) !== command) return;
      const current = this.#store.light(homeId, lightId);
      if (!current || current.entityId !== light.entityId ||
          current.desiredOn !== light.desiredOn || current.overrideMode === 'external_override') {
        this.#clearRetry(light.entityId);
        return;
      }
      // An earlier command may still take effect. Its pre-reversal report
      // cannot confirm this target, even if the unavailable write rolls back.
      command.awaitingReport = earlierRequest;
      if (!earlierRequest && !command.superseded) this.#pendingCommands.delete(light.entityId);
      const unavailable: EdgeLight = {
        ...current,
        connected: false,
        reportedState: 'unavailable',
      };
      // Schedule the retry before the fallible status transaction.
      this.#retryLight(light, false);
      this.#persistLightReport(unavailable);
    }
  }

  #clearRetry(entityId: string): void {
    this.#pendingCommands.delete(entityId);
    this.#commandAttempts.delete(entityId);
    clearTimeout(this.#retryTimers.get(entityId));
    this.#retryTimers.delete(entityId);
  }

  async #confirmOrRetry(light: EdgeLight, delivered: boolean, timer: NodeJS.Timeout): Promise<void> {
    const ownsDeadline = () => this.#retryTimers.get(light.entityId) === timer;
    if (!ownsDeadline()) return;
    if (delivered && this.#homeAssistant?.connected) {
      // A lost state_changed notification is common across HA reconnects. Share
      // one bounded read across lamps whose confirmation deadlines overlap.
      const generation = this.#haGeneration;
      if (this.#confirmation?.generation !== generation) {
        const read = this.#homeAssistant.lightCandidates()
          .then(states => new Map(states.map(state => [state.entityId, state])))
          .catch(() => undefined);
        this.#confirmation = {generation, read, touched: new Set()};
      }
      const batch = this.#confirmation;
      const state = (await batch.read)?.get(light.entityId);
      if (this.#confirmation === batch) this.#confirmation = undefined;
      if (!ownsDeadline()) return;
      if (generation === this.#haGeneration && !batch.touched.has(light.entityId) &&
          state?.connected && (state.reportedState === (light.desiredOn ? 'on' : 'off') ||
            this.#pendingCommands.get(light.entityId)?.superseded)) {
        await this.#applyLightState(state, ownsDeadline, 'readback').catch(reportRuntimeFailure);
        if (!ownsDeadline()) return;
      }
    }
    this.#retryTimers.delete(light.entityId);
    const current = this.#store.light(light.homeId, light.id);
    if (!current || current.entityId !== light.entityId || current.desiredOn !== light.desiredOn ||
        current.overrideMode === 'external_override' || !current.managed) {
      this.#clearRetry(light.entityId);
      return;
    }
    // Preserve attribution while disconnected or waiting for fresh demand.
    // A cached pre-command value cannot confirm a delivered reversal.
    const pending = this.#pendingCommands.get(light.entityId);
    if (pending) pending.retryDue = true;
    await this.#sendDesiredIfActive(light.homeId, light.id);
  }

  #retryLight(light: EdgeLight, delivered: boolean): void {
    const attempt = (this.#commandAttempts.get(light.entityId) ?? 0) + 1;
    this.#commandAttempts.set(light.entityId, attempt);
    const delay = Math.min(30_000, (delivered ? 5_000 : 1_000) * 2 ** Math.min(attempt - 1, 5));
    clearTimeout(this.#retryTimers.get(light.entityId));
    const timer = setTimeout(() => {
      void this.#confirmOrRetry(light, delivered, timer).catch(reportRuntimeFailure);
    }, delay);
    timer.unref();
    this.#retryTimers.set(light.entityId, timer);
  }

}

function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function reportRuntimeFailure(): void {
  process.stderr.write('[edge-runtime] Background device update failed.\n');
}

export class RevisionConflictError extends Error {
  readonly expected: number;
  readonly actual: number;

  constructor(expected: number, actual: number) {
    super(`Configuration revision conflict: expected ${expected}, current ${actual}.`);
    this.name = 'RevisionConflictError';
    this.expected = expected;
    this.actual = actual;
  }
}

export class ActivationReadinessError extends Error {
  readonly blockers: readonly string[];

  constructor(blockers: readonly string[]) {
    super(
      `Automation activation is blocked: ${[...blockers].sort().join(', ')}.`,
    );
    this.name = 'ActivationReadinessError';
    this.blockers = [...blockers].sort();
  }
}

export class LightTopologyError extends Error {
  readonly blockers: readonly string[];

  constructor(blockers: readonly string[]) {
    super(
      `Light assignment does not match the active authored topology: ${
        [...blockers].sort().join(', ')
      }.`,
    );
    this.name = 'LightTopologyError';
    this.blockers = [...blockers].sort();
  }
}

export function chooseInferenceProfile(
  profiles: readonly OnvifProfile[],
): OnvifProfile | undefined {
  return [...profiles].sort((left, right) => {
    if (left.profile !== right.profile) return left.profile === 'T' ? -1 : 1;
    const leftPixels = (left.width ?? Number.MAX_SAFE_INTEGER) *
      (left.height ?? Number.MAX_SAFE_INTEGER);
    const rightPixels = (right.width ?? Number.MAX_SAFE_INTEGER) *
      (right.height ?? Number.MAX_SAFE_INTEGER);
    return leftPixels - rightPixels || left.token.localeCompare(right.token);
  })[0];
}

function wireString(
  value: Record<string, unknown>,
  key: string,
  fallback?: string,
): string {
  const result = value[key];
  if (typeof result === 'string' && result.length > 0) return result;
  if (fallback !== undefined) return fallback;
  throw new Error(`${key} is required in the synchronized catalog.`);
}

function wireNumber(
  value: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const result = value[key];
  return typeof result === 'number' && Number.isFinite(result) ? result : fallback;
}

function wireArray(
  value: Record<string, unknown>,
  key: string,
): readonly unknown[] {
  return Array.isArray(value[key]) ? value[key] : [];
}
