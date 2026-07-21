import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import type {CloudLink} from '../services/cloud.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

class FakeCloud extends EventEmitter {
  async sendControl(message: unknown): Promise<void> {
    this.emit('control', message);
  }

  async sendRuntimeSnapshot(): Promise<void> {}
}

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
