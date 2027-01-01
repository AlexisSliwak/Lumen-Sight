import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import WebSocket, {WebSocketServer} from 'ws';
import metadata from '../package.json' with {type: 'json'};
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  decodeEdgeServerControl,
  decodeEdgeEnvelope,
  encodeEdgeControlMessage,
  encodeEdgeRuntimeEvent,
  encodeEdgeRuntimeSnapshot,
  encodeEdgeSnapshotMessages,
  publicEventPayload,
} from '../protocol-v2.js';
import {
  EdgeEnvelope,
  HomeLifecycle,
  ZoneTransitionState,
} from '../generated/lumen_v2.js';
import {CloudLink} from '../services/cloud.js';
import {EdgeStore} from '../services/store.js';
import type {EdgeCamera, EdgeHome, RuntimeSnapshot} from '../types.js';

const home: EdgeHome = {
  id: 'home-protobuf',
  name: 'Protocol Home',
  lifecycle: 'shadow',
  worldRevision: 17,
  configRevision: 8,
  eventSequence: 1,
};

const camera: EdgeCamera = {
  homeId: home.id,
  id: 'camera-entry',
  name: 'Entry',
  sourceKind: 'onvif',
  sourceAddress: 'rtsp://redacted.invalid/stream',
  secretRef: 'camera-entry',
  state: 'degraded',
  calibrated: true,
  cloudFallbackAllowed: true,
  cloudFallbackActive: true,
  sampleFps: 5,
  diagnostic: 'local inference unavailable',
  observedAt: 123_456,
};

test('edge runtime events encode as exact protobuf binary envelopes', () => {
  const bytes = encodeEdgeRuntimeEvent(
    {
      id: 44,
      homeId: home.id,
      sequence: 1,
      kind: 'camera_state',
      payload: JSON.stringify(camera),
      createdAt: 123_456,
    },
    'edge-protobuf',
    home,
  );
  assert.ok(bytes instanceof Uint8Array);
  assert.notEqual(bytes[0], '{'.charCodeAt(0));
  const envelope = decodeEdgeEnvelope(bytes);
  assert.equal(envelope.homeId, home.id);
  assert.equal(envelope.edgeId, 'edge-protobuf');
  assert.equal(envelope.sequence, 1);
  assert.equal(envelope.outboxId, 44);
  assert.equal(envelope.payload?.$case, 'runtimeEvent');
  if (envelope.payload?.$case !== 'runtimeEvent') {
    assert.fail('Expected a runtime event.');
  }
  assert.equal(envelope.payload.value.worldRevision, 17);
  assert.equal(envelope.payload.value.configRevision, 8);
  assert.equal(envelope.payload.value.kind, 'camera_state');
  assert.equal(envelope.payload.value.payload?.$case, 'camera');
  if (envelope.payload.value.payload?.$case !== 'camera') {
    assert.fail('Expected a typed camera payload.');
  }
  assert.equal(envelope.payload.value.payload.value.cameraId, camera.id);
  assert.equal(envelope.payload.value.payload.value.cloudInferenceActive, true);
});

test('edge runtime snapshots preserve zone transitions and activation reasons', () => {
  const bytes = encodeEdgeRuntimeSnapshot({
    home,
    edgeId: 'edge-protobuf',
    connectedToCloud: true,
    activeLease: true,
    cameras: [],
    occupancy: [],
    lights: [],
    zones: [{
      homeId: home.id,
      id: 'zone-entry',
      transition: 'pending_off',
      active: true,
      reasons: ['direct_visibility'],
    }],
  });
  const envelope = decodeEdgeEnvelope(bytes);
  assert.equal(envelope.payload?.$case, 'runtimeSnapshot');
  if (envelope.payload?.$case !== 'runtimeSnapshot') {
    assert.fail('Expected a runtime snapshot.');
  }
  assert.equal(envelope.payload.value.edge?.version, metadata.version);
  assert.deepEqual(envelope.payload.value.zones, [{
    homeId: home.id,
    zoneId: 'zone-entry',
    transition: ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_OFF,
    activationReasons: ['direct_visibility'],
  }]);
});

test('edge commands and command results use typed binary control envelopes', () => {
  const commandBytes = EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: 'edge-protobuf',
    sequence: 0,
    idempotencyKey: 'command-key-001',
    outboxId: 0,
    payload: {
      $case: 'command',
      value: {
        homeId: home.id,
        idempotencyKey: 'command-key-001',
        expectedConfigRevision: 8,
        action: 'light.mode',
        payloadJson: Buffer.from(
          '{"light_id":"light-1","mode":"forced_on"}',
        ),
      },
    },
  }).finish();
  assert.notEqual(commandBytes[0], '{'.charCodeAt(0));
  const command = decodeEdgeServerControl(
    commandBytes,
    'edge-protobuf',
  ) as {
    home_id: string;
    idempotency_key: string;
    expected_config_revision: number;
    command: {action: string; payload: {light_id: string; mode: string}};
  };
  assert.equal(command.home_id, home.id);
  assert.equal(command.idempotency_key, 'command-key-001');
  assert.equal(command.expected_config_revision, 8);
  assert.equal(command.command.action, 'light.mode');
  assert.deepEqual(command.command.payload, {
    light_id: 'light-1',
    mode: 'forced_on',
  });

  const resultBytes = encodeEdgeControlMessage({
    type: 'command_result',
    home_id: home.id,
    idempotency_key: 'command-key-001',
    ok: true,
    result: {mode: 'forced_on'},
    config_revision: 8,
    event_sequence: 2,
  }, 'edge-protobuf');
  assert.notEqual(resultBytes[0], '{'.charCodeAt(0));
  const result = decodeEdgeEnvelope(resultBytes);
  assert.equal(result.payload?.$case, 'commandResult');
  if (result.payload?.$case !== 'commandResult') {
    assert.fail('Expected a typed command result.');
  }
  assert.equal(result.payload.value.idempotencyKey, 'command-key-001');
  assert.equal(result.payload.value.ok, true);
  assert.equal(result.payload.value.eventSequence, 2);
});

test('cloud link refuses plaintext WebSockets when insecure transport is disabled', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-protobuf-tls-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  try {
    assert.throws(
      () =>
        new CloudLink(store, {
          endpoint: 'ws://control.example/api/v2/events',
          edgeId: 'edge-production',
          sessionToken: 'opaque',
          allowInsecureTransport: false,
        }),
      /must use WSS/u,
    );
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('cloud link negotiates protobuf and sends edge outbox records as binary frames', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-protobuf-link-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.upsertHome({...home, eventSequence: 0});
  store.appendEvent(home.id, 'camera_state', camera, 123_456);
  const server = new WebSocketServer({
    port: 0,
    handleProtocols(protocols) {
      return protocols.has(EDGE_PROTOBUF_SUBPROTOCOL)
        ? EDGE_PROTOBUF_SUBPROTOCOL
        : false;
    },
  });
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const received = new Promise<{
    readonly data: Buffer;
    readonly isBinary: boolean;
    readonly protocol: string;
  }>((resolve, reject) => {
    server.once('connection', (socket) => {
      let helloReceived = false;
      socket.on('message', (data, isBinary) => {
        if (!helloReceived) {
          try {
            assert.equal(isBinary, true);
            const hello = decodeEdgeEnvelope(Buffer.from(data as Buffer));
            assert.equal(hello.payload?.$case, 'hello');
            if (hello.payload?.$case !== 'hello') {
              assert.fail('Expected a binary edge hello.');
            }
            assert.equal(hello.payload.value.protocolVersion, 2);
            assert.equal(hello.payload.value.version, metadata.version);
            assert.equal(hello.payload.value.homes[0]?.homeId, home.id);
            helloReceived = true;
          } catch (error) {
            reject(error);
          }
          return;
        }
        resolve({
          data: Buffer.from(data as Buffer),
          isBinary,
          protocol: socket.protocol,
        });
      });
    });
  });
  const link = new CloudLink(store, {
    endpoint: `ws://127.0.0.1:${address.port}/api/v2/events`,
    edgeId: 'edge-protobuf',
    sessionToken: 'test-edge-session',
    reconnectDelayMs: 10_000,
  });
  try {
    link.start();
    const frame = await Promise.race([
      received,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('Timed out waiting for edge frame.')), 2_000);
      }),
    ]);
    assert.equal(frame.protocol, EDGE_PROTOBUF_SUBPROTOCOL);
    assert.equal(frame.isBinary, true);
    const envelope = decodeEdgeEnvelope(frame.data);
    assert.equal(envelope.homeId, home.id);
    assert.equal(envelope.outboxId, 1);
    assert.equal(envelope.payload?.$case, 'runtimeEvent');
  } finally {
    link.stop();
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a late socket close and heartbeat cannot disconnect a restarted link', {timeout: 8000}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-restarted-link-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const link = new CloudLink(store, {
    endpoint: `ws://127.0.0.1:${address.port}/api/v2/events`,
    edgeId: 'edge-restarted',
    sessionToken: 'test-edge-session',
    heartbeatIntervalMs: 25,
    reconnectDelayMs: 10_000,
  });
  const requested = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => {
    if (++requests !== 1) return Promise.resolve(new Response(null, {status: 204}));
    requested.resolve();
    return reply.promise;
  });
  const stale: string[] = [];
  for (const event of ['disconnected', 'lease-revoked', 'diagnostic']) {
    link.on(event, () => stale.push(event));
  }
  try {
    link.start();
    await requested.promise;
    const [first] = server.clients;
    assert.ok(first);
    // Hold the old close handshake and its HTTP reply past the new open.
    first.pause();
    const restarted = once(link, 'connected', {signal: AbortSignal.timeout(3000)});
    link.stop();
    link.start();
    await restarted;
    assert.equal(server.clients.size, 2);
    const closed = once(first, 'close', {signal: AbortSignal.timeout(3000)});
    first.resume();
    reply.resolve(new Response(null, {status: 401}));
    await closed;
    assert.deepEqual(stale, []);
    await once(link, 'heartbeat', {signal: AbortSignal.timeout(3000)});
    assert.equal(link.connected, true);
    assert.deepEqual(stale, []);
  } finally {
    link.stop();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('cloud link renews an idle edge lease well before the control-plane deadline', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-heartbeat-link-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.upsertHome(home);
  let heartbeatCount = 0;
  const server = createServer();
  const heartbeat = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Timed out waiting for edge heartbeat.')),
      2_000,
    );
    server.on('request', (request, response) => {
      if (
        request.method !== 'POST' ||
        request.url !== '/api/v2/edges/edge-heartbeat/heartbeat'
      ) {
        response.writeHead(404).end();
        return;
      }
      try {
        assert.equal(
          request.headers.authorization,
          'Bearer opaque-edge-credential',
        );
        assert.equal(request.headers['x-lumen-edge-id'], 'edge-heartbeat');
        assert.match(
          String(request.headers['idempotency-key']),
          /^heartbeat-/u,
        );
        heartbeatCount += 1;
        response.writeHead(200, {'content-type': 'application/json'});
        response.end(
          JSON.stringify({
            lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          }),
        );
        clearTimeout(timeout);
        resolve();
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  });
  const websocket = new WebSocketServer({
    server,
    handleProtocols(protocols) {
      return protocols.has(EDGE_PROTOBUF_SUBPROTOCOL)
        ? EDGE_PROTOBUF_SUBPROTOCOL
        : false;
    },
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve),
  );
  const address = server.address() as AddressInfo;
  const link = new CloudLink(store, {
    endpoint: `ws://127.0.0.1:${address.port}/api/v2/events/edge`,
    edgeId: 'edge-heartbeat',
    sessionToken: 'opaque-edge-credential',
    heartbeatIntervalMs: 25,
    reconnectDelayMs: 10_000,
  });
  try {
    link.start();
    await heartbeat;
    assert.equal(heartbeatCount, 1);
  } finally {
    link.stop();
    for (const client of websocket.clients) client.terminate();
    await new Promise<void>((resolve) => websocket.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('heartbeat completions belong only to their current live connection', async (t) => {
  for (const outcome of ['success', '401', '403', 'error'] as const) {
    await t.test(`ignores stale ${outcome} after restart`, async (context) => {
      const directory = mkdtempSync(join(tmpdir(), 'lumen-stale-heartbeat-'));
      const store = new EdgeStore(join(directory, 'edge.sqlite'));
      const server = new WebSocketServer({port: 0});
      await once(server, 'listening');
      const address = server.address() as AddressInfo;
      const entered = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<Response>();
      context.mock.method(globalThis, 'fetch', async () => {
        entered.resolve();
        return await pending.promise;
      });
      const link = new CloudLink(store, {
        endpoint: `ws://127.0.0.1:${address.port}`,
        edgeId: 'edge-stale-heartbeat', sessionToken: 'synthetic-session',
        heartbeatIntervalMs: 50,
      });
      const emitted: string[] = [];
      for (const event of ['heartbeat', 'lease-revoked', 'diagnostic']) {
        link.on(event, () => emitted.push(event));
      }
      try {
        link.start();
        await entered.promise;
        link.stop();
        const connected = once(link, 'connected');
        link.start();
        await connected;
        if (outcome === 'error') pending.reject(new Error('Synthetic stale failure'));
        else pending.resolve(new Response('{}', {status: outcome === 'success' ? 200 : Number(outcome)}));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(link.connected, true);
        assert.deepEqual(emitted, []);
      } finally {
        link.stop();
        for (const client of server.clients) client.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        store.close();
        rmSync(directory, {recursive: true, force: true});
      }
    });
  }
  await t.test('current credential rejection still revokes the lease', async (context) => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-current-heartbeat-'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const server = new WebSocketServer({port: 0});
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    context.mock.method(globalThis, 'fetch', async () => new Response('{}', {status: 403}));
    const link = new CloudLink(store, {
      endpoint: `ws://127.0.0.1:${address.port}`, edgeId: 'edge-current-heartbeat',
      sessionToken: 'synthetic-session', heartbeatIntervalMs: 10,
    });
    try {
      const revoked = once(link, 'lease-revoked');
      link.start();
      await revoked;
    } finally {
      link.stop();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
});

test('legacy JSON runtime snapshots include authoritative zone arrays', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-json-snapshot-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const server = new WebSocketServer({port: 0});
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const link = new CloudLink(store, {
    endpoint: `ws://127.0.0.1:${address.port}`, edgeId: 'edge-json', sessionToken: 'synthetic-session',
  });
  try {
    link.start();
    await once(link, 'connected');
    // Force the supported legacy transport branch after a real handshake.
    context.mock.getter(WebSocket.prototype, 'protocol', () => '');
    const sent: unknown[] = [];
    context.mock.method(link, 'sendControl', async (message: unknown) => { sent.push(message); });
    const zones = [{homeId: home.id, id: 'zone-entry', active: true,
      transition: 'on' as const, reasons: ['direct_visibility' as const]}];
    for (const states of [zones, []]) {
      await link.sendRuntimeSnapshot({home, edgeId: 'edge-json', connectedToCloud: true,
        activeLease: true, cameras: [], lights: [], occupancy: [], zones: states});
    }
    assert.deepEqual(sent.map((message) => (message as {snapshot: unknown}).snapshot), [
      {cameras: [], lights: [], occupancy: [], zones},
      {cameras: [], lights: [], occupancy: [], zones: []},
    ]);
    await link.sendRuntimeSnapshot({...pausedSnapshot(), edgeId: 'edge-json'});
    const serialized = JSON.stringify(sent.at(-1));
    assert.match(serialized, /"appliedLifecycle":"shadow"/u);
    assert.match(serialized, /"lifecycleStatus":"local_pause"/u);
    assert.match(serialized, /"appliedConfigRevision":7/u);
    assert.doesNotMatch(serialized, /redacted.invalid|diagnostic|secretRef|calibrationId|sourceAddress/u);
  } finally {
    link.stop();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

function pausedSnapshot(): RuntimeSnapshot {
  return {
    home,
    edgeId: 'edge-protobuf',
    connectedToCloud: true,
    activeLease: true,
    appliedLifecycle: 'shadow',
    lifecycleStatus: 'local_pause',
    appliedConfigRevision: 7,
    cameras: [
      {...camera, eyeCalibrated: true, lastFrameAt: 120_000, calibrationId: 'local-metadata'},
      {...camera, id: 'not-started', calibrated: false, cloudFallbackActive: false},
    ],
    lights: [{
      homeId: home.id, id: 'desk', name: 'Desk', entityId: 'light.desk', zoneIds: ['work'],
      outside: false, allowInferredOccupancy: false, managed: true, desiredOn: false,
      reportedState: 'on', overrideMode: 'external_override', connected: true,
      overrideId: 'switch', overrideUntil: 900_500, wallSwitchReturn: '15m',
      lastReason: 'external_override', observedAt: 123_000,
    }],
    occupancy: [],
    zones: [],
  };
}

test('single-message snapshots preserve pause, camera timing, consent and fixture identity', () => {
  const snapshot = pausedSnapshot();
  const messages = Array.from(encodeEdgeSnapshotMessages(snapshot));
  assert.equal(messages.length, 1);
  const [message] = messages;
  assert.ok(message);
  assert.deepEqual(message, encodeEdgeRuntimeSnapshot(snapshot));
  assert.doesNotMatch(Buffer.from(message).toString(), /redacted.invalid|local-metadata|inference unavailable/u);
  const payload = decodeEdgeEnvelope(message).payload;
  if (payload?.$case !== 'runtimeSnapshot') assert.fail('Expected a snapshot.');
  assert.equal(payload.value.appliedLifecycle, HomeLifecycle.HOME_LIFECYCLE_SHADOW);
  assert.equal(payload.value.lifecycleStatus, 'local_pause');
  assert.equal(payload.value.appliedConfigRevision, 7);
  assert.equal(payload.value.configRevision, 8);
  const [running, pending] = payload.value.cameras;
  assert.equal(running?.lastFrameAtUnixMs, 120_000);
  assert.equal(running?.observedAtUnixMs, camera.observedAt);
  assert.equal(running?.eyeCalibrated, true);
  assert.equal(running?.cloudInferenceActive, true);
  assert.equal(pending?.lastFrameAtUnixMs, 0);
  assert.equal(pending?.eyeCalibrated, false);
  assert.equal(pending?.cloudInferenceActive, false);
  const [light] = payload.value.lights;
  assert.equal(light?.entityId, 'light.desk');
  assert.equal(light?.managed, true);
  assert.equal(light?.lastReason, 'manual_override');
  assert.equal(light?.overrideId, 'switch');
  assert.equal(light?.overrideExpiresAtUnixMs, 900_500);
  assert.equal(light?.overrideUntilEmpty, undefined);
  assert.equal(light?.wallSwitchReturn, '15m');
});

test('historical camera events cannot resend private fields or nested discovery data', () => {
  for (const kind of ['camera_state', 'camera_added', 'camera_calibrated']) {
    const payload = JSON.stringify({...camera, secretRef: 'private-ref', diagnostic: 'private-details',
      discovery: {endpoint: 'private-address'}, allowed: {injected: 'private-flag'}});
    const bytes = encodeEdgeRuntimeEvent({id: 2, sequence: 2, homeId: home.id, kind, payload, createdAt: 2},
      'edge-protobuf', home);
    for (const encoded of [Buffer.from(bytes).toString(), JSON.stringify(publicEventPayload(kind, payload))]) {
      assert.doesNotMatch(encoded, /private-|redacted.invalid|secretRef|sourceAddress/u);
      assert.match(encoded, /camera-entry/u);
    }
  }
});

test('camera telemetry sends only recognized health codes, never the local decoder message', () => {
  for (const [healthIssue, expected] of [
    ['processing_busy', 'processing_busy'], ['rtsp://private-host', ''], ['constructor', ''],
    ['__proto__', ''], [{source: 'private-source'}, ''], [null, ''], [undefined, ''],
  ] as const) {
    const payload = JSON.stringify({...camera, healthIssue, diagnostic: 'private decoder message'});
    const json = publicEventPayload('camera_state', payload);
    assert.ok(json && typeof json === 'object');
    assert.equal('healthIssue' in json ? json.healthIssue : '', expected);
    const bytes = encodeEdgeRuntimeEvent({id: 3, sequence: 3, homeId: home.id, kind: 'camera_state',
      payload, createdAt: 3}, 'edge-protobuf', home);
    const event = decodeEdgeEnvelope(bytes).payload;
    assert.ok(event?.$case === 'runtimeEvent' && event.value.payload?.$case === 'camera');
    assert.equal(event.value.payload.value.diagnostic, expected);
    assert.doesNotMatch(Buffer.from(bytes).toString() + JSON.stringify(json), /private|redacted.invalid/u);
  }
  const busy = {...camera, healthIssue: 'processing_busy' as const};
  const snapshot = decodeEdgeEnvelope(encodeEdgeRuntimeSnapshot({...pausedSnapshot(), cameras: [busy]}));
  assert.ok(snapshot.payload?.$case === 'runtimeSnapshot');
  assert.equal(snapshot.payload.value.cameras[0]?.diagnostic, 'processing_busy');
});

test('fragmented snapshots reassemble as exactly one checksummed envelope for a single cursor', () => {
  const snapshot = {...pausedSnapshot(), cameras: Array.from({length: 1500}, (_, index) => ({
    ...camera, id: 'camera-' + index, name: 'Entryway ' + index,
  }))};
  const expected = encodeEdgeRuntimeSnapshot(snapshot);
  const digest = createHash('sha256').update(expected).digest('hex');
  const chunks = Array.from(encodeEdgeSnapshotMessages(snapshot));
  assert.ok(chunks.length > 1);
  const data = chunks.map((message, index) => {
    assert.ok(message.byteLength <= 64 * 1024);
    const envelope = decodeEdgeEnvelope(message);
    assert.equal(envelope.homeId, home.id);
    assert.equal(envelope.edgeId, snapshot.edgeId);
    assert.equal(envelope.sequence, home.eventSequence);
    const payload = envelope.payload;
    if (payload?.$case !== 'snapshotChunk') assert.fail('Expected a fragment.');
    const chunk = payload.value;
    assert.equal(chunk.index, index);
    assert.equal(chunk.count, chunks.length);
    assert.equal(chunk.contentSha256, digest);
    if (index + 1 < chunks.length) assert.equal(chunk.data.byteLength, 48 * 1024);
    return chunk.data;
  });
  assert.deepEqual(Buffer.concat(data), Buffer.from(expected));
  const oversized = {...snapshot, cameras: [{...camera, name: 'X'.repeat(8 * 1024 * 1024)}]};
  assert.throws(() => encodeEdgeSnapshotMessages(oversized).next(), /8 MiB/u);
});
