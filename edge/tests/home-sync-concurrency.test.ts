import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime, type HomeAssistantPort} from '../runtime.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import type {CloudLink} from '../services/cloud.js';
import {EdgeStore} from '../services/store.js';
import {SecretStore} from '../services/secret-store.js';
import type {WorldCache} from '../services/world-cache.js';

class FakeCloud extends EventEmitter {
  stop(): void {}
  async sendControl(message: unknown): Promise<void> { this.emit('control', message); }
}
function fixture(homeAssistant?: HomeAssistantPort, existing = true) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-sync-concurrency-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const runtime = new EdgeRuntime({edgeId: 'edge', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 9).toString('base64')),
    ...(homeAssistant ? {homeAssistant} : {})});
  const cloud = new FakeCloud();
  if (existing) {
    runtime.upsertHome({id: 'home', name: 'Original', lifecycle: 'shadow'});
    store.upsertCamera({homeId: 'home', id: 'camera', name: 'Camera', sourceKind: 'rtsp',
      sourceAddress: '', secretRef: 'local-secret', state: 'offline', calibrated: false,
      cloudFallbackAllowed: false, cloudFallbackActive: false, sampleFps: 5, observedAt: 0});
  }
  return {store, runtime, cloud, close: () => {
    runtime.stop(); store.close(); rmSync(directory, {recursive: true, force: true});
  }};
}
function command() {
  return {home_id: 'home', idempotency_key: 'home-sync-concurrent-001', expected_config_revision: 0,
    command: {action: 'home.sync', payload: {
      home: {name: 'Candidate', lifecycle: 'shadow', world_revision: 1, config_revision: 2, event_sequence: 0},
      snapshot_digest: '1'.repeat(64),
      cameras: [{id: 'camera', name: 'Candidate camera', source_kind: 'rtsp'}], lights: [],
    }}};
}
async function result(cloud: FakeCloud): Promise<{ok: boolean; error?: {message: string}}> {
  const [value] = await once(cloud, 'control') as [{ok: boolean; error?: {message: string}}];
  return value;
}
for (const allowed of [false, true]) {
  for (const failure of ['download', 'activation', 'stale-success'] as const) {
    test(`home sync ${failure} preserves concurrent consent=${allowed} and its receipt`, async () => {
      const f = fixture();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let rolledBack = 0;
      let committed = 0;
      new EdgeCommandRouter(f.cloud as unknown as CloudLink, f.runtime, f.store, {
        worldCache: {install: async () => {
          entered.resolve(); await resume.promise;
          if (failure === 'download') throw new Error('Synthetic download failure');
          return 'candidate';
        }} as unknown as WorldCache,
        onWorldInstalled: async () => {
          if (failure === 'activation') throw new Error('Synthetic activation failure');
          return {commit: async () => { committed++; }, rollback: async () => { rolledBack++; }};
        },
      });
      try {
        const camera = f.store.camera('home', 'camera');
        assert.ok(camera);
        f.store.upsertCamera({...camera, cloudFallbackAllowed: !allowed});
        const response = result(f.cloud); f.cloud.emit('command', command());
        await entered.promise;
        const acknowledged = await f.runtime.setCameraCloudFallback('home', 'camera', allowed, 'concurrent-consent-001', 0);
        const checkpoint = f.store.homeCatalogCheckpoint('home');
        const events = f.store.pendingEvents();
        resume.resolve();
        assert.equal((await response).ok, false);
        assert.deepEqual(f.store.homeCatalogCheckpoint('home'), checkpoint);
        assert.deepEqual(f.store.pendingEvents(), events);
        assert.deepEqual(await f.runtime.setCameraCloudFallback('home', 'camera', allowed, 'concurrent-consent-001', 0), acknowledged);
        assert.equal(f.store.camera('home', 'camera')?.cloudFallbackAllowed, allowed);
        assert.equal(committed, 0);
        assert.equal(rolledBack, failure === 'stale-success' ? 1 : 0);
      } finally { f.close(); }
    });
  }
}
for (const interruption of ['lease', 'stop', 'new-home', 'world', 'lifecycle'] as const) {
  test(`home sync rejects a changed ${interruption} during preparation`, async () => {
    const f = fixture(undefined, interruption !== 'new-home');
    f.runtime.setActiveLease(true);
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    let rolledBack = false;
    new EdgeCommandRouter(f.cloud as unknown as CloudLink, f.runtime, f.store, {
      worldCache: {install: async () => { entered.resolve(); await resume.promise; return 'candidate'; }} as unknown as WorldCache,
      onWorldInstalled: async () => ({commit: async () => assert.fail('stale candidate committed'),
        rollback: async () => { rolledBack = true; }}),
    });
    try {
      const response = result(f.cloud); f.cloud.emit('command', command()); await entered.promise;
      if (interruption === 'lease') { f.runtime.setActiveLease(false); f.runtime.setActiveLease(true); }
      else if (interruption === 'stop') f.runtime.stop();
      else if (interruption === 'new-home') f.runtime.upsertHome({id: 'home', name: 'Concurrent'});
      else if (interruption === 'world') f.runtime.syncWorldRevision('home', 2);
      else f.runtime.setLifecycle('home', 'draft');
      const checkpoint = f.store.homeCatalogCheckpoint('home'); resume.resolve();
      assert.equal((await response).ok, false);
      assert.deepEqual(f.store.homeCatalogCheckpoint('home'), checkpoint);
      assert.equal(rolledBack, true);
    } finally { f.close(); }
  });
}

test('home sync publishes a new home only after candidate preparation', async () => {
  const f = fixture(undefined, false);
  new EdgeCommandRouter(f.cloud as unknown as CloudLink, f.runtime, f.store, {
    worldCache: {install: async () => 'candidate'} as unknown as WorldCache,
    onWorldInstalled: async () => {
      assert.equal(f.store.home('home'), undefined);
      return {rollback: async () => assert.fail('unexpected rollback'), commit: async () => {
        assert.equal(f.store.home('home')?.worldRevision, 1);
      }};
    },
  });
  try {
    const response = result(f.cloud); f.cloud.emit('command', command());
    assert.equal((await response).ok, true);
    assert.equal(f.store.camera('home', 'camera')?.name, 'Candidate camera');
  } finally { f.close(); }
});

for (const missingFromSnapshot of [false, true]) {
test(`successful sync retains concurrent telemetry and manual mode (missing snapshot=${missingFromSnapshot})`, async () => {
  const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
  class Ha extends EventEmitter implements HomeAssistantPort {
    connected = true;
    disconnect(): void {}
    async setLight(): Promise<void> {}
    async lightCandidates() {
      entered.resolve(); await resume.promise;
      return missingFromSnapshot ? [] : [{entityId: 'light.one', name: 'One', reportedState: 'off' as const, connected: true, observedAt: 1}];
    }
  }
  const f = fixture(new Ha());
  f.store.upsertLight({homeId: 'home', id: 'fixture', entityId: 'light.one', name: 'One', zoneIds: [],
    outside: false, allowInferredOccupancy: false, managed: false, desiredOn: false,
    reportedState: 'off', overrideMode: 'auto', connected: true, lastReason: 'initial', observedAt: 0});
  new EdgeCommandRouter(f.cloud as unknown as CloudLink, f.runtime, f.store, {
    worldCache: {install: async () => 'candidate'} as unknown as WorldCache,
    onWorldInstalled: async () => {},
  });
  try {
    const request = command();
    const response = result(f.cloud);
    f.cloud.emit('command', {...request, command: {...request.command, payload: {...request.command.payload,
      lights: [{id: 'fixture', entity_id: 'light.one'}]}}});
    await entered.promise;
    await f.runtime.updateCameraState('home', 'camera', 'auth_error',
      {diagnostic: 'credential rejected', healthIssue: 'authentication_failed'});
    await f.runtime.setManualMode('home', 'fixture', 'forced_on', 'manual-concurrent-001');
    await f.runtime.observeLightState({entityId: 'light.one', name: 'One', reportedState: 'on', connected: true, observedAt: Date.now()});
    const sequence = f.store.home('home')?.eventSequence;
    resume.resolve(); assert.equal((await response).ok, true);
    assert.equal(f.store.camera('home', 'camera')?.state, 'auth_error');
    assert.equal(f.store.camera('home', 'camera')?.healthIssue, 'authentication_failed');
    assert.equal(f.store.light('home', 'fixture')?.overrideMode, 'forced_on');
    assert.equal(f.store.light('home', 'fixture')?.reportedState, 'on');
    assert.equal(f.store.home('home')?.eventSequence, sequence);
  } finally { f.close(); }
});

}
