import {liveGroups, exportStatus} from '../../shared/live-status.js';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import type WebSocket from 'ws';
import type {
  RuntimeEvent,
  RuntimeSnapshot,
} from '../../shared/contracts.js';
import {
  encodeLiveReady,
  encodeLiveRuntimeEvent,
} from '../../shared/protocol-v2.js';
import {HttpControlPlaneClient} from '../services/control-plane.js';
import {
  HomeLiveStream,
  type HomeLiveConnectionState,
  type HomeLiveSocketFactory,
} from '../services/home-live-stream.js';
import {
  SessionStore,
  type SessionProtector,
} from '../services/session-store.js';

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const connectionWait = {interval: 5, timeout: 5_000};

function runtimeSnapshot(
  eventSequence = 1,
  worldRevision = 3,
  configRevision = 2,
): RuntimeSnapshot {
  const updatedAt = '2026-07-20T00:00:00.000Z';
  const home = {
    id: 'home-1',
    householdId: 'household-1',
    name: 'Main Property',
    role: 'owner' as const,
    lifecycle: 'shadow' as const,
    worldRevision,
    configRevision,
    eventSequence,
    createdAt: updatedAt,
    updatedAt,
  };
  return {
    homeId: home.id,
    worldRevision,
    configRevision,
    eventSequence,
    lifecycle: home.lifecycle,
    home,
    edge: {
      id: 'edge-1',
      edgeId: 'edge-1',
      homeId: home.id,
      state: 'online',
      online: true,
      lastSeenAt: updatedAt,
      lastSeen: updatedAt,
      leaseExpiresAt: '2026-07-20T00:10:00.000Z',
      version: '0.9.0',
      architecture: 'linux-arm64',
    },
    cameras: [
      {
        id: 'camera-1',
        homeId: home.id,
        name: 'Entry',
        state: 'online',
        sourceKind: 'onvif',
        profile: 'T',
        calibrated: true,
        reprojectionError: 0.3,
        cloudInferenceEnabled: false,
        inferenceFps: 5,
        lastFrameAt: updatedAt,
      },
    ],
    occupancy: [
      {
        sectionId: 'hall',
        homeId: home.id,
        name: 'Hall',
        kind: 'indoor',
        classification: 'indoor',
        count: 1,
        confidence: 'confirmed',
        inferredOccupancyEnabled: true,
        updatedAt,
      },
    ],
    zones: [
      {
        id: 'hall-zone',
        homeId: home.id,
        name: 'Hall',
        sectionId: 'hall',
        transition: 'on',
        active: true,
        reasons: ['blind_occupancy'],
      },
    ],
    lights: [
      {
        id: 'hall-light',
        homeId: home.id,
        displayName: 'Hall light',
        entityId: 'light.hall',
        classification: 'indoor',
        zoneIds: ['hall-zone'],
        inferredOccupancyEligible: true,
        managed: true,
        desiredOn: true,
        reportedState: 'off',
        connected: true,
        overrideMode: 'auto',
        lastReason: 'blind_occupancy',
        observedAt: updatedAt,
      },
    ],
  };
}

function runtimeEvent(snapshot: RuntimeSnapshot): RuntimeEvent {
  return {
    homeId: snapshot.homeId,
    sequence: snapshot.eventSequence,
    worldRevision: snapshot.worldRevision,
    configRevision: snapshot.configRevision,
    kind: 'light.changed',
    occurredAt: '2026-07-20T00:00:01.000Z',
    payload: {},
  };
}

class FakeSocket extends EventEmitter {
  readonly protocol = 'lumen.v2.protobuf';
  readonly closeCalls: Array<{code?: number; reason?: string}> = [];

  open(): void {
    this.emit('open');
  }

  binary(bytes: Uint8Array): void {
    this.emit('message', Buffer.from(bytes), true);
  }

  serverClose(code: number): void {
    this.emit('close', code, Buffer.alloc(0));
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({
      ...(code !== undefined ? {code} : {}),
      ...(reason !== undefined ? {reason} : {}),
    });
    this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
  }
}

function socketHarness(): {
  readonly sockets: FakeSocket[];
  readonly connections: Array<{
    url: string;
    protocol: string;
    authorization: string;
  }>;
  readonly factory: HomeLiveSocketFactory;
} {
  const sockets: FakeSocket[] = [];
  const connections: Array<{
    url: string;
    protocol: string;
    authorization: string;
  }> = [];
  return {
    sockets,
    connections,
    factory: (url, protocol, authorization) => {
      connections.push({url, protocol, authorization});
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  };
}

for (const endpoint of [
  'https://control.example.test',
  'https://control.example.test/lumen',
  'https://control.example.test/lumen/',
  'http://[::1]:8787/proxy/lumen%20sight/',
]) {
  test(`live stream preserves the REST endpoint path for ${endpoint}`, async () => {
    const harness = socketHarness();
    const stream = new HomeLiveStream({
      endpoint,
      homeId: 'home-1',
      initialSnapshot: runtimeSnapshot(),
      accessToken: async () => 'token',
      fullResync: async () => runtimeSnapshot(),
      handlers: {onSnapshot: () => undefined},
      socketFactory: harness.factory,
    });
    try {
      await tick();
      const connection = harness.connections[0];
      assert.ok(connection);
      const expected = new URL(endpoint.replace(/\/+$/u, '') + '/api/v2/homes/home-1/events?after_sequence=1');
      expected.protocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
      assert.equal(connection.url, expected.toString());
      assert.equal(connection.authorization, 'Bearer token');
    } finally {
      stream.stop();
    }
  });
}

test('binary home stream resumes exact sequences and refreshes authentication on reconnect', async t => {
  const harness = socketHarness();
  const states: HomeLiveConnectionState[] = [];
  const snapshots: RuntimeSnapshot[] = [];
  const tokenRequests: boolean[] = [];
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test',
    homeId: 'home-1',
    initialSnapshot: runtimeSnapshot(),
    accessToken: async (forceRefresh) => {
      tokenRequests.push(forceRefresh);
      return forceRefresh ? 'refreshed-token' : 'initial-token';
    },
    fullResync: async () => {
      throw new Error('A contiguous stream must not perform a REST resync.');
    },
    handlers: {
      onSnapshot: (snapshot) => snapshots.push(snapshot),
      onState: (state) => states.push(state),
    },
    socketFactory: harness.factory,
    reconnectDelayMilliseconds: 1,
  });
  t.after(() => stream.stop());
  await tick();
  assert.equal(harness.sockets.length, 1);
  assert.equal(
    new URL(harness.connections[0]!.url).searchParams.get('after_sequence'),
    '1',
  );
  assert.equal(harness.connections[0]!.protocol, 'lumen.v2.protobuf');
  assert.equal(harness.connections[0]!.authorization, 'Bearer initial-token');

  harness.sockets[0]!.open();
  harness.sockets[0]!.binary(encodeLiveReady('home-1', 1));
  const baseUpdate = runtimeSnapshot(2);
  const updated: RuntimeSnapshot = {
    ...baseUpdate,
    occupancy: baseUpdate.occupancy.flatMap(section => [
      {...section, count: 2, confidence: 'uncertain', coverage: 'blind',
        uncertainCount: 1, coverageUncertain: false, inferredOccupancyEnabled: true},
      {...section, sectionId: 'courtyard', count: 0, confidence: 'uncertain', coverage: 'partial',
        uncertainCount: 0, coverageUncertain: true, inferredOccupancyEnabled: false},
    ]),
    lights: [{
      ...baseUpdate.lights[0]!,
      reportedState: 'on',
      overrideMode: 'external_override',
      overrideId: 'wall',
      overrideUntil: 'when_empty',
      wallSwitchReturn: 'when_empty',
    }],
  };
  harness.sockets[0]!.binary(
    encodeLiveRuntimeEvent(runtimeEvent(updated), updated),
  );
  harness.sockets[0]!.binary(
    encodeLiveRuntimeEvent(runtimeEvent(updated), updated),
  );
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]!.eventSequence, 2);
  assert.equal(snapshots[0]!.lights[0]!.reportedState, 'on');
  assert.equal(snapshots[0]!.lights[0]!.entityId, 'light.hall');
  assert.equal(snapshots[0]?.lights[0]?.overrideId, 'wall');
  assert.equal(snapshots[0]?.lights[0]?.overrideUntil, 'when_empty');
  assert.equal(snapshots[0]?.lights[0]?.wallSwitchReturn, 'when_empty');
  assert.deepEqual(snapshots[0]?.occupancy.map(o =>
    [o.count, o.uncertainCount, o.coverageUncertain, o.coverage, o.inferredOccupancyEnabled]),
    [[2, 1, false, 'blind', true], [0, 0, true, 'partial', false]]);
  assert.ok(states.includes('live'));

  harness.sockets[0]!.serverClose(4401);
  await t.waitFor(() => assert.equal(harness.sockets.length, 2), connectionWait);
  assert.deepEqual(tokenRequests, [false, true]);
  assert.equal(
    new URL(harness.connections[1]!.url).searchParams.get('after_sequence'),
    '2',
  );
  assert.equal(
    harness.connections[1]!.authorization,
    'Bearer refreshed-token',
  );
  stream.stop();
  assert.equal(harness.sockets[1]!.closeCalls.length, 1);
  assert.equal(states.at(-1), 'stopped');
});

test('a reviewed HTTP refresh at the live cursor preserves the socket and subsequent events', async t => {
  const base = runtimeSnapshot();
  const harness = socketHarness();
  const states: HomeLiveConnectionState[] = [];
  const snapshots: RuntimeSnapshot[] = [];
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: base.homeId,
    initialSnapshot: base, accessToken: async () => 'token',
    fullResync: async () => { throw new Error('No resync required.'); },
    handlers: {onSnapshot: value => snapshots.push(value), onState: state => states.push(state)},
    socketFactory: harness.factory,
  });
  t.after(() => stream.stop());
  await tick();
  const socket = harness.sockets[0];
  assert.ok(socket);
  socket.open();
  assert.equal(stream.refreshAtCursor(base), undefined, 'the subscription still needs a ready frame');
  socket.binary(encodeLiveReady(base.homeId, 1));
  const fresh = {...base, home: {...base.home, name: 'New property name'}};
  for (const invalid of [runtimeSnapshot(2), runtimeSnapshot(1, 4), runtimeSnapshot(1, 3, 3),
    {...base, homeId: 'other'}, {...base, home: {...base.home, role: 'viewer' as const}},
    {...base, edge: {...base.edge, id: 'replacement'}}]) {
    assert.equal(stream.refreshAtCursor(invalid), undefined);
  }
  assert.equal(stream.refreshAtCursor(fresh)?.home.name, fresh.home.name);
  assert.deepEqual(states, ['connecting', 'live']);
  assert.equal(harness.connections.length, 1);
  assert.equal(snapshots.length, 0, 'an HTTP read does not invent a live event');
  const next = runtimeSnapshot(2);
  socket.binary(encodeLiveRuntimeEvent(runtimeEvent(next), next));
  assert.equal(snapshots[0]?.home.name, fresh.home.name, 'HTTP-only fields survive a binary event');
  assert.equal(snapshots[0]?.eventSequence, 2);
  assert.equal(stream.refreshAtCursor(base), undefined, 'a late read must not rewind the event cursor');
  stream.stop();
  assert.equal(stream.refreshAtCursor(next), undefined);
});

test('sequence, revision, and home-scope violations force complete resyncs', async t => {
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const errors: Error[] = [];
  const resyncSnapshots = [
    runtimeSnapshot(7, 4, 6),
    runtimeSnapshot(10, 4, 9),
    runtimeSnapshot(12, 5, 10),
  ];
  let resyncs = 0;
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test',
    homeId: 'home-1',
    initialSnapshot: runtimeSnapshot(),
    accessToken: async () => 'access-token',
    fullResync: async () => resyncSnapshots[resyncs++]!,
    handlers: {
      onSnapshot: (snapshot) => snapshots.push(snapshot),
      onError: (error) => errors.push(error),
    },
    socketFactory: harness.factory,
    reconnectDelayMilliseconds: 1,
  });
  t.after(() => stream.stop());
  await tick();
  harness.sockets[0]!.open();
  harness.sockets[0]!.binary(encodeLiveReady('home-1', 1));

  const skipped = runtimeSnapshot(3);
  harness.sockets[0]!.binary(
    encodeLiveRuntimeEvent(runtimeEvent(skipped), skipped),
  );
  await t.waitFor(() => assert.equal(harness.sockets.length, 2), connectionWait);
  assert.equal(resyncs, 1);
  assert.equal(snapshots.at(-1)?.eventSequence, 7);
  assert.match(errors[0]?.message ?? '', /sequence gap/u);
  assert.equal(
    new URL(harness.connections[1]!.url).searchParams.get('after_sequence'),
    '7',
  );

  harness.sockets[1]!.open();
  harness.sockets[1]!.binary(encodeLiveReady('home-1', 7));
  const revisionGap = runtimeSnapshot(8, 4, 9);
  harness.sockets[1]!.binary(
    encodeLiveRuntimeEvent(runtimeEvent(revisionGap), revisionGap),
  );
  await t.waitFor(() => assert.equal(harness.sockets.length, 3), connectionWait);
  assert.equal(resyncs, 2);
  assert.equal(snapshots.at(-1)?.eventSequence, 10);
  assert.match(errors[1]?.message ?? '', /revision gap/u);

  harness.sockets[2]!.open();
  harness.sockets[2]!.binary(encodeLiveReady('another-home', 10));
  await t.waitFor(() => assert.equal(harness.sockets.length, 4), connectionWait);
  assert.equal(resyncs, 3);
  assert.equal(snapshots.at(-1)?.eventSequence, 12);
  assert.match(errors[2]?.message ?? '', /different home/u);
  stream.stop();
});

test('live zone activity excludes Pending On and preserves Pending Off demand', async () => {
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test',
    homeId: 'home-1',
    initialSnapshot: runtimeSnapshot(),
    accessToken: async () => 'access-token',
    fullResync: async () => { throw new Error('Unexpected resync'); },
    handlers: {onSnapshot: (snapshot) => snapshots.push(snapshot)},
    socketFactory: harness.factory,
  });
  try {
    await tick();
    const socket = harness.sockets[0];
    assert.ok(socket);
    socket.open();
    const cases = [
      ['off', false], ['turning_on', false], ['on', true], ['pending_off', true],
    ] as const;
    for (const [index, [transition, active]] of cases.entries()) {
      const base = runtimeSnapshot(index + 2);
      const zone = base.zones[0];
      assert.ok(zone);
      const snapshot: RuntimeSnapshot = {
        ...base, zones: [{...zone, transition, active}],
      };
      socket.binary(encodeLiveRuntimeEvent(runtimeEvent(snapshot), snapshot));
      assert.equal(snapshots.at(-1)?.zones[0]?.transition, transition);
      assert.equal(snapshots.at(-1)?.zones[0]?.active, active, transition);
      assert.deepEqual(snapshots.at(-1)?.zones[0]?.reasons, ['blind_occupancy']);
    }
  } finally {
    stream.stop();
  }
});

class TestSessionProtector implements SessionProtector {
  readonly protection = 'windows-dpapi-current-user' as const;

  async protect(_reference: string, plaintext: string): Promise<string> {
    return Buffer.from(plaintext).toString('base64');
  }

  async unprotect(
    _reference: string,
    protectedPayload?: string,
  ): Promise<string> {
    if (!protectedPayload) throw new Error('missing test payload');
    return Buffer.from(protectedPayload, 'base64').toString();
  }
}

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, {recursive: true, force: true})),
  );
});

test('ManagedHomeClient refreshes an expired token before opening its live socket', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-live-auth-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'expired-access',
      accessTokenExpiresAt: '2020-01-01T00:00:00.000Z',
      refreshToken: 'valid-refresh',
      refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  const refreshBodies: string[] = [];
  const harness = socketHarness();
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      assert.equal(
        String(input),
        'https://control.example.test/api/v2/auth/refresh',
      );
      refreshBodies.push(String(init.body));
      return new Response(
        JSON.stringify({
          access_token: 'fresh-access',
          access_token_expires_at: '2099-01-01T00:00:00.000Z',
          refresh_token: 'rotated-refresh',
          refresh_token_expires_at: '2099-02-01T00:00:00.000Z',
        }),
        {status: 200},
      );
    }) as typeof fetch,
    liveSocketFactory: harness.factory,
    liveReconnectDelayMilliseconds: 1,
  });
  const stream = client.streamHome('home-1', runtimeSnapshot(), {
    onSnapshot: () => undefined,
  });
  t.after(() => stream.stop());
  const connection = await t.waitFor(() => {
    const first = harness.connections[0];
    assert.ok(first, 'the live socket must open after session rotation');
    return first;
  }, connectionWait);
  assert.deepEqual(refreshBodies.map((value) => JSON.parse(value)), [
    {refresh_token: 'valid-refresh'},
  ]);
  assert.equal(connection.authorization, 'Bearer fresh-access');
  assert.equal(
    (await sessions.load('https://control.example.test')).tokens?.refreshToken,
    'rotated-refresh',
  );
});

for (const counter of ['eventSequence', 'worldRevision', 'configRevision'] as const) {
  test(`resync rejects regressing ${counter} and retries HTTP before reopening stream`, async t => {
    const harness = socketHarness();
    const initial = runtimeSnapshot(10, 5, 6);
    const snapshots: RuntimeSnapshot[] = [];
    const errors: Error[] = [];
    const stale = {...initial, [counter]: initial[counter] - 1};
    let attempts = 0;
    const pending = Promise.withResolvers<RuntimeSnapshot>();
    const stream = new HomeLiveStream({
      endpoint: 'https://control.example.test', homeId: 'home-1', initialSnapshot: initial,
      accessToken: async () => 'token',
      fullResync: async () => ++attempts === 1 ? stale : pending.promise,
      handlers: {onSnapshot: value => snapshots.push(value), onError: value => errors.push(value)},
      socketFactory: harness.factory, reconnectDelayMilliseconds: 1,
    });
    try {
      await tick();
      harness.sockets[0]!.binary(encodeLiveReady('wrong-home', 10));
      await t.waitFor(() => assert.equal(attempts, 2), connectionWait);
      assert.equal(harness.sockets.length, 1);
      assert.equal(snapshots.length, 0);
      assert.match(errors.at(-1)?.message ?? '', /regressed/);
      pending.resolve(runtimeSnapshot(12, 6, 7));
      await t.waitFor(() => assert.equal(harness.sockets.length, 2), connectionWait);
      assert.equal(snapshots.at(-1)?.eventSequence, 12);
      assert.equal(new URL(harness.connections[1]!.url).searchParams.get('after_sequence'), '12');
    } finally { stream.stop(); }
  });
}

test('an hour of refused connections bounds credential reads and progress restores quick retries', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const harness = socketHarness();
  const refreshes: boolean[] = [];
  let offline = true;
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1', initialSnapshot: runtimeSnapshot(),
    accessToken: async force => { refreshes.push(force); return 'token'; },
    fullResync: async () => { throw new Error('Unexpected resync.'); },
    handlers: {onSnapshot: () => {}},
    socketFactory: (...args) => {
      if (offline) throw new Error('Connection refused.');
      return harness.factory(...args);
    },
  });
  t.after(() => stream.stop());
  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    await tick();
  }
  await tick();
  await advance(999);
  assert.equal(refreshes.length, 1);
  await advance(1);
  assert.equal(refreshes.length, 2);
  for (let second = 1; second < 3600; second++) await advance(1000);
  assert.equal(refreshes.length, 124);

  offline = false;
  await advance(30_000);
  const short = harness.sockets[0];
  assert.ok(short);
  short.open();
  short.binary(encodeLiveReady('home-1', 1));
  short.serverClose(1011);
  await advance(29_999);
  assert.equal(harness.sockets.length, 1);
  await advance(1);
  const recovered = harness.sockets[1];
  assert.ok(recovered);
  recovered.open();
  const next = runtimeSnapshot(2);
  recovered.binary(encodeLiveRuntimeEvent(runtimeEvent(next), next));
  recovered.serverClose(4401);
  await advance(1000);
  assert.equal(refreshes.at(-1), true);
  assert.equal(harness.sockets.length, 3);
  assert.match(harness.connections[2]?.url ?? '', /after_sequence=2/u);
  harness.sockets[2]?.serverClose(1011);
  stream.stop();
  await advance(60_000);
  assert.equal(harness.sockets.length, 3);
});

test('failed recovery backs off HTTP without reopening the socket and an idle subscription recovers', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.parse('2026-07-21T00:00:00Z')});
  t.mock.method(performance, 'now', () => Date.now());
  const harness = socketHarness();
  let attempts = 0;
  let offline = true;
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1', initialSnapshot: runtimeSnapshot(),
    accessToken: async () => 'token',
    fullResync: async () => {
      attempts++;
      if (offline) throw new Error('HTTP offline.');
      return runtimeSnapshot();
    },
    handlers: {onSnapshot: () => {}}, socketFactory: harness.factory,
  });
  t.after(() => stream.stop());
  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    await tick();
  }
  await tick();
  harness.sockets[0]?.binary(encodeLiveReady('wrong-home', 1));
  await tick();
  for (let second = 0; second < 60; second++) await advance(1000);
  assert.equal(attempts, 6);
  assert.equal(harness.sockets.length, 1);
  offline = false;
  await advance(1000);
  assert.equal(attempts, 7);
  await advance(1000);
  assert.match(harness.connections[1]?.url ?? '', /after_sequence=1/u);
  const idle = harness.sockets[1];
  assert.ok(idle);
  idle.open();
  idle.binary(encodeLiveReady('home-1', 1));
  await advance(30_000);
  idle.serverClose(1011);
  await advance(1000);
  assert.equal(harness.sockets.length, 3);
  const rotating = harness.sockets[2];
  assert.ok(rotating);
  rotating.open();
  rotating.binary(encodeLiveReady('home-1', 1));
  await advance(690_000);
  assert.equal(rotating.closeCalls[0]?.code, 1000);
  await advance(1000);
  assert.equal(harness.sockets.length, 4);
});

test('failed resync retains HTTP recovery and stop fences its late completion', async t => {
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  let attempts = 0;
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1', initialSnapshot: runtimeSnapshot(),
    accessToken: async () => 'token',
    fullResync: async () => {
      if (++attempts === 1) throw new Error('HTTP unavailable');
      return pending.promise;
    },
    handlers: {onSnapshot: value => snapshots.push(value)},
    socketFactory: harness.factory, reconnectDelayMilliseconds: 1,
  });
  t.after(() => stream.stop());
  await tick();
  harness.sockets[0]!.binary(encodeLiveReady('wrong-home', 1));
  await t.waitFor(() => assert.equal(attempts, 2), connectionWait);
  assert.equal(harness.sockets.length, 1);
  t.mock.timers.enable({apis: ['setTimeout']});
  stream.stop();
  pending.resolve(runtimeSnapshot(9));
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(snapshots.length, 0);
  assert.equal(harness.sockets.length, 1);
});

test('idle pairing expires at the latest offer and never disconnects a newly paired controller', async t => {
  const now = Date.parse('2026-07-20T00:00:00Z');
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now});
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1',
    initialSnapshot: runtimeSnapshot(), accessToken: async () => 'token',
    fullResync: async () => { throw new Error('No resync required.'); },
    handlers: {onSnapshot: value => snapshots.push(value)}, socketFactory: harness.factory,
  });
  t.after(() => stream.stop());
  await tick();
  const socket = harness.sockets[0];
  assert.ok(socket);
  socket.open();
  socket.binary(encodeLiveReady('home-1', 1));
  const pending = (sequence: number, timeout: number) => {
    const base = runtimeSnapshot(sequence);
    const updated: RuntimeSnapshot = {...base, edge: {...base.edge, id: null, edgeId: '', state: 'pairing',
      online: false, leaseExpiresAt: null, pairingExpiresAt: new Date(now + timeout).toISOString()}};
    socket.binary(encodeLiveRuntimeEvent(runtimeEvent(updated), updated));
  };
  pending(2, 5_000);
  pending(3, 12_000);
  assert.equal(snapshots.at(-1)?.edge.pairingExpiresAt, new Date(now + 12_000).toISOString());
  t.mock.timers.tick(11_999);
  assert.equal(snapshots.at(-1)?.edge.state, 'pairing');
  t.mock.timers.tick(1);
  assert.equal(snapshots.at(-1)?.edge.state, 'unpaired');
  assert.equal(snapshots.at(-1)?.edge.pairingExpiresAt, undefined);
  assert.equal(snapshots.at(-1)?.eventSequence, 3);
  pending(4, 15_000);
  const online = runtimeSnapshot(5);
  socket.binary(encodeLiveRuntimeEvent(runtimeEvent(online), online));
  t.mock.timers.tick(3_000);
  assert.equal(snapshots.at(-1)?.edge.state, 'online');
  assert.equal(snapshots.at(-1)?.edge.pairingExpiresAt, undefined);
});

test('live correction receipts preserve queue order and never replace a reported headcount', async t => {
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1',
    initialSnapshot: runtimeSnapshot(), accessToken: async () => 'token',
    fullResync: async () => { throw new Error('No resync required.'); },
    handlers: {onSnapshot: value => snapshots.push(value)}, socketFactory: harness.factory,
  });
  t.after(() => stream.stop());
  await tick();
  const socket = harness.sockets[0];
  assert.ok(socket);
  socket.open();
  socket.binary(encodeLiveReady('home-1', 1));
  const report = runtimeSnapshot(2);
  const section = report.occupancy[0];
  assert.ok(section);
  const correction = {sectionId: section.sectionId, requestedCount: section.count + 1, worldRevision: report.worldRevision};
  const updated: RuntimeSnapshot = {...report, occupancyCorrections: [
    {...correction, correctionId: 'A'.repeat(43), status: 'rejected'},
    {...correction, correctionId: 'B'.repeat(43), status: 'queued'},
  ]};
  socket.binary(encodeLiveRuntimeEvent(runtimeEvent(updated), updated));
  assert.deepEqual(snapshots.at(-1)?.occupancyCorrections, updated.occupancyCorrections);
  assert.equal(snapshots.at(-1)?.occupancy[0]?.count, section.count);
});

test('an idle viewer expires health and lease independently, without inventing an event or a frame', async t => {
  const now = Date.parse('2026-07-20T00:00:00Z');
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now});
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1',
    initialSnapshot: runtimeSnapshot(), accessToken: async () => 'token',
    fullResync: async () => { throw new Error('No resync required.'); },
    handlers: {onSnapshot: value => snapshots.push(value)}, socketFactory: harness.factory,
  });
  t.after(() => stream.stop());
  await tick();
  const socket = harness.sockets[0];
  assert.ok(socket);
  socket.open();
  socket.binary(encodeLiveReady('home-1', 1));
  const fresh = runtimeSnapshot(2);
  const updated: RuntimeSnapshot = {
    ...fresh, lifecycleStatus: 'queued', appliedLifecycle: 'active', appliedConfigRevision: 1,
    edge: {...fresh.edge, leaseExpiresAt: new Date(now + 70_000).toISOString()},
    cameras: fresh.cameras.map(camera => ({...camera, lastFrameAt: null, state: 'degraded', healthIssue: 'inference_failed',
      eyeCalibrated: true, cloudInferenceEnabled: true, cloudInferenceActive: true,
      lastHealthAt: new Date(now).toISOString()})),
    lights: fresh.lights.map(light => ({...light, managed: true, entityId: 'light.rebound'})),
  };
  socket.binary(encodeLiveRuntimeEvent(runtimeEvent(updated), updated));
  const first = snapshots[0];
  assert.ok(first);
  assert.equal(first.home.appliedLifecycle, 'active');
  assert.equal(first.lifecycleStatus, 'queued');
  assert.equal(first.cameras[0]?.lastFrameAt, null);
  assert.equal(first.cameras[0]?.eyeCalibrated, true);
  assert.equal(first.cameras[0]?.cloudInferenceActive, true);
  assert.equal(first.cameras[0]?.healthIssue, 'inference_failed');
  const match = liveGroups(first, true, 'inference entry').rows[0]?.readings[0];
  assert.equal(match?.issue, 'Local inference failed');
  assert.equal(match?.open?.target, 'camera-1');
  assert.equal(first.lights[0]?.entityId, 'light.rebound');
  t.mock.timers.tick(59_999);
  assert.equal(snapshots.length, 1);
  t.mock.timers.tick(1);
  assert.equal(snapshots.at(-1)?.cameras[0]?.cloudInferenceActive, null);
  assert.equal(snapshots.at(-1)?.cameras[0]?.healthIssue, 'inference_failed', 'last report survives expiry');
  assert.equal(snapshots.at(-1)?.edge.state, 'online');
  t.mock.timers.tick(10_000);
  assert.equal(snapshots.at(-1)?.edge.state, 'offline');
  assert.equal(snapshots.at(-1)?.eventSequence, 2);
  stream.stop();
  t.mock.timers.tick(180_000);
  assert.equal(snapshots.length, 3);
});

test('a forbidden socket confirms access over HTTP and retains the last snapshot through a network outage', async t => {
  const harness = socketHarness();
  const errors: Error[] = [];
  const snapshots: RuntimeSnapshot[] = [];
  let attempts = 0;
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: 'home-1', initialSnapshot: runtimeSnapshot(),
    accessToken: async () => 'token',
    fullResync: async () => {
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      return runtimeSnapshot(2);
    },
    handlers: {onSnapshot: snapshot => snapshots.push(snapshot), onError: error => errors.push(error)},
    socketFactory: harness.factory, reconnectDelayMilliseconds: 1,
  });
  t.after(() => stream.stop());
  await tick();
  harness.sockets[0]?.serverClose(4403);
  await t.waitFor(() => assert.equal(harness.sockets.length, 2), connectionWait);
  assert.equal(attempts, 2);
  assert.equal(errors.length, 1);
  assert.deepEqual(snapshots.map(snapshot => snapshot.eventSequence), [2]);
  assert.match(harness.connections[1]?.url ?? '', /after_sequence=2/);
});

test('missing eye-height proof stays unconfirmed across HTTP and binary live snapshots', async t => {
  const harness = socketHarness();
  const snapshots: RuntimeSnapshot[] = [];
  const base = runtimeSnapshot();
  const camera = base.cameras[0];
  assert.ok(camera);
  const initial = {...base, lights: [], cameras: [{...camera, eyeCalibrated: null}]};
  assert.equal(liveGroups(initial, true).count, 1);
  const stream = new HomeLiveStream({
    endpoint: 'https://control.example.test', homeId: base.homeId, initialSnapshot: initial,
    accessToken: async () => 'token',
    fullResync: async () => { throw new Error('Unexpected resync'); },
    handlers: {onSnapshot: snapshot => snapshots.push(snapshot)}, socketFactory: harness.factory,
  });
  t.after(() => stream.stop());
  await tick();
  const socket = harness.sockets[0];
  assert.ok(socket);
  socket.open();
  socket.binary(encodeLiveReady(base.homeId, base.eventSequence));
  const cases = [
    [null, 'Eye height unconfirmed'], [true, 'Ready'], [null, 'Eye height unconfirmed'],
    [false, 'Floor only'], [true, 'Ready'], [undefined, 'Eye height unconfirmed'],
  ] as const;
  for (const [index, [proof, fit]] of cases.entries()) {
    const next: RuntimeSnapshot = {...runtimeSnapshot(base.eventSequence + index + 1), lights: [],
      cameras: [proof === undefined ? camera : {...camera, eyeCalibrated: proof}]};
    socket.binary(encodeLiveRuntimeEvent(runtimeEvent(next), next));
    const decoded = snapshots.at(-1);
    assert.ok(decoded);
    assert.equal(decoded.eventSequence, next.eventSequence);
    assert.equal(liveGroups(decoded, false).rows[0]?.readings[0]?.values[1], fit);
    assert.equal(liveGroups(decoded, true).count, proof === true ? 0 : 1);
    assert.equal(decoded.cameras[0]?.eyeCalibrated, proof ?? null);
    assert.equal(liveGroups(next, false).rows[0]?.readings[0]?.values[1], fit, 'HTTP and live agree');
  }
});

test('issue filtering leads with failures without dropping the original live readings', () => {
  const snapshot = runtimeSnapshot();
  const [camera] = snapshot.cameras;
  const [light] = snapshot.lights;
  const [section] = snapshot.occupancy;
  assert.ok(camera && light && section);
  const mixed: RuntimeSnapshot = {...snapshot,
    cameras: [{...camera, eyeCalibrated: true}, {...camera, id: 'back', name: 'Yard', calibrated: false}],
    occupancy: [{...section, confidence: 'uncertain'}],
    lights: [...snapshot.lights, {...light, connected: false, displayName: 'Lobby'},
      {...light, reportedState: 'unknown', displayName: 'Kitchen'}]};
  const withPrivateData = {...mixed, invitation: 'hidden-invitation',
    cameras: mixed.cameras.map(c => ({...c, source: 'rtsp://secret'}))};
  const saved = exportStatus(withPrivateData);
  assert.match(saved, /Kitchen/);
  assert.doesNotMatch(saved, /secret|hidden-invitation/);
  const all = liveGroups(mixed, false);
  assert.equal(all.count, 5);
  assert.deepEqual(all.rows[0]?.readings.map(c => c.name), ['Yard', 'Entry']);
  assert.equal(all.rows[0]?.readings[0]?.issue, 'Needs calibration');
  assert.deepEqual(all.rows[0]?.readings[1]?.values, ['online', 'Ready']);
  const flagged = liveGroups(mixed, true);
  assert.equal(flagged.count, all.count);
  assert.match(flagged.rows[0]?.title ?? '', /1 of 2/);
  assert.deepEqual(flagged.rows[0]?.readings.map(c => c.name), ['Yard']);
  assert.deepEqual(flagged.rows[1]?.readings[0]?.values, ['1', 'uncertain']);
  assert.deepEqual(flagged.rows[2]?.readings.map(l => l.issue), ['Mismatch', 'Disconnected', 'No reading']);
  assert.deepEqual(flagged.rows[2]?.readings[0]?.values.slice(0, 2), ['off', 'on']);
  assert.equal(all.rows[3]?.readings.length, 1);
  assert.equal(flagged.rows.length, 3);
  assert.deepEqual(flagged.rows.map(row => [row.readings[0]?.open?.key, row.readings[0]?.open?.target]),
    [['cameras', 'back'], ['occupancy', section.sectionId], ['lights', 'hall-light']]);
  assert.equal(all.rows[3]?.readings[0]?.open, undefined);
  assert.equal(mixed.cameras[0]?.name, 'Entry');
});
