import {sourceFingerprint} from '../services/camera-source.js';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {materializeActiveWorld, prepareActiveWorld} from '../services/active-world.js';
import type {CloudLink} from '../services/cloud.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';
import type {WorldCache} from '../services/world-cache.js';
import type {ActiveWorldConfiguration} from '../services/world-configuration.js';

class FakeCloud extends EventEmitter {
  notifyOutbox(): void {}
  stop(): void {}

  async sendControl(message: unknown): Promise<void> {
    this.emit('control', message);
  }

  async sendRuntimeSnapshot(): Promise<void> {}
}

test('a failed background snapshot send is contained and reconnect can retry', async () => {
  const cloud = new FakeCloud();
  const snapshot = {home: {id: 'home-1'}};
  const runtime = {snapshot: () => snapshot, setActiveLease: () => {}, acceptsHome: () => true} as unknown as EdgeRuntime;
  const store = {home: () => ({eventSequence: 2})} as unknown as EdgeStore;
  let calls = 0;
  cloud.sendRuntimeSnapshot = async () => {
    calls += 1;
    if (calls === 1) throw new Error('Socket closed during send');
  };
  new EdgeCommandRouter(cloud as unknown as CloudLink, runtime, store);
  const diagnostic = once(cloud, 'diagnostic');
  cloud.emit('resync-required', 'home-1');
  assert.match(String((await diagnostic)[0]), /resync failed/u);
  cloud.emit('edge-ready', {homes: [{home_id: 'home-1', expected_sequence: 1}]});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
});

for (const acknowledged of [false, true]) {
  test(`cloud reconnect preserves a newer local world (outbox acknowledged=${acknowledged})`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-edge-offline-world-'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
      secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 12).toString('base64'))});
    runtime.upsertHome({id: 'home-1', name: 'Local', worldRevision: 2});
    store.setWorldDigest('home-1', '2'.repeat(64));
    store.enqueueWorldCommit({homeId: 'home-1', baseRevision: 1, worldRevision: 2,
      archivePath: join(directory, 'world-2.tar')});
    if (acknowledged) store.acknowledgeWorldCommit(store.pendingWorldCommits('home-1')[0]!.id);
    const cloud = new FakeCloud();
    new EdgeCommandRouter(cloud as unknown as CloudLink, runtime, store);
    try {
      const result = once(cloud, 'control');
      cloud.emit('command', {
        type: 'command', home_id: 'home-1', idempotency_key: 'offline-home-sync-001', expected_config_revision: 0,
        command: {action: 'home.sync', payload: {
          home: {name: 'Cloud name', lifecycle: 'draft', world_revision: 1, config_revision: 1, event_sequence: 0},
          snapshot_digest: '1'.repeat(64), cameras: [], lights: [],
        }},
      });
      const [response] = await result as [{ok: boolean}];
      assert.equal(response.ok, true);
      assert.equal(store.home('home-1')?.worldRevision, 2);
      assert.equal(store.home('home-1')?.name, 'Cloud name');
      assert.equal(store.worldDigest('home-1'), '2'.repeat(64));
      const checkpoint = store.homeCatalogCheckpoint('home-1');
      const replay = once(cloud, 'control');
      cloud.emit('command', {
        type: 'command', home_id: 'home-1', idempotency_key: 'stale-home-sync-001', expected_config_revision: 0,
        command: {action: 'home.sync', payload: {
          home: {name: 'Outdated', lifecycle: 'shadow', world_revision: 2, config_revision: 0, event_sequence: 10},
          cameras: [{id: 'obsolete-camera', name: 'Old'}], lights: [],
        }},
      });
      const [stale] = await replay as [{ok: boolean}];
      assert.equal(stale.ok, true);
      assert.deepEqual(store.homeCatalogCheckpoint('home-1'), checkpoint);
    } finally {
      runtime.stop();
      store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

for (const [full, localWorldRevision] of [[false, 7], [true, 7], [true, 8]] as const) {
  test(`world revision 8 with stale configuration preserves the catalog (full=${full}, local world=${localWorldRevision})`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-sync-independent-'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const runtime = new EdgeRuntime({edgeId: 'edge', store,
      secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 3).toString('base64'))});
    const cloud = new FakeCloud();
    const digest = '8'.repeat(64);
    try {
      runtime.upsertHome({id: 'home', name: 'Current', lifecycle: 'shadow', worldRevision: localWorldRevision, configRevision: 5});
      const seq = store.home('home')!.eventSequence;
      let committed = false;
      new EdgeCommandRouter(cloud as unknown as CloudLink, runtime, store, {
        worldCache: {install: async (_home: string, requested: string) => {
          assert.equal(requested, digest);
          return directory;
        }} as unknown as WorldCache,
        onWorldInstalled: async () => ({rollback: async () => assert.fail('unexpected rollback'),
          commit: async () => { committed = true; }}),
      });
      const response = once(cloud, 'control');
      cloud.emit('command', {home_id: 'home', expected_config_revision: 2, idempotency_key: 'mixed-sync',
        command: {action: 'home.sync', payload: {
          ...(full ? {home: {world_revision: 8, name: 'Old', lifecycle: 'active', config_revision: 2, event_sequence: 21}}
            : {world_revision: 8}),
          snapshot_digest: digest, cameras: [{id: 'obsolete-camera', name: 'Old'}], lights: [],
        }}});
      assert.equal((await response)[0].ok, true);
      assert.equal(committed, true);
      assert.equal(store.worldDigest('home'), digest);
      assert.deepEqual(store.cameras('home'), []);
      assert.deepEqual(store.home('home'), {id: 'home', name: 'Current', lifecycle: 'shadow',
        worldRevision: 8, configRevision: 5, eventSequence: seq});
    } finally {
      runtime.stop();
      store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

for (const failureStage of ['digest', 'readiness', 'credential', 'lifecycle_write', 'prune'] as const) {
  test(`cloud world sync rolls back ${failureStage} failures and permits a complete retry`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-edge-sync-atomic-'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const cloud = new FakeCloud();
    const publishedLifecycleCounts: number[] = [];
    cloud.notifyOutbox = () => {
      publishedLifecycleCounts.push(store.pendingEvents().filter((event) => event.kind === 'home_lifecycle').length);
    };
    const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 12).toString('base64'));
    const runtime = new EdgeRuntime({edgeId: 'edge-1', store, cloud: cloud as unknown as CloudLink, secrets});
    try {
      const bind = () => secrets.set('paired-secret', JSON.stringify({stream_uri: 'rtsp://camera.invalid/live'}));
      await bind();
      runtime.upsertHome({id: 'home-1', name: 'Original', lifecycle: 'shadow', worldRevision: 2, configRevision: 1});
      runtime.setActiveLease(true);
      store.setWorldDigest('home-1', '2'.repeat(64));
      store.upsertCamera({homeId: 'home-1', id: 'camera-1', name: 'Original camera', sourceKind: 'rtsp',
        sourceAddress: '', secretRef: 'paired-secret', state: 'online', calibrated: true, calibrationId: 'test-fit',
        cloudFallbackAllowed: false, cloudFallbackActive: false, sampleFps: 5, observedAt: 0});
      const camera = store.camera('home-1', 'camera-1');
      assert.ok(camera);
      store.upsertCalibration('home-1', 'camera-1', {
        calibrationId: 'test-fit', sourceFingerprint: sourceFingerprint(camera),
        homographyImageToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        homographyWorldToImage: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        floorY: 0, forwardWorld: [0, 0, 1], rightWorld: [1, 0, 0], reprojectionErrorPixels: 0,
      });
      store.upsertLight({homeId: 'home-1', id: 'old-light', name: 'Original light', entityId: 'light.old',
        zoneIds: [], outside: false, allowInferredOccupancy: false, managed: false,
        desiredOn: false, reportedState: 'off', overrideMode: 'auto', connected: true,
        lastReason: 'none', observedAt: 0});
      const validConfiguration: ActiveWorldConfiguration = {
        schemaVersion: 3, propertyBoundaryConfirmed: true,
        sections: [], portals: [], zones: [], fixtures: [],
        cameras: [{id: 'camera-1', sourceBindingId: 'camera-1', calibration: 'calibrated'}],
      };
      // The readiness case must reject the candidate despite a valid old world;
      // the other retries must accept it despite an unconfirmed old boundary.
      runtime.setWorldConfiguration('home-1', {...validConfiguration,
        propertyBoundaryConfirmed: failureStage === 'readiness'});
      const previousCatalog = store.homeCatalogCheckpoint('home-1');
      const previousEvents = store.pendingEvents();
      const source = join(directory, 'original');
      const candidate = join(directory, 'candidate');
      mkdirSync(source);
      mkdirSync(candidate);
      writeFileSync(join(source, 'marker'), 'original');
      writeFileSync(join(candidate, 'marker'), 'candidate');
      const active = await materializeActiveWorld(directory, 'home-1', source);
      let serving = 'original';
      let failing = true;
      store.upsertZone({homeId: 'home-1', id: 'obsolete', active: true, transition: 'on', reasons: []});
      const prune = store.pruneWorldRuntime.bind(store);
      store.pruneWorldRuntime = (...args) => {
        prune(...args);
        if (failing && failureStage === 'prune') throw new Error('Synthetic prune write failure');
      };
      const setWorldDigest = store.setWorldDigest.bind(store);
      store.setWorldDigest = (homeId, digest) => {
        setWorldDigest(homeId, digest);
        if (failing && failureStage === 'digest') throw new Error('Synthetic digest write failure');
      };
      const setLifecycle = runtime.setLifecycle.bind(runtime);
      runtime.setLifecycle = (...args) => {
        const home = setLifecycle(...args);
        if (failing && failureStage === 'lifecycle_write') throw new Error('Synthetic lifecycle write failure');
        return home;
      };
      new EdgeCommandRouter(cloud as unknown as CloudLink, runtime, store, {
        worldCache: {install: async () => candidate} as unknown as WorldCache,
        onWorldInstalled: async (homeId, path) => {
          const prepared = await prepareActiveWorld(directory, homeId, path);
          if (failing && failureStage === 'credential') await secrets.remove('paired-secret');
          const configuration = {...validConfiguration,
            propertyBoundaryConfirmed: !(failing && failureStage === 'readiness')};
          return {
            configuration,
            rollback: () => prepared.rollback(),
            commit: async () => {
              assert.equal(store.home(homeId)?.worldRevision, 3);
              assert.equal(store.home(homeId)?.lifecycle, 'active');
              assert.equal(store.worldDigest(homeId), '3'.repeat(64));
              serving = 'candidate';
              runtime.setWorldConfiguration(homeId, configuration);
              await prepared.commit();
            },
          };
        },
      });
      const command = {
        type: 'command', home_id: 'home-1', idempotency_key: 'atomic-home-sync-001', expected_config_revision: 1,
        command: {action: 'home.sync', payload: {
          home: {name: 'Candidate', lifecycle: 'active', world_revision: 3, config_revision: 2, event_sequence: 10},
          snapshot_digest: '3'.repeat(64),
          cameras: [{id: 'camera-1', name: 'Candidate camera', source_kind: 'rtsp', calibrated: true}], lights: [],
        }},
      };
      const failure = once(cloud, 'control');
      cloud.emit('command', command);
      const [rejected] = await failure as [{ok: boolean; error: {message: string}}];
      assert.equal(rejected.ok, false);
      assert.match(rejected.error.message, failureStage === 'readiness'
        ? /property_boundary_unconfirmed/u : failureStage === 'credential'
          ? /camera_credentials_unavailable/u : /^The property edge could not apply the command[.]$/u);
      assert.doesNotMatch(JSON.stringify(rejected), /Synthetic/u, 'adapter details stay local');
      assert.equal(serving, 'original');
      assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
      assert.deepEqual(store.homeCatalogCheckpoint('home-1'), previousCatalog);
      assert.equal(store.worldDigest('home-1'), '2'.repeat(64));
      assert.equal(store.zones('home-1').length, 1);
      assert.deepEqual(store.pendingEvents(), previousEvents);
      assert.equal(publishedLifecycleCounts.some((count) => count > 0), false);

      failing = false;
      if (failureStage === 'credential') await bind();
      const retry = once(cloud, 'control');
      cloud.emit('command', command);
      const [accepted] = await retry as [{ok: boolean}];
      assert.equal(accepted.ok, true);
      assert.deepEqual(store.zones('home-1'), []);
      assert.equal(serving, 'candidate');
      assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'candidate');
      assert.equal(store.home('home-1')?.worldRevision, 3);
      assert.equal(store.home('home-1')?.configRevision, 2);
      assert.equal(store.home('home-1')?.eventSequence, 2,
        'the edge owns its event sequence even when the coordinator summary is ahead');
      assert.equal(store.home('home-1')?.lifecycle, 'active');
      assert.equal(store.worldDigest('home-1'), '3'.repeat(64));
      assert.equal(store.pendingEvents().filter((event) => event.kind === 'home_lifecycle').length, 1);
    } finally {
      runtime.stop();
      store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

test('failed cloud world activation restores the prior home catalog and revisions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-edge-world-rollback-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 12).toString('base64'))});
  runtime.upsertHome({id: 'home-1', name: 'Local', worldRevision: 2});
  const prior = store.home('home-1');
  store.setWorldDigest('home-1', '2'.repeat(64));
  store.upsertCamera({homeId: 'home-1', id: 'camera-1', name: 'Camera', sourceKind: 'rtsp',
    sourceAddress: '', secretRef: 'camera-secret', state: 'online', calibrated: false,
    cloudFallbackAllowed: false, cloudFallbackActive: false, sampleFps: 5, observedAt: 0});
  const priorCameras = store.cameras('home-1');
  const cloud = new FakeCloud();
  new EdgeCommandRouter(cloud as unknown as CloudLink, runtime, store, {
    worldCache: {install: async () => directory} as unknown as WorldCache,
    onWorldInstalled: async () => { throw new Error('Synthetic invalid candidate'); },
  });
  try {
    const result = once(cloud, 'control');
    cloud.emit('command', {
      type: 'command', home_id: 'home-1', idempotency_key: 'failed-home-sync-001', expected_config_revision: 0,
      command: {action: 'home.sync', payload: {
        home: {name: 'Changed', lifecycle: 'shadow', world_revision: 3, config_revision: 2, event_sequence: 10},
        snapshot_digest: '3'.repeat(64), cameras: [], lights: [],
      }},
    });
    const [response] = await result as [{ok: boolean}];
    assert.equal(response.ok, false);
    assert.deepEqual(store.home('home-1'), prior);
    assert.deepEqual(store.cameras('home-1'), priorCameras);
    assert.equal(store.worldDigest('home-1'), '2'.repeat(64));
  } finally {
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('cloud camera discovery executes locally and returns only opaque sanitized records', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-edge-discovery-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 11).toString('base64'),
  );
  const runtime = new EdgeRuntime({
    edgeId: 'edge-discovery',
    store,
    secrets,
  });
  runtime.upsertHome({
    id: 'home-discovery',
    name: 'Discovery Home',
    configRevision: 4,
  });
  const cloud = new FakeCloud();
  let discoveryCalls = 0;
  new EdgeCommandRouter(
    cloud as unknown as CloudLink,
    runtime,
    store,
    {
      discoverCameras: async () => {
        discoveryCalls += 1;
        return [{
          endpointReference: 'urn:uuid:private-camera-identity',
          xaddrs: [
            'http://operator:camera-secret@192.168.20.41/onvif/device_service',
          ],
          scopes: [
            'onvif://www.onvif.org/name/Back_Patio',
            'onvif://www.onvif.org/manufacturer/Example_Camera_Co',
            'onvif://www.onvif.org/hardware/Cam_2000',
            'onvif://www.onvif.org/Profile/Streaming',
          ],
        }];
      },
    },
  );
  const command = {
    type: 'command',
    home_id: 'home-discovery',
    idempotency_key: 'camera-discovery-command-001',
    expected_config_revision: 4,
    command: {action: 'camera.discover', payload: {}},
  };
  try {
    const firstResultPromise = once(cloud, 'control');
    cloud.emit('command', command);
    const [firstResult] = await firstResultPromise as [Record<string, unknown>];
    assert.equal(firstResult.type, 'command_result');
    assert.equal(firstResult.ok, true);
    assert.equal(discoveryCalls, 1);
    const serialized = JSON.stringify(firstResult);
    assert.equal(serialized.includes('192.168.20.41'), false);
    assert.equal(serialized.includes('operator'), false);
    assert.equal(serialized.includes('camera-secret'), false);
    assert.equal(serialized.includes('private-camera-identity'), false);
    assert.deepEqual(firstResult.result, {
      cameras: [{
        discovery_id:
          'onvif-0db342e3fd2cb95b6abe156d3f91a426',
        name: 'Back_Patio',
        manufacturer: 'Example_Camera_Co',
        model: 'Cam_2000',
        profiles: ['S'],
        host_hint: 'device-0db342e3fd2c',
      }],
    });
    const cached = store.commandResult('camera-discovery-command-001');
    assert.ok(cached);
    assert.equal(cached.includes('192.168.20.41'), false);
    assert.equal(cached.includes('camera-secret'), false);

    const replayPromise = once(cloud, 'control');
    cloud.emit('command', command);
    await replayPromise;
    assert.equal(discoveryCalls, 1);
  } finally {
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('an active home sync cannot bypass edge-derived activation readiness', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-edge-sync-gate-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 12).toString('base64'),
  );
  const runtime = new EdgeRuntime({
    edgeId: 'edge-sync-gate',
    store,
    secrets,
  });
  runtime.upsertHome({
    id: 'home-sync-gate',
    name: 'Sync Gate',
    lifecycle: 'shadow',
  });
  runtime.setActiveLease(true);
  const cloud = new FakeCloud();
  new EdgeCommandRouter(
    cloud as unknown as CloudLink,
    runtime,
    store,
  );
  try {
    const resultPromise = once(cloud, 'control');
    cloud.emit('command', {
      type: 'command',
      home_id: 'home-sync-gate',
      idempotency_key: 'active-home-sync-command-001',
      expected_config_revision: 0,
      command: {
        action: 'home.sync',
        payload: {
          home: {
            id: 'home-sync-gate',
            name: 'Sync Gate',
            lifecycle: 'active',
            world_revision: 0,
            config_revision: 1,
            event_sequence: 0,
          },
          cameras: [],
          lights: [],
        },
      },
    });
    const [result] = await resultPromise as [Record<string, unknown>];
    assert.equal(result.type, 'command_result');
    assert.equal(result.ok, false);
    assert.match(
      JSON.stringify(result),
      /schema_v3_world_required/iu,
    );
    assert.equal(
      runtime.snapshot('home-sync-gate').home.lifecycle,
      'shadow',
    );
  } finally {
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
