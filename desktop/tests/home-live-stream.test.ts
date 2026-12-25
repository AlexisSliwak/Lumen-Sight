import {liveGroups} from '../desktop-workspace.js';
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

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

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

test('issue filtering leads with failures without dropping the original live readings', () => {
  const snapshot = runtimeSnapshot();
  const mixed: RuntimeSnapshot = {...snapshot,
    cameras: [...snapshot.cameras, {...snapshot.cameras[0]!, id: 'back', name: 'Yard', calibrated: false}],
    occupancy: [{...snapshot.occupancy[0]!, confidence: 'uncertain'}],
    lights: [...snapshot.lights, {...snapshot.lights[0]!, connected: false, displayName: 'Lobby'},
      {...snapshot.lights[0]!, reportedState: 'unknown', displayName: 'Kitchen'}]};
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
    [['cameras', 'back'], ['occupancy', snapshot.occupancy[0]!.sectionId], ['lights', 'hall-light']]);
  assert.equal(all.rows[3]?.readings[0]?.open, undefined);
  assert.equal(mixed.cameras[0]?.name, 'Entry');
});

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

test('binary home stream resumes exact sequences and refreshes authentication on reconnect', async () => {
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
    lights: [{
      ...baseUpdate.lights[0]!,
      reportedState: 'on',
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
  assert.ok(states.includes('live'));

  harness.sockets[0]!.serverClose(4401);
  await delay(10);
  assert.deepEqual(tokenRequests, [false, true]);
  assert.equal(harness.sockets.length, 2);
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

test('sequence, revision, and home-scope violations force complete resyncs', async () => {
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
  await tick();
  harness.sockets[0]!.open();
  harness.sockets[0]!.binary(encodeLiveReady('home-1', 1));

  const skipped = runtimeSnapshot(3);
  harness.sockets[0]!.binary(
    encodeLiveRuntimeEvent(runtimeEvent(skipped), skipped),
  );
  await delay(10);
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
  await delay(10);
  assert.equal(resyncs, 2);
  assert.equal(snapshots.at(-1)?.eventSequence, 10);
  assert.match(errors[1]?.message ?? '', /revision gap/u);

  harness.sockets[2]!.open();
  harness.sockets[2]!.binary(encodeLiveReady('another-home', 10));
  await delay(10);
  assert.equal(resyncs, 3);
  assert.equal(snapshots.at(-1)?.eventSequence, 12);
  assert.match(errors[2]?.message ?? '', /different home/u);
  stream.stop();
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

test('ManagedHomeClient refreshes an expired token before opening its live socket', async () => {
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
  for (
    let attempt = 0;
    attempt < 20 && harness.connections.length === 0;
    attempt += 1
  ) {
    await delay(5);
  }
  assert.deepEqual(refreshBodies.map((value) => JSON.parse(value)), [
    {refresh_token: 'valid-refresh'},
  ]);
  assert.equal(harness.connections[0]!.authorization, 'Bearer fresh-access');
  assert.equal(
    (await sessions.load('https://control.example.test')).tokens?.refreshToken,
    'rotated-refresh',
  );
  stream.stop();
});
