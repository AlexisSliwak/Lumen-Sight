import {createHash} from 'node:crypto';
import {ActivationReadinessError, LightTopologyError, type EdgeRuntime} from '../runtime.js';
import {toWire} from '../generated/wire.js';
import {autoReturns, isOverrideUntil} from '../generated/light-overrides.js';
import {parseCalibrationOptions} from '../calibration-options.js';
import type {DiscoveredCamera, EdgeHome} from '../types.js';
import type {PreparedWorldActivation} from './active-world.js';
import {sanitizeCameraDiscoveries} from './camera-discovery.js';
import type {CloudLink} from './cloud.js';
import {IdempotencyConflictError, type EdgeStore} from './store.js';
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

interface PendingSnapshot {
  readonly timer: NodeJS.Timeout;
  uploadedWorld?: Pick<EdgeHome, 'worldRevision' | 'eventSequence'>;
}

export class EdgeCommandRouter {
  readonly #cloud: CloudLink;
  readonly #snapshotPending = new Map<string, PendingSnapshot>();
  readonly #snapshotDirty = new Set<string>();
  readonly #snapshotTimedOut = new Set<string>();
  readonly #runtime: EdgeRuntime;
  readonly #store: EdgeStore;
  readonly #worldCache: WorldCache | undefined;
  readonly #onWorldInstalled:
    | ((homeId: string, path: string) => Promise<PreparedWorldActivation | void>)
    | undefined;
  readonly #discoverCameras: () => Promise<readonly DiscoveredCamera[]>;

  constructor(
    cloud: CloudLink,
    runtime: EdgeRuntime,
    store: EdgeStore,
    options: {
      readonly worldCache?: WorldCache;
      readonly onWorldInstalled?: (homeId: string, path: string) => Promise<PreparedWorldActivation | void>;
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
      if (this.#runtime.authorityReleased || !message.homes?.length ||
          message.homes.some(home => !this.#runtime.acceptsHome(home.home_id))) return;
      this.#runtime.setActiveLease(true);
      for (const home of message.homes ?? []) {
        const local = this.#store.home(home.home_id);
        if (!local || local.eventSequence + 1 < home.expected_sequence) continue;
        if (local.eventSequence + 1 > home.expected_sequence ||
            (!this.#snapshotPending.has(local.id) && this.#store.worldSnapshotPending(local.id, local.worldRevision))) {
          void this.#sendSnapshot(home.home_id);
        }
      }
    });
    // An internet outage must not disable deterministic property-local
    // lighting. The cached lease remains valid until an explicit revocation.
    cloud.on('lease-revoked', (homeId?: string) => {
      if (!homeId || this.#runtime.acceptsHome(homeId)) this.#runtime.releaseAuthority();
    });
    cloud.on('resync-required', (homeId: string) => {
      void this.#sendSnapshot(homeId);
    });
    cloud.on('runtime-snapshot-ack', (homeId: string, sequence: number) => {
      const pending = this.#snapshotPending.get(homeId);
      if (!pending) return;
      const uploaded = pending.uploadedWorld;
      if (uploaded && (!Number.isSafeInteger(sequence) || sequence < uploaded.eventSequence)) return;
      clearTimeout(pending.timer);
      this.#snapshotPending.delete(homeId);
      if (uploaded) {
        try {
          if (sequence === uploaded.eventSequence) {
            // Receipts only identify a cursor. After a timeout an older send
            // can ACK this same cursor, so retain the retry for a new socket.
            if (!this.#snapshotTimedOut.has(homeId)) {
              this.#store.acknowledgeWorldSnapshot(homeId, uploaded.worldRevision);
            }
          } else {
            // Newer events can overtake a chunked snapshot. The coordinator
            // then returns its newer cursor without applying the snapshot.
            const current = this.#store.home(homeId);
            if (current?.worldRevision === uploaded.worldRevision && current.eventSequence >= sequence) {
              this.#snapshotDirty.add(homeId);
            }
          }
        } catch {
          this.#cloud.emit('diagnostic', 'Unable to record the world snapshot receipt. It will retry on reconnect.');
        }
      }
      if (this.#snapshotDirty.delete(homeId)) void this.#sendSnapshot(homeId);
    });
    cloud.on('disconnected', () => {
      for (const {timer} of this.#snapshotPending.values()) clearTimeout(timer);
      this.#snapshotPending.clear();
      this.#snapshotDirty.clear();
      this.#snapshotTimedOut.clear();
    });
    cloud.on('command', (message: CommandEnvelope) => {
      void this.#command(message).catch(() =>
        this.#cloud.emit('diagnostic', 'Unable to persist the command receipt.'));
    });
  }

  async #sendSnapshot(homeId: string): Promise<void> {
    if (this.#runtime.authorityReleased || !this.#runtime.acceptsHome(homeId)) return;
    if (this.#snapshotPending.has(homeId)) {
      this.#snapshotDirty.add(homeId);
      return;
    }
    // Leave room for the receiver's 30 s reassembly window. Coalesce any
    // newer state while one snapshot is in flight, including until its ACK.
    const timer = setTimeout(() => {
      this.#snapshotPending.delete(homeId);
      this.#snapshotTimedOut.add(homeId);
      if (this.#snapshotDirty.delete(homeId)) void this.#sendSnapshot(homeId);
    }, 31_000);
    timer.unref();
    const pending: PendingSnapshot = {timer};
    this.#snapshotPending.set(homeId, pending);
    try {
      const snapshot = this.#runtime.snapshot(homeId);
      // An older send may carry the same sequence and revision but predate
      // publication. Only a send started after the upload can satisfy it.
      if (snapshot.home.worldRevision > 0 && this.#store.worldSnapshotPending(homeId, snapshot.home.worldRevision)) {
        pending.uploadedWorld = snapshot.home;
      }
      await this.#cloud.sendRuntimeSnapshot(snapshot);
    } catch {
      if (this.#snapshotPending.get(homeId) !== pending) return;
      clearTimeout(timer);
      this.#snapshotPending.delete(homeId);
      this.#snapshotDirty.delete(homeId);
      this.#cloud.emit('diagnostic', 'Runtime snapshot resync failed. It will retry on reconnect.');
    }
  }

  async #command(envelope: CommandEnvelope): Promise<void> {
    const payload = envelope.command.payload ?? {};
    let response: Record<string, unknown>;
    const action = envelope.command.action;
    try {
      if (this.#runtime.authorityReleased || !this.#runtime.acceptsHome(envelope.home_id)) {
        throw new Error('This edge no longer serves the property.');
      }
      if (!Number.isSafeInteger(envelope.expected_config_revision) || envelope.expected_config_revision < 0) {
        throw new Error('Invalid configuration revision.');
      }
      const value = await this.#dispatch(envelope, payload);
      const home = this.#store.home(envelope.home_id);
      const result = commandReceipt(action, value);
      const revision = 'configRevision' in result && typeof result.configRevision === 'number'
        ? result.configRevision
        : configActions.has(action) ? envelope.expected_config_revision + 1 : home?.configRevision ?? 0;
      response = {ok: true, result: toWire(result), config_revision: revision, event_sequence: home?.eventSequence ?? 0};
    } catch (error) {
      const home = this.#store.home(envelope.home_id);
      if (action === 'camera.calibrate' && home?.configRevision === envelope.expected_config_revision &&
          !this.#runtime.authorityReleased && this.#runtime.acceptsHome(envelope.home_id)) {
        this.#store.markRejectedCalibration(home.id, home.configRevision, envelope.idempotency_key);
      }
      response = {
        ok: false,
        error: {code: errorCode(error), message: publicError(error)},
        config_revision: home?.configRevision ?? 0,
        event_sequence: home?.eventSequence ?? 0,
      };
    }
    // A failed transport cannot turn a committed device operation into a rejection.
    try {
      await this.#cloud.sendControl({
        type: 'command_result',
        home_id: envelope.home_id,
        idempotency_key: envelope.idempotency_key,
        ...response,
      });
      if (response.ok && action === 'home.sync') void this.#sendSnapshot(envelope.home_id);
    } catch {
      this.#cloud.emit('diagnostic', 'Command receipt delivery failed. The command can be replayed.');
    }
  }

  /** Check after receipt lookup so an exact retry can replay across a world update. */
  async #withReviewedWorld<T>(homeId: string, expected: unknown, apply: () => Promise<T>): Promise<T> {
    if (expected === undefined) return await apply();
    const authority = this.#runtime.authorityGeneration;
    return await this.#store.serializeWorldMutation(homeId, async () => {
      if (authority !== this.#runtime.authorityGeneration || this.#runtime.authorityReleased) {
        throw new Error('Edge authority changed during world review.');
      }
      if (!Number.isSafeInteger(expected) || expected !== this.#store.home(homeId)?.worldRevision) {
        throw new ReviewConflictError('The installed world changed. Review the property again.');
      }
      return await apply();
    });
  }

  async #dispatch(
    envelope: CommandEnvelope,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const homeId = envelope.home_id;
    const key = envelope.idempotency_key;
    const revision = envelope.expected_config_revision;
    switch (envelope.command.action) {
    case 'config.reconcile': {
      const target = numberValue(payload, 'config_revision');
      const rejected = stringValue(payload, 'rejected_command_key');
      const digest = createHash('sha256').update(rejected).digest('hex');
      if (payload.reason !== 'calibration_rejected' || key !== `config-reconcile:${digest}` ||
          !Number.isSafeInteger(target) || target !== revision + 1) {
        throw new Error('Invalid reconciliation request.');
      }
      return await this.#store.runCommand(key, homeId, ['config.reconcile', revision, payload],
        async record => this.#store.transaction(() => {
          this.#store.reconcileRejectedCalibration(homeId, revision, rejected);
          const receipt = {configRevision: target};
          record(receipt);
          return receipt;
        }));
    }
    case 'home.sync': {
      const authorityGeneration = this.#runtime.authorityGeneration;
      return await this.#store.runCommand<EdgeHome>(key, homeId, ['home.sync', revision, payload], async record =>
        this.#store.serializeWorldMutation(homeId, async () => {
        if (authorityGeneration !== this.#runtime.authorityGeneration) {
          throw new Error('Edge authority changed before home synchronization could start.');
        }
        const incomingHome = payload.home ? objectValue(payload.home) : undefined;
        if (incomingHome?.id !== undefined && incomingHome.id !== homeId) {
          throw new Error('The synchronization payload names a different property.');
        }
        const localHome = this.#store.home(homeId);
        const incomingWorldRevision = numberValue(incomingHome ?? payload, 'world_revision');
        const configRevision = incomingHome ? numberValue(incomingHome, 'config_revision') : revision;
        if (![configRevision, incomingWorldRevision].every(value => Number.isSafeInteger(value) && value >= 0)) {
          throw new Error('Invalid synchronization revisions.');
        }
        const preserveLocalConfig = localHome !== undefined && configRevision < localHome.configRevision;
        const summary = preserveLocalConfig ? undefined : incomingHome;
        const preserveLocalWorld = localHome !== undefined &&
          incomingWorldRevision < localHome.worldRevision;
        const digest = optionalStringValue(payload, 'snapshot_digest') ??
          optionalStringValue(payload, 'snapshotDigest');
        if (preserveLocalConfig && incomingWorldRevision <= localHome.worldRevision) {
          // The same world revision can still supply its first verified bundle.
          if (preserveLocalWorld || !digest || this.#store.worldDigest(homeId)) return localHome;
        }
        const synchronizedLifecycle = summary
          ? enumValue(summary, 'lifecycle', [
              'draft', 'shadow', 'active', 'degraded',
            ])
          : undefined;
        if (preserveLocalWorld && synchronizedLifecycle === 'active' && localHome.lifecycle !== 'active') {
          throw new ReviewConflictError('The installed world changed. Review the property again.');
        }
        let activation: PreparedWorldActivation | void = undefined;
        let home: EdgeHome | undefined;
        try {
          if (digest && !preserveLocalWorld) {
            if (!this.#worldCache || !this.#onWorldInstalled) {
              throw new Error('Edge world snapshot cache is not configured.');
            }
            const path = await this.#worldCache.install(homeId, digest);
            activation = await this.#onWorldInstalled(homeId, path);
          }
          const publishCatalog = !preserveLocalConfig && Array.isArray(payload.cameras) && Array.isArray(payload.lights)
            ? await this.#runtime.prepareCatalogSync(homeId,
              payload.cameras.map(objectValue), payload.lights.map(objectValue))
            : undefined;
          this.#store.transaction(() => {
            const current = this.#store.home(homeId);
            if (authorityGeneration !== this.#runtime.authorityGeneration) {
              throw new Error('Edge authority changed while home synchronization was prepared.');
            }
            if (current?.configRevision !== localHome?.configRevision ||
                current?.worldRevision !== localHome?.worldRevision ||
                current?.lifecycle !== localHome?.lifecycle) {
              throw new Error('Configuration revision conflict during home synchronization.');
            }
            home = summary
            ? this.#runtime.syncHome({
                id: homeId,
                name: stringValue(summary, 'name'),
                // Active is re-applied only after the catalog and checksummed
                // world below have passed the edge's own readiness gate.
                lifecycle:
                  synchronizedLifecycle === 'active'
                    ? 'shadow'
                    : synchronizedLifecycle!,
                worldRevision: preserveLocalWorld ? localHome.worldRevision : incomingWorldRevision,
                configRevision,
                eventSequence: current?.eventSequence ?? 0,
              })
            : this.#runtime.syncWorldRevision(
                homeId,
                preserveLocalWorld ? localHome.worldRevision : incomingWorldRevision,
              );
            publishCatalog?.();
            if (activation?.configuration) this.#store.pruneWorldRuntime(homeId,
              activation.configuration.zones.map((zone) => zone.id),
              activation.configuration.sections.map((section) => section.id));
            if (digest && !preserveLocalWorld) {
              this.#store.setWorldDigest(homeId, digest);
            }
            if (synchronizedLifecycle === 'active') {
              if (!localHome || (localHome.lifecycle !== 'shadow' && localHome.lifecycle !== 'active')) {
                throw new Error('Shadow review is required.');
              }
              home = this.#runtime.setLifecycle(homeId, 'active', undefined, activation?.configuration);
            } else if (!summary && activation) {
              this.#runtime.assertWorldPublication(homeId, activation.configuration);
            }
            record(home);
          });
        } catch (error) {
          await activation?.rollback();
          throw error;
        }
        if (!home) throw new Error('Home synchronization did not commit.');
        this.#runtime.homeSynchronized(homeId);
        await activation?.commit();
        return home;
      }));
    }
    case 'camera.connect':
      throw new LocalPairingRequiredError(
        'Camera credentials must be entered against the local edge; cloud camera connection cannot carry them.',
      );
    case 'camera.discover':
      return await this.#store.runCommand(key, homeId,
        ['camera.discover', revision, payload], async () => {
          if (this.#runtime.homeStatus(homeId).home.configRevision !== revision) {
            throw new Error('Configuration revision conflict.');
          }
          return {cameras: sanitizeCameraDiscoveries(await this.#discoverCameras())};
        });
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
          ...(point.world_y === undefined ? {} : {worldY: numberValue(point, 'world_y')}),
          worldZ: numberValue(point, 'world_z'),
        };
      });
      const forward = arrayValue(payload, 'forward_world');
      const [x, y, z] = forward;
      if (forward.length !== 3 || typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' ||
          ![x, y, z].every(Number.isFinite)) {
        throw new Error('forward_world must contain three finite numbers.');
      }
      return await this.#runtime.calibrateCamera(
        homeId,
        stringValue(payload, 'camera_id'),
        correspondences,
        numberValue(payload, 'floor_y'),
        [x, y, z],
        key,
        revision,
        parseCalibrationOptions(payload),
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
    case 'light.wall_switch':
      return await this.#runtime.updateLight(homeId, stringValue(payload, 'light_id'),
        {wallSwitchReturn: enumValue(payload, 'wall_switch_return', autoReturns)}, key, revision);
    case 'light.resume_all': {
      const overrides = arrayValue(payload, 'overrides').map(value => {
        const item = objectValue(value);
        return {id: stringValue(item, 'id'),
          mode: enumValue(item, 'mode', ['forced_on', 'forced_off', 'external_override']),
          ...(item.previous_override_id != null && {previousOverrideId: stringValue(item, 'previous_override_id')}),
          ...(item.override_id !== undefined && {overrideId: stringValue(item, 'override_id')})};
      });
      return await this.#runtime.resumeOverrides(homeId, overrides, key, revision);
    }
    case 'light.hold': {
      const until = payload.override_until;
      if (!isOverrideUntil(until)) throw new Error('A valid end to the hold is required.');
      return await this.#runtime.setManualMode(homeId, stringValue(payload, 'light_id'),
        enumValue(payload, 'mode', ['forced_on', 'forced_off']), key,
        {...modeIdentities(payload), overrideId: stringValue(payload, 'override_id'), overrideUntil: until});
    }
    case 'light.mode':
      return await this.#runtime.setManualMode(
        homeId,
        stringValue(payload, 'light_id'),
        enumValue(payload, 'mode', ['auto', 'forced_on', 'forced_off']),
        key,
        modeIdentities(payload),
      );
    case 'occupancy.reconcile':
      return await this.#store.runCommand(key, homeId,
        ['occupancy.reconcile', revision, payload], () =>
          this.#withReviewedWorld(homeId, payload.expected_world_revision, async () => {
            const sectionId = stringValue(payload, 'section_id');
            const count = numberValue(payload, 'count');
            if (!Number.isSafeInteger(count) || count < 0) {
              throw new Error('count must be a non-negative integer.');
            }
            const expected = payload.expected_count;
            if (expected !== undefined && (!Number.isSafeInteger(expected) ||
                expected !== this.#store.sectionOccupancy(homeId, sectionId)?.count)) {
              throw new ReviewConflictError('The section count changed. Review the count again.');
            }
            await this.#runtime.reconcileOccupancy(homeId, sectionId, count);
            return {reconciled: true, sectionId, count};
          }));
    case 'lifecycle.set': {
      const acknowledged = payload.acknowledged_local_pause_revision;
      if (acknowledged !== undefined && (typeof acknowledged !== 'number' ||
          !Number.isSafeInteger(acknowledged) || acknowledged <= 0)) {
        throw new Error('Invalid local pause acknowledgement.');
      }
      return await this.#store.runCommand<EdgeHome>(key, homeId, ['lifecycle.set', revision, payload],
        record => this.#withReviewedWorld(homeId, payload.expected_world_revision,
          async () => this.#runtime.setLifecycle(
            homeId,
            enumValue(payload, 'lifecycle', ['draft', 'shadow', 'active', 'degraded']),
            revision,
            undefined,
            {origin: 'coordinator', record,
              ...(acknowledged === undefined ? {} : {acknowledgedLocalPauseRevision: acknowledged})},
          )));
    }
    default:
      throw new Error(`Unsupported edge command: ${envelope.command.action}`);
    }
  }
}

function modeIdentities(payload: Record<string, unknown>) {
  if (payload.override_id === undefined && payload.previous_override_id === undefined) return undefined;
  return {
    ...(payload.override_id !== undefined && {overrideId: stringValue(payload, 'override_id')}),
    ...(payload.previous_override_id !== undefined && {previousOverrideId:
      payload.previous_override_id === null ? null : stringValue(payload, 'previous_override_id')}),
  };
}

const configActions = new Set([
  'light.wall_switch',
  'camera.calibrate', 'camera.cloud_inference', 'camera.remove', 'light.add', 'light.classify', 'light.assign',
]);

/** Project both newly completed and replayed local records at the trust boundary. */
function commandReceipt(action: string, value: unknown): Record<string, unknown> {
  if (action === 'light.add' || action === 'light.assign' || action === 'light.classify' ||
      action === 'light.mode' || action === 'light.hold' || action === 'light.wall_switch' ||
      action === 'light.resume_all' || action === 'occupancy.reconcile') return {completed: true};
  const result = objectValue(value);
  switch (action) {
  case 'camera.discover': return {cameras: result.cameras};
  case 'camera.remove': return {removed: booleanValue(result, 'removed')};
  case 'camera.calibrate': return {
    calibrated: booleanValue(result, 'calibrated'),
    ...(typeof result.eyeCalibrated === 'boolean' ? {eyeCalibrated: result.eyeCalibrated} : {}),
    ...(typeof result.reprojectionErrorPixels === 'number'
      ? {reprojectionError: result.reprojectionErrorPixels} : {}),
  };
  case 'camera.cloud_inference': return {enabled: booleanValue(result, 'cloudFallbackAllowed')};
  case 'config.reconcile': return {configRevision: numberValue(result, 'configRevision')};
  case 'home.sync':
  case 'lifecycle.set': return {
    lifecycle: enumValue(result, 'lifecycle', ['draft', 'shadow', 'active', 'degraded']),
    configRevision: numberValue(result, 'configRevision'),
  };
  default: throw new Error('No public receipt is defined for this command.');
  }
}

function publicError(error: unknown): string {
  if (error instanceof ReviewConflictError) return error.message;
  if (error instanceof ActivationReadinessError || error instanceof LightTopologyError ||
      error instanceof IdempotencyConflictError || error instanceof LocalPairingRequiredError) return error.message;
  if (errorCode(error) === 'revision_conflict') return 'Configuration revision conflict.';
  return 'The property edge could not apply the command.';
}

class LocalPairingRequiredError extends Error {}
class ReviewConflictError extends Error {}

function errorCode(error: unknown): string {
  if (error instanceof ReviewConflictError) return 'revision_conflict';
  if (error instanceof IdempotencyConflictError) return 'idempotency_conflict';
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
