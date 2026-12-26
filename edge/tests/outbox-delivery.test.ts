import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import WebSocket, {WebSocketServer} from 'ws';
import {EdgeEnvelope} from '../generated/lumen_v2.js';
import {EdgeRuntime} from '../runtime.js';
import {CloudLink} from '../services/cloud.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'outbox did not reach the expected state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture(t: TestContext, transport: 'json' | 'protobuf', timeout = 1000, batchSize = 8) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-outbox-delivery-'));
  const store = new EdgeStore(join(directory, 'db'));
  for (const id of ['first', 'second']) store.upsertHome({id, name: id, lifecycle: 'shadow',
    worldRevision: 0, configRevision: 0, eventSequence: 0});
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  if (transport === 'json') t.mock.getter(WebSocket.prototype, 'protocol', () => '');
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const link = new CloudLink(store, {endpoint: `ws://127.0.0.1:${address.port}`,
    edgeId: 'edge', sessionToken: 'synthetic', outboxBatchSize: batchSize, outboxAckTimeoutMs: timeout});
  const received: number[] = [];
  let acknowledge = false;
  const ack = (socket: WebSocket, ids: number[]): void => {
    socket.send(transport === 'json' ? JSON.stringify({type: 'outbox_ack', outbox_ids: ids}) :
      EdgeEnvelope.encode({homeId: '', edgeId: 'edge', sequence: 0, idempotencyKey: '', outboxId: 0,
        payload: {$case: 'outboxAck', value: {outboxIds: ids}}}).finish());
  };
  server.on('connection', socket => socket.on('message', bytes => {
    let ids: number[];
    if (transport === 'protobuf') {
      const envelope = EdgeEnvelope.decode(Buffer.from(bytes as Buffer));
      if (envelope.payload?.$case !== 'runtimeEvent') return;
      ids = [envelope.outboxId];
    } else {
      const message = JSON.parse(bytes.toString()) as {type: string; events?: {outbox_id: number}[]};
      if (message.type !== 'runtime_events') return;
      ids = (message.events ?? []).map(event => event.outbox_id);
    }
    received.push(...ids);
    if (acknowledge) ack(socket, ids);
  }));
  const append = (count: number): void => {
    store.transaction(() => {
      for (let i = 0; i < count; i++) {
        const homeId = i % 2 ? 'first' : 'second';
        store.appendEvent(homeId, 'section_occupancy', {homeId, sectionId: 'room', name: 'Room',
          count: 1, confidence: 'confirmed', outdoor: false, lastEvidenceMonotonicMs: i});
      }
    });
  };
  t.after(async () => {
    link.stop(); for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close(); rmSync(directory, {recursive: true, force: true});
  });
  return {directory, store, server, link, received, append, ack, enableAcks: () => {acknowledge = true;}};
}

for (const transport of ['protobuf', 'json'] as const) {
  test(`${transport} scans a stalled window once per committed burst without dropping events`, async t => {
    const f = await fixture(t, transport, 30_000);
    const runtime = new EdgeRuntime({edgeId: 'edge', store: f.store, cloud: f.link,
      secrets: new SecretStore(join(f.directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
    try {
      f.append(8);
      runtime.start();
      await waitFor(() => f.received.length === 8);
      const read = t.mock.method(f.store, 'pendingEvents');
      const zones = Array.from({length: 48}, (_, i) => ({zoneId: 'z' + i, active: false, reason: 'none' as const}));
      runtime.applyCoreFrame('first', [], zones, {});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(read.mock.callCount(), 1);
      assert.equal(f.received.length, 8);
      assert.throws(() => f.store.transaction(() => {
        runtime.checkpointOccupancy({homeId: 'first', sectionId: 'rollback', name: 'Room',
          count: 1, confidence: 'confirmed', outdoor: false, lastEvidenceMonotonicMs: 1});
        throw new Error('rollback');
      }), /rollback/);
      runtime.applyCoreFrame('first', [], [{zoneId: 'final', active: true, reason: 'direct_visibility'}], {});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(read.mock.callCount(), 2);
      const expected = f.store.pendingEvents(100).map(event => event.id);
      assert.equal(expected.length, 57);
      f.enableAcks();
      for (const socket of f.server.clients) f.ack(socket, [...f.received]);
      await waitFor(() => f.store.pendingEvents().length === 0);
      assert.deepEqual(f.received, expected);
    } finally { runtime.stop(); }
  });

  test(`${transport} sends each pending ID once until acknowledged across homes`, async t => {
    const f = await fixture(t, transport);
    f.append(24); f.link.start();
    await waitFor(() => f.received.length === 8);
    for (let i = 0; i < 10; i++) f.link.notifyOutbox();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.received.length, 8, 'notifications must not resend the outstanding window');
    f.enableAcks();
    for (const socket of f.server.clients) f.ack(socket, [...f.received]);
    await waitFor(() => f.store.pendingEvents().length === 0);
    assert.equal(f.received.length, 24);
    assert.equal(new Set(f.received).size, 24);
  });

  test(`${transport} retries a lost acknowledgement while otherwise idle`, async t => {
    const f = await fixture(t, transport, 30);
    f.append(1); f.link.start();
    await waitFor(() => f.received.length === 1);
    f.enableAcks();
    await waitFor(() => f.store.pendingEvents().length === 0);
    assert.deepEqual(f.received, [1, 1]);
  });

  test(`${transport} reconnect replays unacknowledged IDs`, async t => {
    const f = await fixture(t, transport);
    f.append(1); f.link.start();
    await waitFor(() => f.received.length === 1);
    f.link.stop(); f.enableAcks(); f.link.start();
    await waitFor(() => f.store.pendingEvents().length === 0);
    assert.deepEqual(f.received, [1, 1]);
  });
}

test('compacted in-flight rows do not consume the next delivery window', async t => {
  const f = await fixture(t, 'protobuf');
  f.append(8); f.link.start(); await waitFor(() => f.received.length === 8);
  f.store.transaction(() => {
    for (let i = 0; i < 4200; i++) f.store.appendEvent('first', 'section_occupancy', {
      homeId: 'first', sectionId: 'room', name: 'Room', count: 1,
      confidence: 'confirmed', outdoor: false, lastEvidenceMonotonicMs: i});
  });
  f.enableAcks();
  for (const socket of f.server.clients) f.ack(socket, f.received.filter(id => id % 2 === 1));
  f.link.notifyOutbox();
  await waitFor(() => f.received.some(id => id > 8));
});

test('outbox delivery limits reject unbounded or invalid configuration', async t => {
  const f = await fixture(t, 'protobuf');
  const options = {endpoint: 'ws://127.0.0.1', edgeId: 'edge', sessionToken: 'synthetic'};
  for (const outboxBatchSize of [0, -1, NaN, 1.5]) {
    assert.throws(() => new CloudLink(f.store, {...options, outboxBatchSize}), /batch size/);
  }
  for (const outboxAckTimeoutMs of [0, -1, NaN, 2_147_483_648]) {
    assert.throws(() => new CloudLink(f.store, {...options, outboxAckTimeoutMs}), /acknowledgement timeout/);
  }
});

for (const interrupt of ['ack', 'snapshot', 'snapshot-failure', 'reconnect'] as const) {
  test(`${interrupt} during a pending send callback preserves delivery progress`, async t => {
    const f = await fixture(t, 'protobuf', interrupt === 'snapshot-failure' ? 30 : 1000);
    const entered = Promise.withResolvers<void>();
    let resume: (() => void) | undefined;
    let held = false;
    const send = WebSocket.prototype.send;
    t.mock.method(WebSocket.prototype, 'send', function (this: WebSocket, ...args: unknown[]) {
      const data = args[0];
      const callback = args.at(-1);
      if (!held && data instanceof Uint8Array && typeof callback === 'function' &&
          EdgeEnvelope.decode(data).payload?.$case === 'runtimeEvent') {
        held = true;
        args[args.length - 1] = (error?: Error) => {
          resume = () => callback(interrupt === 'snapshot-failure' ? new Error('Synthetic send failure') : error);
          entered.resolve();
        };
      }
      return Reflect.apply(send, this, args);
    });
    f.append(1); f.link.start();
    try {
      await entered.promise;
      await waitFor(() => f.received.length === 1);
      if (interrupt === 'ack') {
        for (const socket of f.server.clients) f.ack(socket, [1]);
        await waitFor(() => f.store.pendingEvents().length === 0);
        f.append(1); f.link.notifyOutbox();
      } else if (interrupt === 'snapshot' || interrupt === 'snapshot-failure') {
        for (const socket of f.server.clients) socket.send(EdgeEnvelope.encode({homeId: 'second',
          edgeId: 'edge', sequence: 0, idempotencyKey: '', outboxId: 0,
          payload: {$case: 'runtimeSnapshotAck', value: {homeId: 'second', eventSequence: 1}}}).finish());
        await once(f.link, 'runtime-snapshot-ack');
      } else {
        f.link.stop(); f.enableAcks(); f.link.start();
        await waitFor(() => f.store.pendingEvents().length === 0);
      }
      f.enableAcks(); resume?.();
      await waitFor(() => f.store.pendingEvents().length === 0);
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(f.received, interrupt === 'ack' ? [1, 2] : [1, 1]);
    } finally {resume?.();}
  });
}

// Deliver already decoded socket messages synchronously to exercise a single
// event-loop turn without depending on TCP packet boundaries.
function observeClient(t: TestContext): () => WebSocket {
  const send = WebSocket.prototype.send;
  let client: WebSocket | undefined;
  t.mock.method(WebSocket.prototype, 'send', function (this: WebSocket, ...args: unknown[]) {
    client ??= this;
    return Reflect.apply(send, this, args);
  });
  return () => { assert.ok(client); return client; };
}

function receiveAck(client: WebSocket, ids: readonly number[]): void {
  client.emit('message', Buffer.from(JSON.stringify({type: 'outbox_ack', outbox_ids: ids})), false);
}

test('one turn merges overlapping receipts while preserving unacknowledged and unsent rows', async t => {
  const f = await fixture(t, 'json');
  const client = observeClient(t);
  const commit = t.mock.method(f.store, 'acknowledgeEvents');
  f.append(10); f.link.start();
  await waitFor(() => f.received.length === 8);
  receiveAck(client(), [1, 3]);
  receiveAck(client(), [3, 5]);
  receiveAck(client(), [7]);
  assert.equal(commit.mock.callCount(), 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commit.mock.calls.map(call => call.arguments[0]), [[1, 3, 5, 7]]);
  assert.deepEqual(f.store.pendingEvents().map(event => event.id), [2, 4, 6, 8, 9, 10]);
  await waitFor(() => f.received.length === 10);
  assert.deepEqual(f.received, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('one oversized receipt commits no more than 128 IDs per transaction', async t => {
  const f = await fixture(t, 'json', 1000, 256);
  const client = observeClient(t);
  const commit = t.mock.method(f.store, 'acknowledgeEvents');
  f.append(260); f.link.start();
  await waitFor(() => f.received.length === 256);
  receiveAck(client(), f.received.slice(0, 200));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commit.mock.calls.map(call => call.arguments[0].length), [128, 72]);
  assert.equal(f.store.pendingEvents()[0]?.id, 201);
});

for (const shutdown of ['stop', 'close'] as const) {
  test(`${shutdown} commits received IDs before an old connection can run its scheduled refill`, async t => {
    const f = await fixture(t, 'json');
    const client = observeClient(t);
    const commit = t.mock.method(f.store, 'acknowledgeEvents');
    f.append(10); f.link.start();
    await waitFor(() => f.received.length === 8);
    const old = client();
    receiveAck(old, [2, 4]);
    if (shutdown === 'close') old.emit('close');
    f.link.stop();
    assert.deepEqual(f.store.pendingEvents().map(event => event.id), [1, 3, 5, 6, 7, 8, 9, 10]);
    old.terminate();
    f.link.start();
    receiveAck(old, [1]);
    await waitFor(() => f.received.length === 16);
    assert.deepEqual(f.received.slice(8), [1, 3, 5, 6, 7, 8, 9, 10]);
    assert.equal(commit.mock.callCount(), 1);
  });
}

test('a failed acknowledgement transaction preserves rows and retries on the wire', async t => {
  const f = await fixture(t, 'protobuf', 120);
  const commit = t.mock.method(f.store, 'acknowledgeEvents');
  commit.mock.mockImplementationOnce(() => { throw new Error('synthetic unavailable store'); });
  const diagnostic = once(f.link, 'diagnostic');
  f.append(1); f.enableAcks(); f.link.start();
  assert.deepEqual(await diagnostic, ['synthetic unavailable store']);
  assert.equal(f.store.pendingEvents()[0]?.id, 1);
  await waitFor(() => f.store.pendingEvents().length === 0);
  assert.deepEqual(f.received, [1, 1]);
});

test('a large protobuf backlog leaves room for control messages and resumes at the first unacknowledged row', async t => {
  const f = await fixture(t, 'protobuf', 5000, 256);
  f.append(192);
  f.link.start();
  await waitFor(() => f.received.length >= 32);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.received.length, 32);

  for (const socket of f.server.clients) f.ack(socket, f.received.slice(0, 16));
  await waitFor(() => f.received.length >= 48);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.received.length, 48);
  f.link.stop();
  f.enableAcks();
  f.link.start();
  await waitFor(() => f.store.pendingEvents(1).length === 0);
  assert.deepEqual(f.received.slice(48), Array.from({length: 176}, (_, index) => index + 17));
});
