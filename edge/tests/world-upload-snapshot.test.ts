import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {CaptureSpool} from '../services/capture.js';
import {CloudLink} from '../services/cloud.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import {MappingReconstructionService} from '../services/reconstruction.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';
import type {RuntimeSnapshot} from '../types.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-snapshot-'));
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'captures'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 3).toString('base64'));
  const snapshots: RuntimeSnapshot[] = [];
  const uploads: string[] = [];
  const open = () => {
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const cloud = new CloudLink(store, {
      endpoint: 'wss://control.invalid/api/v2/events', edgeId: 'writer', sessionToken: 'synthetic',
    });
    t.mock.getter(cloud, 'connected', () => true);
    cloud.uploadWorld = async (_homeId, base, content, key) => {
      assert.ok(key);
      uploads.push(key);
      return {digest: createHash('sha256').update(content).digest('hex'), worldRevision: base + 1};
    };
    cloud.sendRuntimeSnapshot = async snapshot => { snapshots.push(snapshot); };
    const runtime = new EdgeRuntime({edgeId: 'writer', pairedHomeId: 'home', store, secrets, cloud});
    const service = new MappingReconstructionService({workingDirectory: directory,
      executable: 'must-not-run', store, captures, cloud});
    new EdgeCommandRouter(cloud, runtime, store);
    const close = () => {
      cloud.emit('disconnected');
      runtime.stop();
      store.close();
    };
    return {runtime, store, cloud, service, close};
  };
  let edge = open();
  t.after(() => {
    edge.close();
    captures.close();
    rmSync(directory, {recursive: true, force: true});
  });
  edge.runtime.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow', worldRevision: 7});
  edge.runtime.setActiveLease(true);
  const enqueue = (revision: number) => {
    const archivePath = join(directory, 'world-' + revision);
    writeFileSync(archivePath, 'world-' + revision);
    edge.store.enqueueWorldCommit({homeId: 'home', baseRevision: revision - 1,
      worldRevision: revision, archivePath});
    edge.runtime.syncWorldRevision('home', revision);
  };
  const frame = () => edge.runtime.applyCoreFrame('home', [{
    homeId: 'home', sectionId: 'new', name: 'New', count: 0, confidence: 'confirmed',
    outdoor: false, lastEvidenceMonotonicMs: 0,
  }], [{zoneId: 'new-zone', active: false, reason: 'none'}], {});
  const reconnect = () => {
    edge.cloud.emit('disconnected');
    const home = edge.runtime.snapshot('home').home;
    edge.cloud.emit('edge-ready', {homes: [{home_id: home.id, expected_sequence: home.eventSequence + 1,
      world_revision: home.worldRevision, config_revision: home.configRevision}]});
  };
  const restart = () => {
    edge.close();
    edge = open();
    return edge;
  };
  enqueue(8);
  frame();
  // The earlier world still on the coordinator can filter these exact IDs while acknowledging them.
  const events = edge.store.pendingEvents();
  assert.deepEqual(events.map(event => event.kind), ['home_updated', 'section_occupancy', 'zone_runtime']);
  edge.store.acknowledgeEvents(events.map(event => event.id));
  frame();
  assert.deepEqual(edge.store.pendingEvents(), []);
  return {...edge, snapshots, uploads, enqueue, restart, reconnect, frame};
}

test('upload resends quiet readings after a pre-publication snapshot without replaying events', async t => {
  const {cloud, store, service, snapshots, frame, reconnect} = fixture(t);
  cloud.emit('resync-required', 'home');
  assert.equal(snapshots.length, 1);
  await service.flushPending();
  assert.equal(snapshots.length, 1, 'only one snapshot may be in flight');
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  assert.equal(snapshots.length, 2, 'the first snapshot could have been filtered under world 7');
  assert.deepEqual(snapshots[1], snapshots[0]);
  assert.deepEqual(snapshots[1]?.occupancy.map(row => [row.sectionId, row.count]), [['new', 0]]);
  assert.deepEqual(snapshots[1]?.zones.map(row => [row.id, row.active]), [['new-zone', false]]);
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  frame();
  await service.flushPending();
  reconnect();
  assert.equal(snapshots.length, 2);
  assert.deepEqual(store.pendingEvents(), []);
  assert.equal(store.home('home')?.eventSequence, 3);
});

test('only the latest verified upload requests a fresh snapshot and a lost ACK survives restart', async t => {
  const {enqueue, cloud, service, snapshots, uploads, restart, reconnect} = fixture(t);
  enqueue(9);
  const upload = cloud.uploadWorld;
  cloud.uploadWorld = async (...args) => {
    const receipt = await upload(...args);
    return receipt.worldRevision === 9 ? {...receipt, digest: '0'.repeat(64)} : receipt;
  };
  await assert.rejects(service.flushPending(), /different world archive digest/u);
  assert.equal(snapshots.length, 0);
  const retry = restart();
  await retry.service.flushPending();
  assert.deepEqual(uploads, ['mapping-world-home-8', 'mapping-world-home-9', 'mapping-world-home-9']);
  assert.deepEqual(retry.store.pendingWorldCommits(), []);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.home.worldRevision, 9);
  const resumed = restart();
  reconnect();
  assert.equal(snapshots.length, 2, 'matching event cursors must not hide a lost snapshot');
  assert.deepEqual(snapshots[1], snapshots[0]);
  resumed.cloud.emit('runtime-snapshot-ack', 'home', 3);
  restart();
  reconnect();
  assert.equal(snapshots.length, 2);
  assert.equal(uploads.length, 3);
});

test('a late snapshot receipt cannot clear the next uploaded world when delivery fails', async t => {
  const {cloud, enqueue, service, reconnect, snapshots} = fixture(t);
  await service.flushPending();
  assert.equal(snapshots.length, 1);
  enqueue(9);
  await service.flushPending();
  const send = cloud.sendRuntimeSnapshot;
  cloud.sendRuntimeSnapshot = async () => { throw new Error('Interrupted snapshot'); };
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  await new Promise<void>(resolve => setImmediate(resolve));
  cloud.sendRuntimeSnapshot = send;
  reconnect();
  assert.deepEqual(snapshots.map(snapshot => snapshot.home.worldRevision), [8, 9]);
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  reconnect();
  assert.equal(snapshots.length, 2);
});

test('a failed local receipt write preserves the exact upload and reconnect retries a missed send', async t => {
  const {cloud, store, service, uploads, snapshots, reconnect} = fixture(t);
  const queued = store.pendingWorldCommits();
  const write = t.mock.method(store, 'markWorldSnapshotPending', () => { throw new Error('Write failed'); });
  await assert.rejects(service.flushPending(), /Write failed/u);
  assert.deepEqual(store.pendingWorldCommits(), queued);
  assert.equal(store.worldDigest('home'), undefined);
  assert.equal(snapshots.length, 0);
  write.mock.restore();
  const upload = cloud.uploadWorld;
  cloud.uploadWorld = async (...args) => {
    const receipt = await upload(...args);
    t.mock.getter(cloud, 'connected', () => false);
    cloud.emit('disconnected');
    return receipt;
  };
  await service.flushPending();
  assert.deepEqual(uploads, ['mapping-world-home-8', 'mapping-world-home-8']);
  assert.deepEqual(store.pendingWorldCommits(), []);
  assert.equal(snapshots.length, 0);
  t.mock.getter(cloud, 'connected', () => true);
  reconnect();
  assert.equal(snapshots.length, 1);
  cloud.emit('runtime-snapshot-ack', 'home', 2);
  reconnect();
  assert.equal(snapshots.length, 2, 'an older event cursor did not acknowledge this snapshot');
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  reconnect();
  assert.equal(snapshots.length, 2);
});

test('a newer event arriving ahead of a chunked snapshot triggers a fresh snapshot', async t => {
  const {cloud, runtime, service, snapshots, reconnect} = fixture(t);
  await service.flushPending();
  runtime.checkpointOccupancy({homeId: 'home', sectionId: 'busy', name: 'Busy', count: 1,
    confidence: 'confirmed', outdoor: false, lastEvidenceMonotonicMs: 7});
  cloud.emit('runtime-snapshot-ack', 'home', 4);
  assert.deepEqual(snapshots.map(snapshot => snapshot.home.eventSequence), [3, 4]);
  assert.deepEqual(snapshots[1]?.occupancy.map(row => [row.sectionId, row.count]), [['busy', 1], ['new', 0]]);
  cloud.emit('runtime-snapshot-ack', 'home', 4);
  reconnect();
  assert.equal(snapshots.length, 2);
});

test('a world upload waits for the in-flight snapshot reassembly deadline before retrying', async t => {
  const {cloud, service, snapshots, reconnect} = fixture(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  cloud.emit('resync-required', 'home');
  await service.flushPending();
  t.mock.timers.tick(30_999);
  assert.equal(snapshots.length, 1);
  t.mock.timers.tick(1);
  assert.equal(snapshots.length, 2);
  // The first ACK can still belong to the pre-upload send at this same cursor.
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  reconnect();
  assert.equal(snapshots.length, 3);
  cloud.emit('runtime-snapshot-ack', 'home', 3);
  reconnect();
  assert.equal(snapshots.length, 3);
});
