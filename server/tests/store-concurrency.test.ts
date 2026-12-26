import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ControlRepository,
  MemoryStatePersistence,
  emptyControlState,
  compactCompletedEdgeCommands,
  edgeCommandPayloadDigest,
  pruneExpiredAuthorizations,
  type StatePersistence,
} from '../store.js';

test('dispatch projections isolate pending commands by current edge and home across writes and restart', async () => {
  const persistence = new MemoryStatePersistence();
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  await repository.mutate((state) => {
    for (const id of ['a', 'b']) state.homes.push({
      summary: {id, householdId: 'household', name: id, role: 'owner', lifecycle: 'shadow',
        worldRevision: 0, configRevision: 1, eventSequence: 0, createdAt: '', updatedAt: ''},
      edge: {id: `edge-${id}`, homeId: id, state: 'online', lastSeenAt: null,
        leaseExpiresAt: '2099-01-01T00:00:00Z', version: null, architecture: null},
      snapshotDigest: null, cameras: [], occupancy: [], zones: [], lights: [], discoveries: [], events: [],
    });
    for (const [key, edgeId, homeId, completedAt] of [
      ['first', 'edge-a', 'a', null], ['other', 'edge-b', 'b', null],
      ['completed', 'edge-a', 'a', '2026-01-01T00:00:00Z'],
      ['foreign', 'edge-a', 'b', null], ['last', 'edge-a', 'a', null],
    ] as const) state.edgeCommands.push({edgeId, homeId, idempotencyKey: key,
      expectedConfigRevision: 7, command: {action: 'home.sync', payload: {label: key}},
      createdAt: '', completedAt, result: null});
  });
  assert.equal(repository.edgeDispatch([]).size, 0);
  const batch = repository.edgeDispatch(['edge-a', 'edge-b', 'missing', 'edge-a']);
  assert.equal(batch.size, 2);
  const heads = repository.edgeDispatch(['edge-a', 'edge-b'], 1);
  assert.deepEqual(heads.get('edge-a')?.commands.map((command) => command.idempotencyKey), ['first']);
  assert.deepEqual(heads.get('edge-b')?.commands.map((command) => command.idempotencyKey), ['other']);
  const sent = new Map([['edge-a', 'first'], ['edge-b', 'first']]);
  const blocked = repository.edgeDispatch(['edge-a', 'edge-b'], 1, sent);
  assert.equal(blocked.get('edge-a')?.awaitingReceipt, true);
  assert.deepEqual(blocked.get('edge-a')?.commands, [], 'a sent head must not expose later revisions');
  assert.deepEqual(blocked.get('edge-a')?.edge, heads.get('edge-a')?.edge, 'still validate the lease');
  assert.deepEqual(blocked.get('edge-b'), heads.get('edge-b'), 'a different head is ready for delivery');
  assert.deepEqual(repository.edgeDispatch(['edge-a'], 1).get('edge-a'), heads.get('edge-a'),
    'a replacement connection must receive the original pending command');
  const first = batch.get('edge-a');
  assert.ok(first);
  assert.deepEqual(first.commands.map((command) => command.idempotencyKey), ['first', 'last']);
  assert.equal(first.commands[0]?.expectedConfigRevision, 7);
  assert.deepEqual(repository.edgeDispatch(['edge-a']).get('edge-a'), first);
  const expected = structuredClone(first);
  Object.assign(first.edge, {state: 'offline'});
  const payload = first.commands[0]?.command.payload;
  assert.ok(typeof payload === 'object' && payload !== null && 'label' in payload);
  payload.label = 'tampered';
  batch.delete('edge-b');
  assert.deepEqual(repository.edgeDispatch(['edge-a']).get('edge-a'), expected);
  const reopened = new ControlRepository(persistence);
  await reopened.initialize();
  assert.deepEqual(reopened.edgeDispatch(['edge-a']).get('edge-a'), expected);
  await repository.mutate((state) => {
    state.edgeCommands = state.edgeCommands.map((command) => command.idempotencyKey === 'first'
      ? {...command, completedAt: '2026-01-01T00:00:00Z'} : command);
    state.homes = state.homes.filter((home) => home.summary.id !== 'b');
  });
  await reopened.refresh();
  assert.equal(reopened.edgeDispatch(['edge-b']).size, 0);
  assert.deepEqual(reopened.edgeDispatch(['edge-a']).get('edge-a')?.commands.map((command) => command.idempotencyKey), ['last']);
  const replacement = reopened.edgeDispatch(['edge-a'], 1, sent).get('edge-a');
  assert.equal(replacement?.awaitingReceipt, undefined);
  assert.equal(replacement?.commands[0]?.idempotencyKey, 'last');
  await reopened.mutate(state => { state.edgeCommands = []; });
  const empty = reopened.edgeDispatch(['edge-a'], 1, sent).get('edge-a');
  assert.deepEqual(empty?.commands, []);
  assert.equal(empty?.awaitingReceipt, undefined, 'a withdrawn head must clear socket state');
  assert.deepEqual(expected.commands.map((command) => command.idempotencyKey), ['first', 'last']);
});

test('full repository reads still isolate callback changes and returned references', async () => {
  const repository = new ControlRepository();
  await repository.initialize();
  await repository.mutate((state) => state.households.push({id: 'a', name: 'Original', createdAt: ''}));
  const result = repository.read((state) => {
    state.households.push({id: 'b', name: 'Read-local', createdAt: ''});
    return state.households;
  });
  result.length = 0;
  assert.equal(repository.read((state) => state.households.length), 1);
});

test('projections scope homes, protect nested records and detach the selected result', async () => {
  const persistence = new MemoryStatePersistence();
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  await repository.mutate(state => {
    state.memberships.push({userId: 'user', householdId: 'household', role: 'viewer'});
    for (const id of ['a', 'b']) state.homes.push({
      summary: {id, householdId: 'household', name: id, role: 'owner', lifecycle: 'shadow',
        worldRevision: 0, configRevision: 1, eventSequence: 1, createdAt: '', updatedAt: ''},
      edge: {id: null, homeId: id, state: 'offline', lastSeenAt: null,
        leaseExpiresAt: null, version: null, architecture: null},
      snapshotDigest: null, cameras: [], occupancy: [], zones: [], lights: [], discoveries: [],
      events: [{homeId: id, sequence: 1, kind: 'edge.changed', worldRevision: 0,
        configRevision: 1, occurredAt: '', payload: {label: id}}],
    });
  });
  const ids = (homeId?: string) => repository.project(homeId, state => state.homes.map(home => home.summary.id));
  assert.deepEqual(ids(), ['a', 'b']);
  assert.deepEqual(ids('b'), ['b']);
  assert.deepEqual(ids('absent'), []);
  const select = () => repository.project('b', state => {
    const home = state.homes[0];
    const member = state.memberships[0];
    const payload = home?.events[0]?.payload;
    assert.ok(home && member && typeof payload === 'object' && payload !== null);
    assert.throws(() => Object.assign(payload, {label: 'edited'}), TypeError);
    assert.throws(() => Object.assign(member, {role: 'owner'}), TypeError);
    assert.throws(() => state.memberships.pop(), TypeError);
    return {summary: home.summary, payload, member};
  });
  const result = select();
  const original = select();
  Object.assign(result.summary, {name: 'changed'});
  Object.assign(result.payload, {label: 'changed'});
  Object.assign(result.member, {role: 'owner'});
  assert.deepEqual(select(), original);

  const replica = new ControlRepository(persistence);
  await replica.initialize();
  await replica.mutate(state => {
    state.homes = state.homes.filter(home => home.summary.id === 'a');
    state.memberships = [];
  });
  await repository.refresh();
  assert.deepEqual(ids(), ['a']);
  assert.deepEqual(ids('b'), []);
  assert.deepEqual(repository.project('a', state => state.memberships), []);
  assert.equal(original.summary.name, 'b');
  assert.deepEqual(original.payload, {label: 'b'});
  assert.equal(original.member.role, 'viewer');
  await replica.close();
  await repository.close();
});

test('home reads retain isolated authorization and property state across writes, refresh and restart', async () => {
  const persistence = new MemoryStatePersistence();
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  await repository.mutate((state) => {
    state.users.push({id: 'user', email: 'fixture@example.test',
      password: {algorithm: 'argon2id', salt: 'fixture', digest: 'fixture', memory: 1, passes: 1, parallelism: 1},
      totpSecretCiphertext: 'fixture', totpVerified: true, recoveryCodeHashes: [], disabled: false, createdAt: ''});
    state.refreshSessions.push({id: 'session', userId: 'user', refreshHash: 'fixture',
      expiresAt: '2099-01-01T00:00:00Z', revokedAt: null, createdAt: ''});
    state.memberships.push({userId: 'user', householdId: 'household', role: 'owner'});
    for (const id of ['a', 'b']) state.homes.push({
      summary: {id, householdId: 'household', name: id, role: 'owner', lifecycle: 'shadow',
        worldRevision: 0, configRevision: 1, eventSequence: 1, createdAt: '', updatedAt: ''},
      edge: {id: `edge-${id}`, homeId: id, state: 'offline', lastSeenAt: null,
        leaseExpiresAt: null, version: null, architecture: null},
      snapshotDigest: null, cameras: [], occupancy: [], zones: [], lights: [], discoveries: [],
      events: [{homeId: id, sequence: 1, kind: 'edge.changed', worldRevision: 0,
        configRevision: 1, occurredAt: '', payload: {label: id}}],
    });
  });
  const expected = repository.read((state) => ({users: state.users,
    refreshSessions: state.refreshSessions, memberships: state.memberships,
    homes: state.homes.filter((home) => home.summary.id === 'a')}));
  assert.deepEqual(repository.readHome('a', (state) => state), expected);
  const worlds = repository.worldAccess('a');
  assert.deepEqual(worlds.homes.map((home) => Object.keys(home).sort()), [['edge', 'snapshotDigest', 'summary']]);
  assert.deepEqual(worlds.homes.map((home) => home.summary.id), ['a']);
  Object.assign(worlds.homes[0]?.summary ?? {}, {name: 'Edited world metadata'});
  assert.deepEqual(repository.worldAccess('absent').homes, []);
  assert.deepEqual(repository.edgeAccess('edge-b').homes.map((home) => home.summary.id), ['b']);
  assert.deepEqual(Object.keys(repository.edgeAccess('edge-b')).sort(), ['edgeCredentials', 'homes']);
  const catalog = repository.homeDirectory();
  assert.deepEqual(catalog.homes.map(home => home.summary.id), ['a', 'b']);
  Object.assign(catalog.homes[0]?.summary ?? {}, {name: 'Edited catalog copy'});
  catalog.memberships.length = 0;
  const account = repository.accountDirectory();
  account.refreshSessions.length = 0;
  assert.equal(repository.homeDirectory().homes[0]?.summary.name, 'a');
  assert.equal(repository.homeDirectory().memberships.length, 1);
  assert.equal(repository.accountDirectory().refreshSessions.length, 1);
  const runtimeExpected = {...expected, homes: expected.homes.map((home) => ({
    summary: home.summary, edge: home.edge, cameras: home.cameras,
    occupancy: home.occupancy, zones: home.zones, lights: home.lights,
  }))};
  assert.deepEqual(repository.readHomeRuntime('a', (state) => state), runtimeExpected);
  const runtimeDetached = repository.readHomeRuntime('a', (state) => {
    const home = state.homes[0];
    assert.ok(home);
    Object.assign(home.summary, {name: 'Runtime callback mutation'});
    Object.assign(home.edge, {state: 'online'});
    Object.assign(state.users[0]?.password ?? {}, {digest: 'changed'});
    Object.assign(state.refreshSessions[0] ?? {}, {revokedAt: 'changed'});
    state.memberships.length = 0;
    return state;
  });
  runtimeDetached.homes.length = 0;
  assert.deepEqual(repository.readHomeRuntime('a', (state) => state), runtimeExpected);
  assert.deepEqual(repository.readHomeRuntime('missing', (state) => state.homes), []);
  const detached = repository.readHome('a', (state) => {
    state.users.length = 0;
    state.refreshSessions.length = 0;
    state.memberships.length = 0;
    const home = state.homes[0];
    assert.ok(home);
    Object.assign(home.summary, {name: 'Changed by callback'});
    Object.assign(home.events[0]?.payload ?? {}, {label: 'Changed by callback'});
    return state;
  });
  detached.homes.length = 0;
  assert.deepEqual(repository.readHome('a', (state) => state), expected);
  assert.deepEqual(repository.readHome('missing', (state) => state.homes), []);
  const replica = new ControlRepository(persistence);
  await replica.initialize();
  assert.deepEqual(replica.readHome('a', (state) => state), expected);
  assert.deepEqual(replica.readHomeRuntime('a', (state) => state), runtimeExpected);
  await replica.mutate((state) => {
    state.refreshSessions = state.refreshSessions.map((session) => ({...session, revokedAt: '2026-09-21T00:00:00Z'}));
    state.memberships = [];
    state.homes = state.homes.filter((home) => home.summary.id !== 'a');
  });
  await repository.refresh();
  assert.equal(repository.readHomeRuntime('a', (state) => state.refreshSessions[0]?.revokedAt), '2026-09-21T00:00:00Z');
  assert.deepEqual(repository.readHomeRuntime('a', (state) => state.memberships), []);
  assert.deepEqual(repository.readHomeRuntime('a', (state) => state.homes), []);
  assert.equal(repository.readHomeRuntime('b', (state) => state.homes[0]?.summary.id), 'b');
  assert.equal(repository.readHome('a', (state) => state.refreshSessions[0]?.revokedAt), '2026-09-21T00:00:00Z');
  assert.deepEqual(repository.readHome('a', (state) => state.memberships), []);
  assert.deepEqual(repository.readHome('a', (state) => state.homes), []);
  assert.equal(repository.readHome('b', (state) => state.homes[0]?.summary.id), 'b');
  assert.equal(expected.homes[0]?.summary.name, 'a');
});

test('completed command compaction retains identity, order and discovery status across restart', async () => {
  const state = emptyControlState();
  const payload = {catalog: 'fixture'.repeat(10_000), revision: 3};
  state.edgeCommands = [null, '2026-09-13T00:00:00Z', '2026-09-13T00:00:01Z'].map(
    (completedAt, index) => ({edgeId: 'edge', homeId: 'home', idempotencyKey: `key-${index}`,
      expectedConfigRevision: 3, command: {action: 'camera.discover', payload},
      createdAt: '2026-09-12T00:00:00Z', completedAt,
      result: index === 2 ? {ok: false, error: {code: 'failed'}} : {cameras: ['large result']}}));
  const pending = structuredClone(state.edgeCommands[0]);
  compactCompletedEdgeCommands(state);
  assert.deepEqual(state.edgeCommands[0], pending);
  assert.deepEqual(state.edgeCommands.map((record) => record.idempotencyKey), ['key-0', 'key-1', 'key-2']);
  for (const record of state.edgeCommands.slice(1)) {
    assert.equal(record.command.payload, null);
    assert.equal(record.payloadDigest, edgeCommandPayloadDigest(payload));
    assert.equal(record.expectedConfigRevision, 3);
    assert.equal(record.homeId, 'home');
  }
  assert.deepEqual(state.edgeCommands[1]?.result, {ok: true});
  assert.deepEqual(state.edgeCommands[2]?.result, {ok: false});
  assert.notEqual(edgeCommandPayloadDigest({...payload, revision: 4}), state.edgeCommands[1]?.payloadDigest);
  const compacted = structuredClone(state);
  compactCompletedEdgeCommands(state);
  assert.deepEqual(state, compacted);
  const persistence = new MemoryStatePersistence();
  await persistence.save(state, 0);
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  assert.deepEqual(repository.read((saved) => saved.edgeCommands), state.edgeCommands);
});

test('conditional loads omit unchanged snapshots and preserve unconditional writer reads', async () => {
  const persistence = new MemoryStatePersistence();
  assert.equal(await persistence.load(0), undefined);
  const state = emptyControlState();
  state.households.push({id: 'a', name: 'A', createdAt: '2026-01-01T00:00:00Z'});
  await persistence.save(state, 0);
  assert.equal(await persistence.load(1), undefined);
  assert.equal(await persistence.load(2), undefined);
  const changed = await persistence.load(0);
  assert.ok(changed);
  assert.equal(changed.version, 1);
  changed.state.households.length = 0;
  assert.equal((await persistence.load())?.state.households.length, 1);
});

test('refresh retains a newer local commit when an earlier load completes late', async () => {
  const backing = new MemoryStatePersistence();
  let release: (() => void) | undefined;
  let loaded: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { loaded = resolve; });
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  let delayRefresh = false;
  let failRefresh = false;
  const persistence: StatePersistence = {
    initialize: () => backing.initialize(),
    load: async (afterVersion) => {
      if (afterVersion !== undefined && failRefresh) throw new Error('offline');
      const value = await backing.load(afterVersion);
      if (afterVersion !== undefined && delayRefresh) {
        loaded?.();
        await delayed;
      }
      return value;
    },
    save: (state, version) => backing.save(state, version),
    ready: () => backing.ready(),
    close: () => backing.close(),
  };
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  const external = emptyControlState();
  external.households.push({id: 'external', name: 'External', createdAt: ''});
  await backing.save(external, 0);
  delayRefresh = true;
  const refresh = repository.refresh();
  await started;
  await repository.mutate((draft) => {
    draft.households.push({id: 'local', name: 'Local', createdAt: ''});
  });
  release?.();
  await refresh;
  assert.deepEqual(repository.read((state) => state.households.map((home) => home.id)),
    ['external', 'local']);
  delayRefresh = false;
  failRefresh = true;
  await assert.rejects(repository.refresh(), /offline/u);
  failRefresh = false;
  await repository.refresh();
  assert.equal(repository.read((state) => state.households.length), 2);
  await repository.close();
});

test('repositories retry a version conflict without losing another replica mutation', async () => {
  const persistence = new MemoryStatePersistence();
  const first = new ControlRepository(persistence);
  const second = new ControlRepository(persistence);
  await Promise.all([first.initialize(), second.initialize()]);
  try {
    await Promise.all([
      first.mutate(async (state) => {
        await Promise.resolve();
        state.households.push({
          id: 'household-a',
          name: 'A',
          createdAt: '2026-01-01T00:00:00.000Z',
        });
      }),
      second.mutate(async (state) => {
        await Promise.resolve();
        state.households.push({
          id: 'household-b',
          name: 'B',
          createdAt: '2026-01-01T00:00:00.000Z',
        });
      }),
    ]);

    await Promise.all([first.refresh(), second.refresh()]);
    assert.deepEqual(
      first.read((state) => state.households.map((value) => value.id).sort()),
      ['household-a', 'household-b'],
    );
    assert.deepEqual(
      second.read((state) => state.households.map((value) => value.id).sort()),
      ['household-a', 'household-b'],
    );
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});


test('expiry pruning preserves current authority and completed replay records', () => {
  const state = emptyControlState();
  const now = Date.parse('2026-09-13T12:00:00Z');
  for (const delta of [-1, 0, 1]) {
    const expiresAt = new Date(now + delta).toISOString();
    const id = String(delta);
    state.refreshSessions.push({id, userId: 'user', refreshHash: id,
      expiresAt, revokedAt: null, createdAt: '2026-09-01T00:00:00Z'});
    state.deviceAuthorizations.push({deviceCodeHash: id, userCode: id,
      userId: 'user', expiresAt, consumedAt: null});
    state.totpChallenges.push({id, userId: 'user', expiresAt, consumedAt: null});
    state.edgePairings.push({id, homeId: 'home', codeHash: id, expiresAt, consumedAt: null});
    state.invitations.push({id, householdId: 'household', email: 'guest@example.test',
      role: 'viewer', codeHash: id, expiresAt, consumedAt: null,
      createdBy: 'user', createdAt: '2026-09-01T00:00:00Z'});
  }
  state.idempotency.push({userId: 'user', scope: 'operation', key: 'key', requestHash: 'hash',
    statusCode: 200, response: {}, createdAt: '2026-09-01T00:00:00Z'});
  pruneExpiredAuthorizations(state, now);
  for (const records of [state.refreshSessions, state.deviceAuthorizations,
    state.totpChallenges, state.edgePairings, state.invitations]) {
    assert.equal(records.length, 1);
    assert.equal(records[0]?.expiresAt, new Date(now + 1).toISOString());
  }
  assert.equal(state.idempotency.length, 1);
});
