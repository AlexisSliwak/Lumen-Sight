import type {EdgeRuntime} from '../runtime.js';
import type {DiscoveredCamera} from '../types.js';
import {sanitizeCameraDiscoveries} from './camera-discovery.js';
import type {CloudLink} from './cloud.js';
import type {EdgeStore} from './store.js';
import type {WorldCache} from './world-cache.js';

interface EdgeReady {
  readonly type: 'edge_ready';
  readonly homes?: ReadonlyArray<{
    readonly home_id: string;
    readonly expected_sequence: number;
    readonly world_revision: number;
    readonly config_revision: number;
  }>;
}

interface CommandEnvelope {
  readonly type: 'command';
  readonly home_id: string;
  readonly idempotency_key: string;
  readonly expected_config_revision: number;
  readonly command: {
    readonly action: string;
    readonly payload?: Record<string, unknown>;
  };
}

export class EdgeCommandRouter {
  readonly #cloud: CloudLink;
  readonly #runtime: EdgeRuntime;
  readonly #store: EdgeStore;
  readonly #worldCache: WorldCache | undefined;
  readonly #onWorldInstalled:
    | ((homeId: string, path: string) => Promise<void>)
    | undefined;
  readonly #discoverCameras: () => Promise<readonly DiscoveredCamera[]>;

  constructor(
    cloud: CloudLink,
    runtime: EdgeRuntime,
    store: EdgeStore,
    options: {
      readonly worldCache?: WorldCache;
      readonly onWorldInstalled?: (homeId: string, path: string) => Promise<void>;
      readonly discoverCameras?: () => Promise<readonly DiscoveredCamera[]>;
    } = {},
  ) {
    this.#cloud = cloud;
    this.#runtime = runtime;
    this.#store = store;
    this.#worldCache = options.worldCache;
    this.#onWorldInstalled = options.onWorldInstalled;
    this.#discoverCameras =
      options.discoverCameras ?? (() => this.#runtime.discoverCameras());
    cloud.on('edge-ready', (message: EdgeReady) => {
      this.#runtime.setActiveLease(true);
      for (const home of message.homes ?? []) {
        const local = this.#store.home(home.home_id);
        if (local && local.eventSequence !== home.expected_sequence) {
          void this.#sendSnapshot(home.home_id);
        }
      }
    });
    // An internet outage must not disable deterministic property-local
    // lighting. The cached lease remains valid until an explicit revocation.
    cloud.on('lease-revoked', () => this.#runtime.setActiveLease(false));
    cloud.on('resync-required', (homeId: string) => {
      void this.#sendSnapshot(homeId);
    });
    cloud.on('command', (message: CommandEnvelope) => {
      void this.#command(message);
    });
  }

  async #sendSnapshot(homeId: string): Promise<void> {
    const snapshot = this.#runtime.snapshot(homeId);
    await this.#cloud.sendRuntimeSnapshot(snapshot);
  }

  async #command(envelope: CommandEnvelope): Promise<void> {
    const payload = envelope.command.payload ?? {};
    try {
      const cached = this.#store.commandResult(envelope.idempotency_key);
      const result = cached !== undefined
        ? JSON.parse(cached) as unknown
        : await this.#dispatch(envelope, payload);
      const home = this.#store.home(envelope.home_id);
      await this.#cloud.sendControl({
        type: 'command_result',
        home_id: envelope.home_id,
        idempotency_key: envelope.idempotency_key,
        ok: true,
        result: toWire(result),
        config_revision: home?.configRevision ?? 0,
        event_sequence: home?.eventSequence ?? 0,
      });
    } catch (error) {
      const home = this.#store.home(envelope.home_id);
      await this.#cloud.sendControl({
        type: 'command_result',
        home_id: envelope.home_id,
        idempotency_key: envelope.idempotency_key,
        ok: false,
        error: {
          code: errorCode(error),
          message: error instanceof Error ? error.message : 'Edge command failed.',
        },
        config_revision: home?.configRevision ?? 0,
        event_sequence: home?.eventSequence ?? 0,
      }).catch(() => undefined);
    }
  }

  async #dispatch(
    envelope: CommandEnvelope,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const homeId = envelope.home_id;
    const key = envelope.idempotency_key;
    const revision = envelope.expected_config_revision;
    switch (envelope.command.action) {
    case 'home.sync': {
      const summary = payload.home ? objectValue(payload.home) : undefined;
      const synchronizedLifecycle = summary
        ? enumValue(summary, 'lifecycle', [
            'draft', 'shadow', 'active', 'degraded',
          ])
        : undefined;
      let home = summary
        ? this.#runtime.syncHome({
            id: homeId,
            name: stringValue(summary, 'name'),
            // Active is re-applied only after the catalog and checksummed
            // world below have passed the edge's own readiness gate.
            lifecycle:
              synchronizedLifecycle === 'active'
                ? 'shadow'
                : synchronizedLifecycle!,
            worldRevision: numberValue(summary, 'world_revision'),
            configRevision: numberValue(summary, 'config_revision'),
            eventSequence: numberValue(summary, 'event_sequence'),
          })
        : this.#runtime.syncWorldRevision(
            homeId,
            numberValue(payload, 'world_revision'),
          );
      if (Array.isArray(payload.cameras) && Array.isArray(payload.lights)) {
        await this.#runtime.syncCatalog(
          homeId,
          payload.cameras.map(objectValue),
          payload.lights.map(objectValue),
        );
      }
      const digest =
        optionalStringValue(payload, 'snapshot_digest') ??
        optionalStringValue(payload, 'snapshotDigest');
      if (digest) {
        if (!this.#worldCache || !this.#onWorldInstalled) {
          throw new Error('Edge world snapshot cache is not configured.');
        }
        const path = await this.#worldCache.install(homeId, digest);
        await this.#onWorldInstalled(homeId, path);
        this.#store.setWorldDigest(homeId, digest);
      }
      if (synchronizedLifecycle === 'active') {
        home = this.#runtime.setLifecycle(homeId, 'active');
      }
      return home;
    }
    case 'camera.connect':
      throw new LocalPairingRequiredError(
        'Camera credentials must be entered against the local edge; cloud camera connection cannot carry them.',
      );
    case 'camera.discover': {
      if (this.#runtime.snapshot(homeId).home.configRevision !== revision) {
        throw new Error('Configuration revision conflict.');
      }
      const result = {
        cameras: sanitizeCameraDiscoveries(await this.#discoverCameras()),
      };
      this.#store.recordCommand(key, homeId, result);
      return result;
    }
    case 'camera.remove':
      return await this.#runtime.removeCamera(
        homeId,
        stringValue(payload, 'camera_id'),
        key,
        revision,
      );
    case 'camera.calibrate': {
      const correspondences = arrayValue(payload, 'correspondences').map((value) => {
        const point = objectValue(value);
        return {
          imageX: numberValue(point, 'image_x'),
          imageY: numberValue(point, 'image_y'),
          worldX: numberValue(point, 'world_x'),
          worldZ: numberValue(point, 'world_z'),
        };
      });
      const forward = arrayValue(payload, 'forward_world').map(Number);
      if (forward.length !== 3 || forward.some((value) => !Number.isFinite(value))) {
        throw new Error('forward_world must contain three finite numbers.');
      }
      return await this.#runtime.calibrateCamera(
        homeId,
        stringValue(payload, 'camera_id'),
        correspondences,
        numberValue(payload, 'floor_y'),
        [forward[0]!, forward[1]!, forward[2]!],
        key,
        revision,
      );
    }
    case 'camera.cloud_inference':
      return await this.#runtime.setCameraCloudFallback(
        homeId,
        stringValue(payload, 'camera_id'),
        booleanValue(payload, 'enabled'),
        key,
        revision,
      );
    case 'light.add':
      return await this.#runtime.addLights(
        homeId,
        (Array.isArray(payload.lights) ? payload.lights : [payload]).map((value) => {
          const light = objectValue(value);
          const name =
            optionalStringValue(light, 'display_name') ??
            optionalStringValue(light, 'name');
          const lightId = optionalStringValue(light, 'light_id');
          return {
            ...(lightId ? {lightId} : {}),
            entityId: stringValue(light, 'entity_id'),
            ...(name ? {name} : {}),
          };
        }),
        key,
        revision,
      );
    case 'light.assign':
      return await this.#runtime.updateLight(
        homeId,
        stringValue(payload, 'light_id'),
        {
          zoneIds: arrayValue(payload, 'zone_ids').map(String),
          ...(typeof payload.managed === 'boolean'
            ? {managed: payload.managed}
            : {}),
        },
        key,
        revision,
      );
    case 'light.classify':
      return await this.#runtime.updateLight(
        homeId,
        stringValue(payload, 'light_id'),
        {
          outside:
            stringValue(payload, 'classification') === 'outdoor_property',
          allowInferredOccupancy:
            booleanValue(payload, 'inferred_occupancy_eligible'),
        },
        key,
        revision,
      );
    case 'light.mode':
      return await this.#runtime.setManualMode(
        homeId,
        stringValue(payload, 'light_id'),
        enumValue(payload, 'mode', ['auto', 'forced_on', 'forced_off']),
        key,
      );
    case 'occupancy.reconcile': {
      const sectionId = stringValue(payload, 'section_id');
      const count = numberValue(payload, 'count');
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new Error('count must be a non-negative integer.');
      }
      await this.#runtime.reconcileOccupancy(homeId, sectionId, count);
      const result = {reconciled: true, sectionId, count};
      this.#store.recordCommand(key, homeId, result);
      return result;
    }
    case 'lifecycle.set': {
      if (this.#runtime.snapshot(homeId).home.configRevision !== revision) {
        throw new Error('Configuration revision conflict.');
      }
      const result = this.#runtime.setLifecycle(
        homeId,
        enumValue(payload, 'lifecycle', ['draft', 'shadow', 'active', 'degraded']),
        revision,
      );
      this.#store.recordCommand(key, homeId, result);
      return result;
    }
    default:
      throw new Error(`Unsupported edge command: ${envelope.command.action}`);
    }
  }
}

class LocalPairingRequiredError extends Error {}

function errorCode(error: unknown): string {
  if (error instanceof LocalPairingRequiredError) return 'local_pairing_required';
  if (error instanceof Error && /revision conflict/iu.test(error.message)) {
    return 'revision_conflict';
  }
  return 'edge_command_failed';
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected an object payload.');
  }
  return value as Record<string, unknown>;
}

function stringValue(value: Record<string, unknown>, key: string): string {
  const result = value[key];
  if (typeof result !== 'string' || result.length === 0) {
    throw new Error(`${key} is required.`);
  }
  return result;
}

function optionalStringValue(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const result = value[key];
  return typeof result === 'string' && result.length > 0 ? result : undefined;
}

function numberValue(value: Record<string, unknown>, key: string): number {
  const result = value[key];
  if (typeof result !== 'number' || !Number.isFinite(result)) {
    throw new Error(`${key} must be a finite number.`);
  }
  return result;
}

function booleanValue(value: Record<string, unknown>, key: string): boolean {
  const result = value[key];
  if (typeof result !== 'boolean') throw new Error(`${key} must be a boolean.`);
  return result;
}

function arrayValue(
  value: Record<string, unknown>,
  key: string,
): readonly unknown[] {
  const result = value[key];
  if (!Array.isArray(result)) throw new Error(`${key} must be an array.`);
  return result;
}

function enumValue<const T extends string>(
  value: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T {
  const result = stringValue(value, key);
  if (!allowed.includes(result as T)) throw new Error(`${key} is invalid.`);
  return result as T;
}

function snakeKey(value: string): string {
  return value.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
}

function toWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toWire);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [snakeKey(key), toWire(child)]),
    );
  }
  return value;
}
