import {sourceFingerprint} from '../services/camera-source.js';
import {solvePlanarCalibration} from '../services/calibration.js';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import type {HomeAssistantPort} from '../runtime.js';
import {EdgeRuntime} from '../runtime.js';
import type {HaLightState} from '../services/home-assistant.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

class FakeHomeAssistant extends EventEmitter implements HomeAssistantPort {
  connected = true;
  readonly commands: Array<{entityId: string; on: boolean}> = [];
  readonly candidates: HaLightState[] = [
    {
      entityId: 'light.kitchen',
      name: 'Kitchen',
      reportedState: 'off',
      connected: true,
      observedAt: 10,
    },
    {
      entityId: 'light.backyard',
      name: 'Backyard',
      reportedState: 'off',
      connected: true,
      observedAt: 10,
    },
  ];

  disconnect(): void {
    this.connected = false;
  }

  async lightCandidates(): Promise<readonly HaLightState[]> {
    return this.candidates;
  }

  async setLight(entityId: string, on: boolean): Promise<void> {
    this.commands.push({entityId, on});
  }
}

test('zone demand preserves duplicate transitions while unchanged frames avoid database writes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-zone-demand-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'));
  const runtime = new EdgeRuntime({edgeId: 'edge-1', store, secrets});
  try {
    runtime.upsertHome({id: 'home-1', name: 'House', lifecycle: 'shadow'});
    const off = {zoneId: 'zone-1', active: false, reason: 'none' as const};
    const on = {zoneId: 'zone-1', active: true, reason: 'direct_visibility' as const};
    await runtime.applyZoneDemand('home-1', [off]);
    const writes = t.mock.method(store, 'upsertZone');
    const eventCount = store.pendingEvents().length;
    await runtime.applyZoneDemand('home-1', [off, off]);
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(store.pendingEvents().length, eventCount);
    await runtime.applyZoneDemand('home-1', [on, on, off]);
    assert.equal(writes.mock.callCount(), 2);
    assert.deepEqual(store.pendingEvents().slice(eventCount).map((event) => JSON.parse(event.payload).active), [true, false]);
    assert.equal(store.zones('home-1')[0]?.active, false);
    await runtime.applyZoneDemand('home-1', [{...off, transition: 'pending_off'}]);
    assert.equal(store.zones('home-1')[0]?.transition, 'pending_off');
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('occupancy checkpoints isolate equal section IDs by home and preserve changed evidence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-section-checkpoint-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  try {
    for (const id of ['home-1', 'home-2']) runtime.upsertHome({id, name: id});
    const first = {homeId: 'home-1', sectionId: 'section', name: 'Room', count: 1,
      confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 5};
    const second = {...first, homeId: 'home-2', count: 2};
    runtime.checkpointOccupancy(first);
    runtime.checkpointOccupancy(second);
    const count = store.pendingEvents().length;
    runtime.checkpointOccupancy(first);
    assert.equal(store.pendingEvents().length, count);
    const updated = {...first, lastEvidenceMonotonicMs: 6};
    runtime.checkpointOccupancy(updated);
    assert.deepEqual(store.sectionOccupancy('home-1', 'section'), updated);
    assert.deepEqual(store.sectionOccupancy('home-2', 'section'), second);
    assert.equal(store.sectionOccupancy('home-1', 'missing'), undefined);
    assert.equal(store.pendingEvents().length, count + 1);
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('lights are explicit, initially unmanaged, and outside inference is opt-in', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-runtime-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 7).toString('base64'),
  );
  const homeAssistant = new FakeHomeAssistant();
  const runtime = new EdgeRuntime({
    edgeId: 'edge-1',
    store,
    secrets,
    homeAssistant,
  });
  try {
    runtime.upsertHome({
      id: 'home-1',
      name: 'House',
      lifecycle: 'shadow',
    });
    const added = await runtime.addLights(
      'home-1',
      [
        {entityId: 'light.kitchen'},
        {entityId: 'light.backyard'},
      ],
      'add-lights-0001',
      0,
    );
    assert.equal(added.every((light) => !light.managed), true);
    assert.equal(homeAssistant.commands.length, 0);
    const kitchen = added.find((light) => light.entityId === 'light.kitchen');
    const backyard = added.find((light) => light.entityId === 'light.backyard');
    assert.ok(kitchen);
    assert.ok(backyard);
    runtime.setWorldConfiguration('home-1', {
      schemaVersion: 3,
      propertyBoundaryConfirmed: true,
      sections: [{
        id: 'section-main',
        coverage: 'covered',
        occupancyPolicy: 'direct_visibility_only',
        confirmed: true,
      }],
      portals: [],
      cameras: [{
        id: 'camera-1',
        sourceBindingId: 'camera-1',
        calibration: 'calibrated',
      }],
      zones: [{
        id: 'zone-blind',
        sectionId: 'section-main',
        confirmed: true,
        fixtureIds: [kitchen.id, backyard.id],
      }],
      fixtures: [
        {
          id: kitchen.id,
          entityBindingId: kitchen.entityId,
          location: 'indoor',
          managed: true,
          zoneIds: ['zone-blind'],
        },
        {
          id: backyard.id,
          entityBindingId: backyard.entityId,
          location: 'outdoor_property',
          managed: true,
          zoneIds: ['zone-blind'],
        },
      ],
    });
    store.upsertCamera({
      homeId: 'home-1',
      id: 'camera-1',
      name: 'Entry',
      sourceKind: 'rtsp',
      sourceAddress: 'rtsp://camera.invalid',
      secretRef: 'camera-secret',
      calibrationId: 'test-fit',
      state: 'online',
      calibrated: true,
      cloudFallbackAllowed: false,
      cloudFallbackActive: false,
      sampleFps: 5,
      observedAt: 10,
    });
    const source = store.camera('home-1', 'camera-1');
    assert.ok(source);
    await secrets.set(source.secretRef, JSON.stringify({stream_uri: source.sourceAddress}));
    store.upsertCalibration(source.homeId, source.id, {
      ...solvePlanarCalibration([
        {imageX: 0, imageY: 300, worldX: 0, worldZ: 0},
        {imageX: 100, imageY: 300, worldX: 1, worldZ: 0},
        {imageX: 0, imageY: 400, worldX: 0, worldZ: 1},
        {imageX: 100, imageY: 400, worldX: 1, worldZ: 1},
        {imageX: 0, imageY: 200, worldX: 0, worldY: 1, worldZ: 0},
        {imageX: 100, imageY: 200, worldX: 1, worldY: 1, worldZ: 0},
        {imageX: 100, imageY: 300, worldX: 1, worldY: 1, worldZ: 1},
      ], 0, [0, 0, 1]),
      calibrationId: 'test-fit', sourceFingerprint: sourceFingerprint(source),
    });
    runtime.setActiveLease(true);

    await assert.rejects(
      runtime.updateLight(
        'home-1',
        kitchen.id,
        {zoneIds: ['invented-zone'], managed: true},
        'assign-fake-zone-01',
        1,
      ),
      /authored_zone_missing/iu,
    );
    await runtime.updateLight(
      'home-1',
      kitchen.id,
      {zoneIds: ['zone-blind'], managed: true},
      'assign-light-001',
      1,
    );
    await runtime.updateLight(
      'home-1',
      backyard.id,
      {
        zoneIds: ['zone-blind'],
        outside: true,
        allowInferredOccupancy: false,
        managed: true,
      },
      'assign-light-002',
      2,
    );
    const activated = runtime.setLifecycle(
      'home-1',
      'active',
      3,
    );
    assert.equal(activated.configRevision, 4);
    assert.throws(
      () =>
        runtime.setLifecycle(
          'home-1',
          'shadow',
          3,
        ),
      /revision conflict/iu,
    );
    await runtime.applyZoneDemand('home-1', [{
      zoneId: 'zone-blind',
      active: true,
      reason: 'blind_occupancy',
      transition: 'turning_on',
    }]);
    assert.deepEqual(runtime.snapshot('home-1').zones, [{
      homeId: 'home-1',
      id: 'zone-blind',
      transition: 'turning_on',
      active: true,
      reasons: ['blind_occupancy'],
    }]);
    assert.deepEqual(homeAssistant.commands, [{
      entityId: 'light.kitchen',
      on: true,
    }]);
    assert.equal(
      runtime.snapshot('home-1').lights.find((light) => light.id === backyard.id)?.desiredOn,
      false,
    );

    await runtime.updateLight(
      'home-1',
      backyard.id,
      {outside: true, allowInferredOccupancy: true},
      'outside-optin-01',
      4,
    );
    await runtime.applyZoneDemand('home-1', [{
      zoneId: 'zone-blind',
      active: true,
      reason: 'blind_occupancy',
    }]);
    assert.deepEqual(homeAssistant.commands.at(-1), {
      entityId: 'light.backyard',
      on: true,
    });

    const restarted = new EdgeRuntime({
      edgeId: 'edge-1',
      store,
      secrets,
      homeAssistant,
    });
    assert.deepEqual(restarted.snapshot('home-1').zones, [{
      homeId: 'home-1',
      id: 'zone-blind',
      transition: 'on',
      active: true,
      reasons: ['blind_occupancy'],
    }]);
    const commandsBeforeRollback = homeAssistant.commands.length;
    restarted.setLifecycle('home-1', 'shadow', 5);
    await restarted.applyZoneDemand('home-1', [{
      zoneId: 'zone-blind',
      active: false,
      reason: 'none',
      transition: 'off',
    }]);
    assert.equal(
      homeAssistant.commands.length,
      commandsBeforeRollback,
      'shadow rollback must stop physical automation commands immediately',
    );
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('an active edge lease survives cloud loss and process restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-offline-lease-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 8).toString('base64'),
  );
  try {
    const first = new EdgeRuntime({edgeId: 'edge-1', store, secrets});
    first.upsertHome({id: 'home-1', name: 'House'});
    first.setActiveLease(true);
    assert.equal(store.activeLease(), true);

    const restarted = new EdgeRuntime({edgeId: 'edge-1', store, secrets});
    assert.equal(restarted.snapshot('home-1').activeLease, true);
    restarted.setActiveLease(false);
    assert.equal(store.activeLease(), false);
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('binding a private camera source does not invent a cloud config revision', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-camera-binding-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 9).toString('base64'),
  );
  try {
    const runtime = new EdgeRuntime({edgeId: 'edge-1', store, secrets});
    runtime.syncHome({
      id: 'home-1',
      name: 'House',
      lifecycle: 'draft',
      worldRevision: 2,
      configRevision: 7,
      eventSequence: 4,
    });
    const camera = await runtime.connectCamera(
      'home-1',
      {
        cameraId: 'camera.authored-backyard',
        name: 'Backyard',
        kind: 'rtsp',
        address: 'rtsps://camera.lan/low',
      },
      'bind-camera-0001',
      7,
    );
    assert.equal(camera.id, 'camera.authored-backyard');
    assert.equal(runtime.snapshot('home-1').home.configRevision, 7);
    assert.match(await secrets.get(camera.secretRef), /camera\.lan/);
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('catalog telemetry follows physical entity identity and authoritative discovery', async (t) => {
  for (const discovery of ['missing', 'failed', 'present'] as const) {
    for (const rebind of [false, true]) {
      await t.test(`${discovery}, rebind=${rebind}`, async () => {
        const directory = mkdtempSync(join(tmpdir(), 'lumen-catalog-telemetry-'));
        const store = new EdgeStore(join(directory, 'edge.sqlite'));
        const ha = new FakeHomeAssistant();
        const entityId = rebind ? 'light.new' : 'light.old';
        ha.lightCandidates = async () => {
          if (discovery === 'failed') throw new Error('Synthetic discovery outage');
          return discovery === 'present' ? [{entityId, name: 'Actual', reportedState: 'off', connected: true, observedAt: 40}] : [];
        };
        const runtime = new EdgeRuntime({edgeId: 'edge', store, homeAssistant: ha,
          secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
        try {
          runtime.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow'});
          store.upsertLight({homeId: 'home', id: 'fixture', entityId: 'light.old', name: 'Old',
            zoneIds: [], outside: false, allowInferredOccupancy: false, managed: true,
            desiredOn: true, reportedState: 'on', connected: true, observedAt: 1,
            overrideMode: 'forced_on', lastReason: 'manual_override'});
          await runtime.syncCatalog('home', [], [{id: 'fixture', entity_id: entityId, managed: true, reported_state: 'on'}]);
          const state = runtime.snapshot('home').lights[0];
          assert.equal(state?.reportedState, discovery === 'present' ? 'off' : discovery === 'missing' ? 'unavailable' : rebind ? 'unknown' : 'on');
          assert.equal(state?.connected, discovery === 'present' || (discovery === 'failed' && !rebind));
          assert.equal(state?.desiredOn, true);
          assert.equal(state?.overrideMode, 'forced_on');
          if (discovery === 'present') assert.equal(state?.observedAt, 40);
          else if (discovery === 'failed' && !rebind) assert.equal(state?.observedAt, 1);
          else assert.notEqual(state?.observedAt, 1);
        } finally {runtime.stop(); store.close(); rmSync(directory, {recursive: true, force: true});}
      });
    }
  }
});

test('committed world configuration prunes removed telemetry atomically within its home', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-prune-'));
  const path = join(directory, 'edge.sqlite');
  const store = new EdgeStore(path);
  const database = new DatabaseSync(path);
  const runtime = new EdgeRuntime({edgeId: 'edge', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  try {
    for (const homeId of ['home', 'other']) {
      runtime.upsertHome({id: homeId, name: homeId, lifecycle: 'shadow'});
      for (const id of ['keep', 'remove']) {
        store.upsertZone({homeId, id, active: true, transition: 'on', reasons: ['direct_visibility']});
        store.upsertOccupancy({homeId, sectionId: id, name: id, count: 1, confidence: 'confirmed', outdoor: false, lastEvidenceMonotonicMs: 1});
      }
    }
    store.pruneWorldRuntime('home', ['keep'], ['keep']);
    assert.deepEqual(store.zones('home').map((zone) => zone.id), ['keep']);
    assert.deepEqual(store.occupancy('home').map((section) => section.sectionId), ['keep']);
    await runtime.applyZoneDemand('home', []);
    assert.equal(store.zones('home')[0]?.active, true);
    database.exec("CREATE TRIGGER reject_prune BEFORE DELETE ON occupancy WHEN old.home_id='home' BEGIN SELECT RAISE(ABORT, 'synthetic prune failure'); END");
    assert.throws(() => store.pruneWorldRuntime('home', [], []), /synthetic prune failure/u);
    assert.equal(store.zones('home').length, 1);
    assert.equal(store.occupancy('home').length, 1);
    database.exec('DROP TRIGGER reject_prune');
    store.pruneWorldRuntime('home', [], []);
    assert.deepEqual(store.zones('home'), []);
    assert.deepEqual(store.occupancy('home'), []);
    assert.equal(store.zones('other').length, 2);
    assert.equal(store.occupancy('other').length, 2);
  } finally {runtime.stop(); database.close(); store.close(); rmSync(directory, {recursive: true, force: true});}
});

test('native occupancy frames retain ordered duplicate transitions and leave omitted sections alone', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-frame-occupancy-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  const runtime = new EdgeRuntime({edgeId: 'edge', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  const room = {homeId: 'home', sectionId: 'room', name: 'Room', count: 0,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 0};
  const omitted = {...room, sectionId: 'other', count: 3};
  const neighbor = {...room, homeId: 'neighbor', count: 4};
  for (const id of ['home', 'neighbor']) runtime.upsertHome({id, name: id});
  runtime.applyCoreFrame('home', [room, omitted], [], {});
  runtime.checkpointOccupancy(neighbor);
  const before = store.pendingEvents().length;
  const occupied = {...room, count: 1};
  runtime.applyCoreFrame('home', [room, occupied, occupied, room], [], {});
  assert.deepEqual(store.pendingEvents().slice(before).map(event => JSON.parse(event.payload)), [occupied, room]);
  assert.deepEqual(store.sectionOccupancy('home', 'room'), room);
  assert.deepEqual(store.sectionOccupancy('home', 'other'), omitted);
  assert.deepEqual(store.sectionOccupancy('neighbor', 'room'), neighbor);
});
