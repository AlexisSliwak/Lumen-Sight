import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import WebSocket, {WebSocketServer} from 'ws';
import {EdgeRuntime} from '../runtime.js';
import {CloudLink} from '../services/cloud.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';
import {EdgeEnvelope} from '../generated/lumen_v2.js';

for (const transport of ['json', 'protobuf']) {
test(`a compacted idle outbox recovers quiet state and drains through ${transport}`, {timeout: 30000}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-outbox-recovery-'));
  const store = new EdgeStore(join(directory, 'db'));
  const server = new WebSocketServer({port: 0});
  if (transport === 'json') t.mock.getter(WebSocket.prototype, 'protocol', () => '');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const cloud = new CloudLink(store, {endpoint: `ws://127.0.0.1:${address.port}`, edgeId: 'edge', sessionToken: 'synthetic'});
  const runtime = new EdgeRuntime({edgeId: 'edge', store, cloud,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  new EdgeCommandRouter(cloud, runtime, store);
  let lastSequence = 1;
  let snapshotCount = 0;
  let gapRequested = false;
  const drained = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  // Unblock the pending wait on test timeout so its finally can close the socket and store.
  const abort = () => failed.reject(t.signal.reason);
  t.signal.addEventListener('abort', abort, {once: true});
  const quiet = {homeId: 'home', sectionId: 'quiet', name: 'Quiet', count: 1,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 1};
  try {
    runtime.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow'});
    runtime.checkpointOccupancy(quiet);
    const oldId = store.pendingEvents().at(-1)?.id;
    assert.ok(oldId);
    store.transaction(() => {
      for (let index = 0; index < 5000; index++) runtime.checkpointOccupancy({...quiet,
        sectionId: 'busy', lastEvidenceMonotonicMs: index + 2});
    });
    store.acknowledgeEvents([1]);
    const snapshotSequence = store.home('home')?.eventSequence;
    assert.ok(snapshotSequence);
    assert.equal(store.pendingEvents(6000).length, 4096);
    const acknowledge = store.acknowledgeEvents.bind(store);
    t.mock.method(store, 'acknowledgeEvents', (ids: readonly number[]) => {
      acknowledge(ids);
      if (store.pendingEvents().length !== 0) return;
      if (lastSequence === snapshotSequence) drained.resolve();
      if (lastSequence === snapshotSequence + 1) resumed.resolve();
    });
    server.on('connection', (socket) => {
      const send = (payload: NonNullable<EdgeEnvelope['payload']>, json: unknown): void => {
        socket.send(transport === 'json' ? JSON.stringify(json) : EdgeEnvelope.encode({
          homeId: 'home', edgeId: 'edge', sequence: 0, idempotencyKey: '', outboxId: 0, payload,
        }).finish());
      };
      socket.on('message', (bytes, binary) => {
        try {
          assert.equal(binary, transport === 'protobuf');
          const buffer = Array.isArray(bytes) ? Buffer.concat(bytes) : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
          const message = binary ? decodeMessage(buffer) : record(JSON.parse(bytes.toString()));
          if (message.type === 'hello') return;
          if (message.type === 'runtime_snapshot') {
            snapshotCount++;
            assert.equal(message.event_sequence, snapshotSequence);
            const occupancy = record(message.snapshot).occupancy;
            assert.ok(Array.isArray(occupancy));
            const restored = occupancy.map(record).find((value) => value.sectionId === 'quiet');
            assert.ok(restored);
            assert.deepEqual([restored.sectionId, restored.count, restored.lastEvidenceMonotonicMs], ['quiet', 1, 1]);
            lastSequence = snapshotSequence;
            send({$case: 'runtimeSnapshotAck', value: {homeId: 'home', eventSequence: lastSequence}},
              {type: 'runtime_snapshot_ack', home_id: 'home', event_sequence: lastSequence});
          } else if (message.type === 'runtime_events') {
            const acknowledged: number[] = [];
            assert.ok(Array.isArray(message.events));
            for (const event of message.events.map(record)) {
              assert.equal(typeof event.event_sequence, 'number');
              assert.equal(typeof event.outbox_id, 'number');
              if (typeof event.event_sequence !== 'number' || typeof event.outbox_id !== 'number') throw new Error('Invalid wire event');
              if (event.event_sequence > lastSequence + 1) {
                if (!gapRequested) send({$case: 'resyncRequired', value: {homeId: 'home', expectedSequence: lastSequence + 1,
                  worldRevision: 0, configRevision: 0, reason: 'event_sequence_gap'}},
                {type: 'resync_required', home_id: 'home', expected_sequence: lastSequence + 1});
                gapRequested = true;
                return;
              }
              lastSequence = Math.max(lastSequence, event.event_sequence);
              acknowledged.push(event.outbox_id);
            }
            send({$case: 'outboxAck', value: {outboxIds: acknowledged}}, {type: 'outbox_ack', outbox_ids: acknowledged});
          }
        } catch (error) {failed.reject(error);}
      });
    });
    const snapshotAck = once(cloud, 'runtime-snapshot-ack');
    cloud.start();
    await Promise.race([drained.promise, failed.promise]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.pendingEvents().length, 0, 'snapshot ACK must restart delivery without a new camera frame');
    assert.equal(snapshotCount, 1);
    assert.deepEqual(await snapshotAck, ['home', snapshotSequence]);
    runtime.checkpointOccupancy({...quiet, lastEvidenceMonotonicMs: 6000});
    store.acknowledgeEvents([oldId]);
    assert.equal(store.pendingEvents().length, 1, 'delayed ACK cannot delete a newer observation');
    await Promise.race([resumed.promise, failed.promise]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.pendingEvents().length, 0);
  } finally {
    t.signal.removeEventListener('abort', abort);
    runtime.stop();
    cloud.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid wire record');
  return Object.fromEntries(Object.entries(value));
}

function decodeMessage(bytes: Uint8Array): Record<string, unknown> {
  const envelope = EdgeEnvelope.decode(bytes);
  const payload = envelope.payload;
  if (payload?.$case === 'hello') return {type: 'hello'};
  if (payload?.$case === 'runtimeSnapshot') return {type: 'runtime_snapshot',
    event_sequence: envelope.sequence, snapshot: {occupancy: payload.value.occupancy}};
  if (payload?.$case === 'runtimeEvent') return {type: 'runtime_events',
    events: [{event_sequence: envelope.sequence, outbox_id: envelope.outboxId}]};
  throw new Error('Unexpected edge wire payload');
}
