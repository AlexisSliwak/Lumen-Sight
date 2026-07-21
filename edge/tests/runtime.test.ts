import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
      state: 'online',
      calibrated: true,
      cloudFallbackAllowed: false,
      cloudFallbackActive: false,
      sampleFps: 5,
      observedAt: 10,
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
