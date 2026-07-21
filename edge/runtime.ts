import {randomUUID} from 'node:crypto';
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
import {
  HomeAssistantClient,
  type HaLightState,
} from './services/home-assistant.js';
import {
  discoverOnvif,
  OnvifClient,
  type OnvifProfile,
} from './services/onvif.js';
import {
  solvePlanarCalibration,
  type CalibrationCorrespondence,
  type CameraCalibration,
} from './services/calibration.js';
import type {SecretStore} from './services/secret-store.js';
import type {EdgeStore} from './services/store.js';
import type {CoreControlPort} from './services/core-oracle.js';
import type {
  ActiveWorldConfiguration,
  ActiveWorldFixture,
} from './services/world-configuration.js';

export interface RuntimeOptions {
  readonly edgeId: string;
  readonly store: EdgeStore;
  readonly secrets: SecretStore;
  readonly homeAssistant?: HomeAssistantPort;
  readonly cloud?: CloudLink;
}

export interface HomeAssistantPort {
  readonly connected: boolean;
  on(event: 'light-state', listener: (state: HaLightState) => void): unknown;
  on(event: 'connected', listener: () => void): unknown;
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
  readonly zoneIds?: readonly string[];
  readonly outside?: boolean;
  readonly allowInferredOccupancy?: boolean;
  readonly managed?: boolean;
}

export interface ZoneDemand {
  readonly zoneId: string;
  readonly active: boolean;
  readonly reason:
    | 'none'
    | 'direct_visibility'
    | 'blind_occupancy'
    | 'manual_override';
  readonly transition?: EdgeZone['transition'];
}

export class EdgeRuntime {
  readonly #edgeId: string;
  readonly #store: EdgeStore;
  readonly #secrets: SecretStore;
  readonly #homeAssistant: HomeAssistantPort | undefined;
  readonly #cloud: CloudLink | undefined;
  readonly #pendingCommands = new Map<
    string,
    {readonly desiredOn: boolean; readonly expiresAt: number}
  >();
  readonly #retryTimers = new Map<string, NodeJS.Timeout>();
  readonly #commandAttempts = new Map<string, number>();
  readonly #worldConfigurations = new Map<
    string,
    ActiveWorldConfiguration
  >();
  #cloudConnected = false;
  #activeLease = false;
  #core: CoreControlPort | undefined;

  constructor(options: RuntimeOptions) {
    this.#edgeId = options.edgeId;
    this.#store = options.store;
    this.#secrets = options.secrets;
    this.#homeAssistant = options.homeAssistant;
    this.#cloud = options.cloud;
    this.#activeLease = options.store.activeLease();
    this.#cloud?.on('connected', () => {
      this.#cloudConnected = true;
    });
    this.#cloud?.on('disconnected', () => {
      this.#cloudConnected = false;
    });
    this.#homeAssistant?.on('light-state', (state: HaLightState) => {
      void this.observeLightState(state);
    });
    this.#homeAssistant?.on('connected', () => {
      void this.reconcileLights();
    });
  }

  start(): void {
    this.#cloud?.start();
  }

  attachCore(core: CoreControlPort): void {
    this.#core = core;
  }

  stop(): void {
    this.#cloud?.stop();
    this.#homeAssistant?.disconnect();
    for (const timer of this.#retryTimers.values()) clearTimeout(timer);
    this.#retryTimers.clear();
  }

  setActiveLease(active: boolean): void {
    this.#activeLease = active;
    this.#store.setActiveLease(active);
  }

  listHomes(): EdgeHome[] {
    return this.#store.listHomes();
  }

  upsertHome(input: {
    readonly id: string;
    readonly name: string;
    readonly lifecycle?: HomeLifecycle;
    readonly worldRevision?: number;
    readonly configRevision?: number;
  }): EdgeHome {
    const previous = this.#store.home(input.id);
    const home: EdgeHome = {
      id: input.id,
      name: input.name,
      lifecycle: input.lifecycle ?? previous?.lifecycle ?? 'draft',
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
    const home: EdgeHome = {
      id: input.id,
      name: input.name,
      lifecycle: input.lifecycle,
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

  setWorldConfiguration(
    homeId: string,
    configuration: ActiveWorldConfiguration,
  ): void {
    this.#requiredHome(homeId);
    this.#worldConfigurations.set(homeId, configuration);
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
    this.#requiredHome(homeId);
    let candidates = new Map<string, HaLightState>();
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
    const priorCameras = new Map(
      this.#store.cameras(homeId).map((camera) => [camera.id, camera]),
    );
    const synchronizedCameraIds = new Set<string>();
    for (const source of cameras) {
      const id = wireString(source, 'id');
      synchronizedCameraIds.add(id);
      const previous = priorCameras.get(id);
      const locallyPaired = Boolean(
        previous?.secretRef &&
        !previous.secretRef.startsWith('unpaired-'),
      );
      const state = wireString(source, 'state', 'offline') as CameraConnectionState;
      this.#store.upsertCamera({
        homeId,
        id,
        name: wireString(source, 'name', id),
        sourceKind: wireString(source, 'source_kind', 'onvif') as 'onvif' | 'rtsp',
        sourceAddress: previous?.sourceAddress ?? '',
        secretRef: previous?.secretRef ?? `unpaired-${id}`,
        ...(previous?.profileToken
          ? {profileToken: previous.profileToken}
          : wireOptionalString(source, 'profile')
            ? {profileToken: wireOptionalString(source, 'profile')!}
            : {}),
        state: locallyPaired ? previous!.state : state,
        calibrated: Boolean(source.calibrated) && locallyPaired,
        cloudFallbackAllowed: Boolean(source.cloud_inference_enabled),
        cloudFallbackActive: previous?.cloudFallbackActive ?? false,
        sampleFps: wireNumber(source, 'inference_fps', 5),
        ...(locallyPaired
          ? previous!.diagnostic
            ? {diagnostic: previous!.diagnostic}
            : {}
          : {diagnostic: 'Authored camera awaits local source credentials.'}),
        observedAt: previous?.observedAt ?? Date.now(),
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
      synchronizedLightIds.add(id);
      const entityId = wireString(source, 'entity_id');
      const previous = priorLights.get(id);
      const actual = candidates.get(entityId);
      const reportedState =
        actual?.reportedState ??
        previous?.reportedState ??
        wireString(source, 'reported_state', 'unknown') as EdgeLight['reportedState'];
      this.#store.upsertLight({
        homeId,
        id,
        name: wireString(source, 'display_name', entityId),
        entityId,
        zoneIds: wireArray(source, 'zone_ids').map(String).sort(),
        outside: wireString(source, 'classification', 'indoor') === 'outdoor_property',
        allowInferredOccupancy: Boolean(source.inferred_occupancy_eligible),
        managed: Boolean(source.managed),
        desiredOn:
          previous?.desiredOn ??
          (reportedState === 'on' || Boolean(source.desired_on)),
        reportedState,
        overrideMode:
          previous?.overrideMode ??
          wireString(source, 'override_mode', 'auto') as EdgeLight['overrideMode'],
        connected: actual?.connected ?? previous?.connected ?? false,
        lastReason:
          previous?.lastReason ??
          wireString(source, 'last_reason', 'catalog_sync'),
        observedAt: actual?.observedAt ?? previous?.observedAt ?? Date.now(),
      });
    }
    for (const lightId of priorLights.keys()) {
      if (!synchronizedLightIds.has(lightId)) {
        this.#store.removeLight(homeId, lightId);
      }
    }
  }

  snapshot(homeId: string): RuntimeSnapshot {
    return {
      home: this.#requiredHome(homeId),
      edgeId: this.#edgeId,
      connectedToCloud: this.#cloudConnected,
      activeLease: this.#activeLease,
      cameras: this.#store.cameras(homeId),
      lights: this.#store.lights(homeId),
      occupancy: this.#store.occupancy(homeId),
      zones: this.#store.zones(homeId),
    };
  }

  async discoverCameras(): Promise<readonly DiscoveredCamera[]> {
    return await discoverOnvif();
  }

  setLifecycle(
    homeId: string,
    lifecycle: HomeLifecycle,
    expectedConfigRevision?: number,
  ): EdgeHome {
    const previous = this.#requiredHome(homeId);
    if (expectedConfigRevision !== undefined) {
      this.#expectRevision(homeId, expectedConfigRevision);
    }
    if (lifecycle === 'active') {
      const blockers = this.#activationBlockers(homeId);
      if (blockers.length > 0) {
        throw new ActivationReadinessError(blockers);
      }
    }
    if (
      lifecycle === 'shadow' &&
      (previous.lifecycle === 'active' || previous.lifecycle === 'degraded')
    ) {
      for (const timer of this.#retryTimers.values()) clearTimeout(timer);
      this.#retryTimers.clear();
      this.#commandAttempts.clear();
      this.#pendingCommands.clear();
    }
    const home: EdgeHome = {
      ...previous,
      lifecycle,
      configRevision:
        expectedConfigRevision === undefined
          ? previous.configRevision
          : expectedConfigRevision + 1,
    };
    this.#store.upsertHome(home);
    this.#event(homeId, 'home_lifecycle', {lifecycle});
    return this.#requiredHome(homeId);
  }

  async connectCamera(
    homeId: string,
    input: ConnectCameraInput,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<EdgeCamera> {
    return await this.#idempotent(idempotencyKey, homeId, async () => {
      this.#expectRevision(homeId, expectedRevision);
      const cameraId = input.cameraId ?? randomUUID();
      const secretRef = `camera-${homeId}-${cameraId}`;
      let profileToken = input.profileToken;
      let sourceAddress = input.address;
      let profile: OnvifProfile | undefined;

      if (input.kind === 'onvif') {
        if (!input.username || input.password === undefined) {
          throw new Error('ONVIF connection requires a username and password.');
        }
        await this.#secrets.set(secretRef, JSON.stringify({
          endpoint: input.address,
          username: input.username,
          password: input.password,
        }));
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
        const safeAddress = new URL(input.address);
        safeAddress.username = '';
        safeAddress.password = '';
        sourceAddress = safeAddress.toString();
        await this.#secrets.set(secretRef, JSON.stringify({
          stream_uri: parsed.toString(),
          username: input.username,
          password: input.password,
        }));
      }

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
      this.#store.upsertCamera(camera);
      // Binding an edge-owned secret to an already authored camera is local
      // adapter state. The cloud catalog mutation owns config_revision.
      this.#event(homeId, 'camera_connected', camera);
      return camera;
    });
  }

  async updateCameraState(
    homeId: string,
    cameraId: string,
    state: CameraConnectionState,
    diagnostic?: string,
    cloudFallbackActive?: boolean,
  ): Promise<EdgeCamera> {
    const previous = this.#requiredCamera(homeId, cameraId);
    const camera: EdgeCamera = {
      ...previous,
      state,
      ...(diagnostic ? {diagnostic} : {}),
      ...(cloudFallbackActive === undefined ? {} : {cloudFallbackActive}),
      observedAt: Date.now(),
    };
    this.#store.upsertCamera(camera);
    this.#event(homeId, 'camera_state', camera);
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
    maximumErrorPixels = 3,
  ): Promise<EdgeCamera> {
    return await this.#idempotent(idempotencyKey, homeId, async () => {
      this.#expectRevision(homeId, expectedRevision);
      const calibration = solvePlanarCalibration(
        correspondences,
        floorY,
        forwardWorld,
      );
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
      const previous = this.#requiredCamera(homeId, cameraId);
      const camera: EdgeCamera = {
        ...previous,
        calibrated: true,
        diagnostic: `Calibration confirmed (${reprojectionErrorPixels.toFixed(2)} px reprojection error)`,
        observedAt: Date.now(),
      };
      this.#store.upsertCalibration(homeId, cameraId, calibration);
      this.#store.upsertCamera(camera);
      this.#advanceConfig(homeId);
      this.#event(homeId, 'camera_calibrated', {
        cameraId,
        reprojectionErrorPixels,
      });
      return camera;
    });
  }

  calibration(homeId: string, cameraId: string): CameraCalibration | undefined {
    this.#requiredCamera(homeId, cameraId);
    return this.#store.calibration(homeId, cameraId);
  }

  async removeCamera(
    homeId: string,
    cameraId: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<{readonly removed: true}> {
    return await this.#idempotent(idempotencyKey, homeId, async () => {
      this.#expectRevision(homeId, expectedRevision);
      this.#requiredCamera(homeId, cameraId);
      this.#store.removeCamera(homeId, cameraId);
      this.#advanceConfig(homeId);
      const result = {removed: true as const};
      this.#event(homeId, 'camera_removed', {cameraId});
      return result;
    });
  }

  async setCameraCloudFallback(
    homeId: string,
    cameraId: string,
    allowed: boolean,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<EdgeCamera> {
    return await this.#idempotent(idempotencyKey, homeId, async () => {
      this.#expectRevision(homeId, expectedRevision);
      const previous = this.#requiredCamera(homeId, cameraId);
      const camera: EdgeCamera = {
        ...previous,
        cloudFallbackAllowed: allowed,
        cloudFallbackActive: false,
        observedAt: Date.now(),
      };
      this.#store.upsertCamera(camera);
      this.#advanceConfig(homeId);
      this.#event(homeId, 'camera_cloud_inference_consent', {
        cameraId,
        allowed,
      });
      return camera;
    });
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
    return await this.#idempotent(idempotencyKey, homeId, async () => {
      this.#expectRevision(homeId, expectedRevision);
      if (!this.#homeAssistant) {
        throw new Error('Home Assistant is not configured on this edge.');
      }
      if (inputs.length === 0) throw new Error('Select at least one Home Assistant light.');
      const candidates = new Map(
        (await this.#homeAssistant.lightCandidates()).map((state) => [state.entityId, state]),
      );
      const existing = this.#store.lights(homeId);
      const existingEntities = new Set(existing.map((light) => light.entityId));
      const added: EdgeLight[] = [];
      for (const input of inputs) {
        if (existingEntities.has(input.entityId)) {
          throw new Error(`Light ${input.entityId} is already managed by this home.`);
        }
        const state = candidates.get(input.entityId);
        if (!state) throw new Error(`Home Assistant light ${input.entityId} is unavailable.`);
        const light: EdgeLight = {
          homeId,
          id: input.lightId ?? randomUUID(),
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
        this.#store.upsertLight(light);
        added.push(light);
        existingEntities.add(input.entityId);
      }
      this.#advanceConfig(homeId);
      this.#event(homeId, 'lights_added', added);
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
    return await this.#idempotent(idempotencyKey, homeId, async () => {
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
        observedAt: Date.now(),
      };
      if (update.zoneIds !== undefined || update.managed === true) {
        const blockers = this.#lightTopologyBlockers(homeId, light);
        if (blockers.length > 0) {
          throw new LightTopologyError(blockers);
        }
      }
      if (!light.outside && light.allowInferredOccupancy) {
        throw new Error('Outside inferred occupancy requires outside classification.');
      }
      this.#store.upsertLight(light);
      this.#advanceConfig(homeId);
      this.#event(homeId, 'light_configuration', light);
      return light;
    });
  }

  async setManualMode(
    homeId: string,
    lightId: string,
    mode: Exclude<LightOverrideMode, 'external_override'>,
    idempotencyKey: string,
  ): Promise<EdgeLight> {
    return await this.#idempotent(idempotencyKey, homeId, async () => {
      const previous = this.#requiredLight(homeId, lightId);
      const desiredOn =
        mode === 'forced_on'
          ? true
          : mode === 'forced_off'
            ? false
            : previous.desiredOn;
      const light: EdgeLight = {
        ...previous,
        desiredOn,
        overrideMode: mode,
        lastReason: mode === 'auto' ? 'resume_auto' : 'manual_override',
        observedAt: Date.now(),
      };
      this.#store.upsertLight(light);
      this.#event(homeId, 'light_runtime', light);
      await this.#core?.mode(light.id, mode);
      await this.#sendDesiredIfActive(light);
      return light;
    });
  }

  async applyZoneDemand(
    homeId: string,
    demands: readonly ZoneDemand[],
  ): Promise<readonly EdgeLight[]> {
    this.#requiredHome(homeId);
    const byZone = new Map(demands.map((demand) => [demand.zoneId, demand]));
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
      const previous = this.#store.zones(homeId).find(
        (candidate) => candidate.id === zone.id,
      );
      this.#store.upsertZone(zone);
      if (
        !previous ||
        previous.transition !== zone.transition ||
        previous.active !== zone.active ||
        previous.reasons.join('\0') !== zone.reasons.join('\0')
      ) {
        this.#event(homeId, 'zone_runtime', zone);
      }
    }
    const updated: EdgeLight[] = [];
    for (const previous of this.#store.lights(homeId)) {
      if (!previous.managed || previous.overrideMode !== 'auto') continue;
      const active = previous.zoneIds
        .map((zoneId) => byZone.get(zoneId))
        .filter((demand): demand is ZoneDemand => demand !== undefined && demand.active)
        .filter((demand) =>
          demand.reason !== 'blind_occupancy' ||
          !previous.outside ||
          previous.allowInferredOccupancy,
        );
      const desiredOn = active.length > 0;
      const reason = active.some((demand) => demand.reason === 'direct_visibility')
        ? 'direct_visibility'
        : active.some((demand) => demand.reason === 'blind_occupancy')
          ? 'blind_occupancy'
          : 'no_active_zone';
      if (desiredOn === previous.desiredOn && reason === previous.lastReason) continue;
      const light: EdgeLight = {
        ...previous,
        desiredOn,
        lastReason: reason,
        observedAt: Date.now(),
      };
      this.#store.upsertLight(light);
      this.#event(homeId, 'light_runtime', light);
      updated.push(light);
      await this.#sendDesiredIfActive(light);
    }
    return updated;
  }

  checkpointOccupancy(value: EdgeOccupancy): EdgeOccupancy {
    if (value.count < 0 || !Number.isInteger(value.count)) {
      throw new Error('Occupancy count must be a non-negative integer.');
    }
    this.#requiredHome(value.homeId);
    this.#store.upsertOccupancy(value);
    this.#event(value.homeId, 'section_occupancy', value);
    return value;
  }

  clearOccupancy(homeId: string, sectionId?: string): void {
    this.#requiredHome(homeId);
    const reconciledSections = sectionId
      ? [sectionId]
      : this.#store.occupancy(homeId).map((value) => value.sectionId);
    this.#store.clearOccupancy(homeId, sectionId);
    this.#event(homeId, 'occupancy_reconciled', {sectionId: sectionId ?? null});
    if (this.#core) {
      void Promise.all(
        reconciledSections.map(async (reconciledSection) => {
          await this.#core!.clear(reconciledSection);
        }),
      );
    }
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
    for (const home of this.#store.listHomes()) {
      const light = this.#store.lights(home.id).find(
        (candidate) => candidate.entityId === state.entityId,
      );
      if (!light) continue;
      const pending = this.#pendingCommands.get(state.entityId);
      const actualOn = state.reportedState === 'on';
      const commandAcknowledged =
        pending &&
        pending.expiresAt >= Date.now() &&
        state.reportedState !== 'unknown' &&
        state.reportedState !== 'unavailable' &&
        actualOn === pending.desiredOn;
      if (commandAcknowledged) this.#pendingCommands.delete(state.entityId);

      const external =
        light.managed &&
        light.overrideMode === 'auto' &&
        !commandAcknowledged &&
        (state.reportedState === 'on' || state.reportedState === 'off') &&
        actualOn !== light.desiredOn;
      const updated: EdgeLight = {
        ...light,
        reportedState: state.reportedState,
        connected: state.connected,
        ...(external
          ? {
              overrideMode: 'external_override' as const,
              desiredOn: actualOn,
              lastReason: 'external_override',
            }
          : {}),
        observedAt: state.observedAt,
      };
      this.#store.upsertLight(updated);
      this.#event(home.id, 'light_runtime', updated);
      if (updated.managed) {
        await this.#core?.reported(
          updated.id,
          updated.reportedState,
          updated.observedAt,
          Boolean(commandAcknowledged),
        );
      }
    }
  }

  async reconcileLights(): Promise<void> {
    if (!this.#homeAssistant) return;
    const states = await this.#homeAssistant.lightCandidates();
    for (const state of states) await this.observeLightState(state);
    for (const home of this.#store.listHomes()) {
      if (home.lifecycle !== 'active' || !this.#activeLease) continue;
      for (const light of this.#store.lights(home.id)) {
        if (light.managed && light.overrideMode !== 'external_override') {
          await this.#sendDesiredIfActive(light);
        }
      }
    }
  }

  #requiredHome(homeId: string): EdgeHome {
    const home = this.#store.home(homeId);
    if (!home) throw new Error(`Unknown home: ${homeId}`);
    return home;
  }

  #requiredCamera(homeId: string, cameraId: string): EdgeCamera {
    const camera = this.#store.cameras(homeId).find((value) => value.id === cameraId);
    if (!camera) throw new Error(`Unknown camera: ${cameraId}`);
    return camera;
  }

  #requiredLight(homeId: string, lightId: string): EdgeLight {
    const light = this.#store.lights(homeId).find((value) => value.id === lightId);
    if (!light) throw new Error(`Unknown light: ${lightId}`);
    return light;
  }

  #fixtureForLight(
    configuration: ActiveWorldConfiguration,
    light: EdgeLight,
  ): ActiveWorldFixture | undefined {
    return configuration.fixtures.find(
      (fixture) =>
        fixture.id === light.id ||
        fixture.entityBindingId === light.entityId,
    );
  }

  #lightTopologyBlockers(homeId: string, light: EdgeLight): string[] {
    const blockers = new Set<string>();
    if (light.managed && light.zoneIds.length === 0) {
      blockers.add('managed_light_unassigned');
    }
    if (light.zoneIds.length === 0 && !light.managed) return [...blockers];
    const configuration = this.#worldConfigurations.get(homeId);
    if (!configuration) return [...blockers, 'schema_v3_world_required'];
    const fixture = this.#fixtureForLight(configuration, light);
    if (!fixture) return [...blockers, 'authored_fixture_missing'];
    if (fixture.entityBindingId !== light.entityId) {
      blockers.add('fixture_binding_mismatch');
    }
    if (light.managed && !fixture.managed) {
      blockers.add('authored_fixture_unmanaged');
    }
    const zones = new Map(
      configuration.zones.map((zone) => [zone.id, zone]),
    );
    for (const zoneId of light.zoneIds) {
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
        !configuration.sections.some(
          (section) =>
            section.id === zone.sectionId && section.confirmed,
        )
      ) {
        blockers.add('zone_section_unconfirmed');
      }
    }
    return [...blockers];
  }

  #activationBlockers(homeId: string): string[] {
    const blockers = new Set<string>();
    const home = this.#requiredHome(homeId);
    if (!this.#activeLease) blockers.add('edge_lease_inactive');
    if (home.lifecycle !== 'shadow') blockers.add('shadow_review_required');
    const configuration = this.#worldConfigurations.get(homeId);
    if (!configuration) {
      blockers.add('schema_v3_world_required');
      return [...blockers].sort();
    }
    if (!configuration.propertyBoundaryConfirmed) {
      blockers.add('property_boundary_unconfirmed');
    }
    if (configuration.sections.some((section) => !section.confirmed)) {
      blockers.add('section_confirmation_incomplete');
    }
    const cameras = this.#store.cameras(homeId);
    const cameraOperational = (cameraId: string): boolean => {
      const authored = configuration.cameras.find(
        (camera) => camera.id === cameraId,
      );
      if (!authored || authored.calibration !== 'calibrated') return false;
      return cameras.some(
        (camera) =>
          camera.calibrated &&
          (camera.id === authored.id ||
            camera.id === authored.sourceBindingId),
      );
    };
    for (const section of configuration.sections.filter(
      (candidate) => candidate.occupancyPolicy === 'infer_from_portals',
    )) {
      const portals = configuration.portals.filter(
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
      cameras.length === 0 ||
      cameras.some((camera) => {
        if (!camera.calibrated) return true;
        const authored = configuration.cameras.find(
          (definition) =>
            definition.id === camera.id ||
            definition.sourceBindingId === camera.id,
        );
        return !authored || authored.calibration !== 'calibrated';
      })
    ) {
      blockers.add('camera_calibration_incomplete');
    }
    const lights = this.#store.lights(homeId);
    for (const light of lights.filter((candidate) => candidate.managed)) {
      for (const blocker of this.#lightTopologyBlockers(homeId, light)) {
        blockers.add(blocker);
      }
    }
    if (
      configuration.fixtures
        .filter((fixture) => fixture.managed)
        .some(
          (fixture) =>
            !lights.some(
              (light) =>
                light.managed &&
                (light.id === fixture.id ||
                  light.entityId === fixture.entityBindingId),
            ),
        )
    ) {
      blockers.add('managed_fixture_not_selected');
    }
    return [...blockers].sort();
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
    this.#cloud?.notifyOutbox();
  }

  async #sendDesiredIfActive(light: EdgeLight): Promise<void> {
    const home = this.#requiredHome(light.homeId);
    if (
      home.lifecycle !== 'active' ||
      !this.#activeLease ||
      !light.managed ||
      light.overrideMode === 'external_override'
    ) {
      return;
    }
    if (
      (light.reportedState === 'on' && light.desiredOn) ||
      (light.reportedState === 'off' && !light.desiredOn)
    ) {
      return;
    }
    if (!this.#homeAssistant?.connected) return;
    const pending = this.#pendingCommands.get(light.entityId);
    if (
      pending &&
      pending.desiredOn === light.desiredOn &&
      pending.expiresAt >= Date.now()
    ) {
      return;
    }
    this.#pendingCommands.set(light.entityId, {
      desiredOn: light.desiredOn,
      expiresAt: Date.now() + 5000,
    });
    try {
      await this.#homeAssistant.setLight(light.entityId, light.desiredOn);
      this.#commandAttempts.delete(light.entityId);
      const retry = this.#retryTimers.get(light.entityId);
      if (retry) clearTimeout(retry);
      this.#retryTimers.delete(light.entityId);
    } catch (error) {
      this.#pendingCommands.delete(light.entityId);
      const unavailable: EdgeLight = {
        ...light,
        connected: false,
        reportedState: 'unavailable',
        observedAt: Date.now(),
      };
      this.#store.upsertLight(unavailable);
      this.#event(light.homeId, 'light_runtime', unavailable);
      const attempt = (this.#commandAttempts.get(light.entityId) ?? 0) + 1;
      this.#commandAttempts.set(light.entityId, attempt);
      const delay = Math.min(30_000, 500 * (2 ** Math.min(attempt, 6)));
      const prior = this.#retryTimers.get(light.entityId);
      if (prior) clearTimeout(prior);
      this.#retryTimers.set(light.entityId, setTimeout(() => {
        this.#retryTimers.delete(light.entityId);
        const current = this.#store.lights(light.homeId).find(
          (candidate) => candidate.id === light.id,
        );
        if (
          current &&
          current.desiredOn === light.desiredOn &&
          current.overrideMode !== 'external_override'
        ) {
          void this.#sendDesiredIfActive(current);
        }
      }, delay));
    }
  }

  async #idempotent<T>(
    key: string,
    homeId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!/^[a-zA-Z0-9._:-]{8,200}$/u.test(key)) {
      throw new Error('A valid idempotency key is required.');
    }
    const previous = this.#store.commandResult(key);
    if (previous !== undefined) return JSON.parse(previous) as T;
    const result = await operation();
    this.#store.recordCommand(key, homeId, result);
    return result;
  }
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

function wireOptionalString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const result = value[key];
  return typeof result === 'string' && result.length > 0 ? result : undefined;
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
