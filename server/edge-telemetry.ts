import {occupancyDetails} from '../shared/occupancy.js';
import {cameraIssue} from '../shared/camera-health.js';
import {isOverrideUntil} from '../shared/light-overrides.js';
import type {
  ActivationReason,
  CameraStatus,
  LightRuntimeState,
  SectionOccupancy,
  ZoneRuntimeState,
} from '../shared/contracts.js';
import type {HomeRecord, RuntimeHomeRecord} from './store.js';
import type {AuthoredWorldConfiguration} from './world-configuration.js';

type Observation = Record<string, unknown>;
type Catalog = Pick<RuntimeHomeRecord, 'cameras' | 'lights' | 'occupancy' | 'zones'>;

function worldIds(world: AuthoredWorldConfiguration) {
  return {
    zones: new Set(world.zones.map(zone => zone.id)),
    sections: new Set(world.sections.map(section => section.id)),
  };
}

/** Match the controller's pruning in the same transaction as the new world. */
export function retainedReadings(home: RuntimeHomeRecord, world: AuthoredWorldConfiguration | null) {
  if (!world) return {};
  const ids = worldIds(world);
  return {
    zones: home.zones.filter(zone => ids.zones.has(zone.id)),
    occupancy: home.occupancy.filter(section => ids.sections.has(section.sectionId)),
  };
}

function observation(value: unknown): value is Observation {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): string | null {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(time) && time > 0 && time <= 8_640_000_000_000_000
    ? new Date(time).toISOString() : null;
}

function activationReason(value: unknown): value is ActivationReason {
  return value === 'direct_visibility' || value === 'blind_occupancy' || value === 'manual_override';
}

function cameraObservation(
  camera: CameraStatus,
  payload: Observation,
  kind: string,
): CameraStatus {
  const state = payload.state;
  const calibrated = typeof payload.calibrated === 'boolean' ? payload.calibrated
    : kind === 'camera_calibrated' || camera.calibrated;
  const error = payload.reprojectionErrorPixels;
  const calibration = {
    calibrated,
    eyeCalibrated: !calibrated ? false
      : typeof payload.eyeCalibrated === 'boolean' ? payload.eyeCalibrated
        : payload.eyeCalibrated === null || kind === 'camera_calibrated' ? null : camera.eyeCalibrated ?? null,
    reprojectionError: !calibrated ? null
      : typeof error === 'number' && Number.isFinite(error) && error >= 0
        ? error : camera.reprojectionError,
  };
  // A solve supplies geometry, never evidence of a decoded image or connection.
  if (kind === 'camera_calibrated') return {...camera, ...calibration,
    ...(camera.healthIssue === 'calibration_missing' ? {healthIssue: null} : {})};

  const active = payload.cloudInferenceActive ?? payload.cloudFallbackActive;
  const health = timestamp(payload.lastHealthAt ?? payload.observedAt);
  return {
    ...camera,
    ...calibration,
    state: state === 'discovering' || state === 'connecting' || state === 'online' ||
      state === 'degraded' || state === 'offline' || state === 'auth_error'
      ? state : camera.state,
    // Owner consent is deliberately absent from this merge.
    cloudInferenceActive: typeof active === 'boolean' && health ? active : null,
    healthIssue: state === 'offline' || state === 'degraded' || state === 'auth_error'
      ? cameraIssue(payload.healthIssue) : null,
    lastHealthAt: health ?? camera.lastHealthAt ?? null,
    lastFrameAt: payload.lastFrameAt === undefined ? camera.lastFrameAt : timestamp(payload.lastFrameAt),
  };
}

function lightObservation(light: LightRuntimeState, payload: Observation): LightRuntimeState {
  const reported = payload.reportedState;
  const reportedState = reported === 'on' || reported === 'off' ||
    reported === 'unknown' || reported === 'unavailable' ? reported : light.reportedState;
  const external = payload.source === 'external';
  const mode = external ? 'external_override' : payload.overrideMode;
  const overrideMode = mode === 'auto' || mode === 'forced_on' || mode === 'forced_off' ||
    mode === 'external_override' ? mode : light.overrideMode;
  const {overrideId, overrideUntil, ...fixture} = light;
  const same = overrideMode === light.overrideMode &&
    (payload.overrideId === undefined || payload.overrideId === overrideId);
  const identity = typeof payload.overrideId === 'string' && /^[\w-]{1,64}$/u.test(payload.overrideId)
    ? payload.overrideId : same ? overrideId : undefined;
  const until = isOverrideUntil(payload.overrideUntil) ? payload.overrideUntil : same ? overrideUntil : undefined;
  // Explicit empty, no_active_zone, resume_auto and unrecognized causes clear
  // a previous sightline. A partial report without a cause preserves it.
  const cause = payload.lastReason;
  const lastReason = overrideMode !== 'auto' || cause === 'external_override' ? 'manual_override'
    : activationReason(cause) ? cause
      : cause === undefined && overrideMode === light.overrideMode ? light.lastReason : null;
  return {
    ...fixture,
    ...(overrideMode !== 'auto' && identity && {overrideId: identity}),
    ...(overrideMode !== 'auto' && until !== undefined && {overrideUntil: until}),
    desiredOn: external ? reportedState === 'on'
      : typeof payload.desiredOn === 'boolean' ? payload.desiredOn : light.desiredOn,
    reportedState,
    connected: typeof payload.connected === 'boolean' ? payload.connected : light.connected,
    overrideMode,
    lastReason,
    observedAt: timestamp(payload.observedAt) ?? light.observedAt,
  };
}

// Only immutable catalogs can be shared with the next edge transaction.
// Check legacy duplicate IDs once, preserving Map's first-order, last-value rule.
const uniqueRows = new WeakSet<readonly unknown[]>();

class Inventory<Row> {
  #index: Map<string, Row> | undefined;

  constructor(private readonly source: readonly Row[], private readonly key: (row: Row) => string) {
    if (!Object.isFrozen(source)) this.#index = this.build();
  }

  private build() {
    const index = new Map<string, Row>();
    for (const row of this.source) index.set(this.key(row), row);
    return index;
  }

  get byId(): Map<string, Row> {
    return this.#index ??= this.build();
  }

  rows(): readonly Row[] {
    if (!this.#index) {
      if (uniqueRows.has(this.source)) return this.source;
      const index = this.byId;
      if (index.size === this.source.length && this.source.every(row => Object.isFrozen(row))) {
        uniqueRows.add(this.source);
        return this.source;
      }
    }
    return [...this.byId.values()];
  }
}

/** Merge a batch in linear time. Only the operator owns the camera and lamp catalogs. */
export class EdgeTelemetry {
  readonly #cameras: Inventory<CameraStatus>;
  readonly #lights: Inventory<LightRuntimeState>;
  readonly #sections: Inventory<SectionOccupancy>;
  readonly #zones: Inventory<ZoneRuntimeState>;
  readonly #homeId: string;
  readonly #world: HomeRecord['worldConfiguration'];
  #ids?: ReturnType<typeof worldIds>;

  constructor(home: RuntimeHomeRecord & Pick<HomeRecord, 'worldConfiguration'>) {
    this.#homeId = home.summary.id;
    this.#world = home.summary.worldRevision > 0 ? home.worldConfiguration : null;
    this.#cameras = new Inventory(home.cameras, row => row.id);
    this.#lights = new Inventory(home.lights, row => row.id);
    this.#sections = new Inventory(home.occupancy, row => row.sectionId);
    this.#zones = new Inventory(home.zones, row => row.id);
  }

  // Only a newly observed ID needs a lookup. Late batches can still describe
  // removed rooms, and legacy archives have no authoritative inventory.
  #accepts(group: 'zones' | 'sections', id: string) {
    if (!this.#world) return true;
    this.#ids ??= worldIds(this.#world);
    return this.#ids[group].has(id);
  }

  observe(kind: string, payload: unknown): string | undefined {
    if (!observation(payload)) return;
    if (payload.homeId !== undefined && payload.homeId !== this.#homeId) {
      throw new Error('Telemetry is scoped to a different home.');
    }
    const id = payload.id ?? payload.cameraId ?? payload.lightId ?? payload.zoneId ?? payload.sectionId;
    if (typeof id !== 'string' || !id) return;
    switch (kind) {
      case 'camera_state':
      case 'camera_connected':
      case 'camera_calibrated': {
        const camera = this.#cameras.byId.get(id);
        if (camera) this.#cameras.byId.set(id, cameraObservation(camera, payload, kind));
        break;
      }
      case 'light_runtime':
      case 'light_configuration': {
        const light = this.#lights.byId.get(id);
        if (light) this.#lights.byId.set(id, lightObservation(light, payload));
        break;
      }
      case 'zone_runtime': {
        const transition = payload.transition;
        if (transition !== 'off' && transition !== 'turning_on' &&
            transition !== 'on' && transition !== 'pending_off') return;
        const previous = this.#zones.byId.get(id);
        if (!previous && !this.#accepts('zones', id)) break;
        this.#zones.byId.set(id, {
          id, homeId: this.#homeId, name: previous?.name ?? id,
          sectionId: previous?.sectionId ?? null, transition,
          active: transition === 'on' || transition === 'pending_off',
          reasons: Array.isArray(payload.reasons)
            ? [...new Set(payload.reasons.filter(activationReason))] : previous?.reasons ?? [],
        });
        break;
      }
      case 'section_occupancy': {
        const {count, confidence} = payload;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
            (confidence !== 'confirmed' && confidence !== 'uncertain')) return;
        const previous = this.#sections.byId.get(id);
        if (!previous && !this.#accepts('sections', id)) break;
        const classification = payload.outdoor === true ? 'outdoor_property' : 'indoor';
        this.#sections.byId.set(id, {
          sectionId: id, homeId: this.#homeId,
          name: typeof payload.name === 'string' ? payload.name : previous?.name ?? id,
          kind: classification, classification, count, confidence,
          ...occupancyDetails(payload, count, confidence === 'confirmed', previous),
          updatedAt: timestamp(payload.observedAt) ?? new Date().toISOString(),
        });
        break;
      }
    }
    return id;
  }

  /** Legacy HTTP reports are partial and cannot commission a source or create a lamp. */
  report(body: Observation): Catalog | undefined {
    const scoped = (entry: Observation) => entry.homeId === undefined || entry.homeId === this.#homeId;
    if (!scoped(body)) return;
    const rows = (value: unknown): Observation[] => Array.isArray(value) ? value.filter(observation) : [];
    for (const update of rows(body.cameras)) {
      if (!scoped(update)) return;
      const {id, state} = update;
      if (typeof id !== 'string' || (state !== 'discovering' && state !== 'connecting' &&
          state !== 'online' && state !== 'degraded' && state !== 'offline' && state !== 'auth_error')) continue;
      const camera = this.#cameras.byId.get(id);
      if (camera) this.#cameras.byId.set(id, cameraObservation(camera, {
        state, lastFrameAt: update.lastFrameAt, observedAt: update.observedAt, lastHealthAt: update.lastHealthAt,
        healthIssue: update.healthIssue,
        cloudInferenceActive: update.cloudInferenceActive ?? update.cloudFallbackActive,
      }, 'camera_state'));
    }
    const now = new Date().toISOString();
    for (const update of rows(body.lights)) {
      if (!scoped(update)) return;
      const {id, reportedState} = update;
      if (typeof id !== 'string' || (reportedState !== 'on' && reportedState !== 'off' &&
          reportedState !== 'unknown' && reportedState !== 'unavailable')) continue;
      const light = this.#lights.byId.get(id);
      if (light) this.#lights.byId.set(id, lightObservation(light, {
        ...update,
        connected: update.connected === undefined ? reportedState !== 'unavailable' : update.connected === true,
        observedAt: update.observedAt ?? now,
      }));
    }
    for (const update of rows(body.occupancy)) {
      if (!scoped(update)) return;
      const {sectionId, count, kind, confidence} = update;
      if (typeof sectionId !== 'string' || !sectionId || typeof count !== 'number' ||
          !Number.isSafeInteger(count) || count < 0 || (kind !== 'indoor' && kind !== 'outdoor_property') ||
          (confidence !== 'confirmed' && confidence !== 'uncertain')) continue;
      if (!this.#sections.byId.has(sectionId) && !this.#accepts('sections', sectionId)) continue;
      this.#sections.byId.set(sectionId, {
        sectionId, homeId: this.#homeId, name: typeof update.name === 'string' ? update.name : sectionId,
        kind, classification: kind, count, confidence,
        ...occupancyDetails(update, count, confidence === 'confirmed', this.#sections.byId.get(sectionId)),
        updatedAt: timestamp(update.updatedAt) ?? now,
      });
    }
    return this.catalog();
  }

  replace(snapshot: Observation): Catalog {
    if (snapshot.homeId !== undefined && snapshot.homeId !== this.#homeId) {
      throw new Error('Snapshot is scoped to a different home.');
    }
    // Omitted inventories are legacy partial snapshots. Explicit arrays replace
    // the runtime observations, while authored metadata survives for matching IDs.
    const inventory = (entries: unknown, kind: string) => {
      if (!Array.isArray(entries)) return;
      const seen = new Set<string>();
      for (const entry of entries) {
        const id = this.observe(kind, entry);
        if (!id || seen.has(id)) throw new Error('Invalid or duplicate snapshot row.');
        seen.add(id);
      }
      return seen;
    };
    const cameras = inventory(snapshot.cameras, 'camera_state');
    const lights = inventory(snapshot.lights, 'light_runtime');
    const sections = inventory(snapshot.occupancy, 'section_occupancy');
    const zones = inventory(snapshot.zones, 'zone_runtime');
    if (sections) for (const id of this.#sections.byId.keys()) if (!sections.has(id)) this.#sections.byId.delete(id);
    if (zones) for (const id of this.#zones.byId.keys()) if (!zones.has(id)) this.#zones.byId.delete(id);
    if (cameras) for (const [id, camera] of this.#cameras.byId) {
      if (!cameras.has(id)) this.#cameras.byId.set(id, {...camera, state: 'offline',
        calibrated: false, eyeCalibrated: false, reprojectionError: null, cloudInferenceActive: null, healthIssue: null});
    }
    if (lights) for (const [id, light] of this.#lights.byId) {
      if (!lights.has(id)) this.#lights.byId.set(id, {...light, connected: false, reportedState: 'unknown'});
    }
    return this.catalog();
  }

  catalog(): Catalog {
    return {
      cameras: this.#cameras.rows(),
      lights: this.#lights.rows(),
      occupancy: this.#sections.rows(),
      zones: this.#zones.rows(),
    };
  }
}
