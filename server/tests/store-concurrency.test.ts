import assert from 'node:assert/strict';
import test from 'node:test';
import type {LightRuntimeState, ZoneRuntimeState} from '../../shared/contracts.js';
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

test('retained command drafts and shallow-frozen input cannot modify committed memory snapshots', async () => {
  const persistence = new MemoryStatePersistence();
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  const nested = {name: 'committed'};
  const retained = await repository.mutateCommand(undefined, state => {
    state.audit.push({id: 'entry', actorId: 'actor', householdId: null, homeId: null,
      action: 'test', occurredAt: '', metadata: Object.freeze({nested})});
    return state.audit;
  });
  assert.throws(() => retained.pop(), TypeError);
  assert.throws(() => { nested.name = 'outside'; }, TypeError);
  await assert.rejects(repository.mutateCommand(undefined, state => {
    state.audit.length = 0;
    throw new Error('cancel');
  }), /cancel/u);
  const saved = await persistence.load();
  assert.ok(saved);
  assert.deepEqual(saved.state.audit[0]?.metadata, {nested: {name: 'committed'}});
  saved.state.audit.pop();
  assert.equal(repository.read(state => state.audit.length), 1);
  assert.equal((await persistence.load())?.state.audit.length, 1);

  const direct = emptyControlState();
  const mutable = {id: 'direct', name: 'Original', createdAt: ''};
  direct.households.push(mutable);
  Object.freeze(direct);
  await persistence.save(direct, saved.version);
  mutable.name = 'Changed';
  direct.households.length = 0;
  await repository.refresh();
  assert.equal(repository.read(state => state.households[0]?.name), 'Original');
});

test('memory snapshots exclude hidden and symbol-keyed aliases like structuredClone', async () => {
  const repository = new ControlRepository();
  await repository.initialize();
  const hidden = {name: 'private'};
  const key = Symbol('extra');
  const metadata = Object.defineProperty({label: 'visible', [key]: hidden}, 'extra', {value: hidden});
  await repository.mutate(state => {
    state.audit.push({id: 'event', actorId: 'actor', householdId: null, homeId: null,
      action: 'test', occurredAt: '', metadata});
  });
  hidden.name = 'changed';
  const check = (value: unknown) => {
    assert.ok(value && typeof value === 'object');
    assert.deepEqual(Reflect.ownKeys(value), ['label']);
  };
  repository.project(undefined, state => check(state.audit[0]?.metadata));
  await repository.mutateCommand(undefined, state => check(state.audit[0]?.metadata));
  assert.deepEqual(repository.read(state => state.audit[0]?.metadata), {label: 'visible'});
});

async function checkSnapshotIsolation(persistence: StatePersistence) {
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  const recorded = new Date('2026-01-01T00:00:00Z');
  const bytes = new Uint8Array([1, 2]);
  const expected = structuredClone({recorded, bytes});
  await repository.mutate(state => {
    state.audit.push({id: 'event', actorId: 'actor', householdId: null, homeId: null,
      action: 'test', occurredAt: '', metadata: {recorded, bytes}});
  });
  recorded.setUTCFullYear(2030);
  bytes.fill(255);
  const change = (metadata: unknown) => {
    assert.ok(metadata && typeof metadata === 'object' && 'recorded' in metadata &&
      metadata.recorded instanceof Date && 'bytes' in metadata && metadata.bytes instanceof Uint8Array);
    metadata.recorded.setUTCFullYear(2031);
    metadata.bytes.fill(0);
  };
  repository.project(undefined, state => change(state.audit[0]?.metadata));
  const replica = new ControlRepository(persistence);
  await replica.initialize();
  replica.project(undefined, state => change(state.audit[0]?.metadata));
  assert.deepEqual(replica.read(state => state.audit[0]?.metadata), expected);
  await assert.rejects(repository.mutateCommand(undefined, state => {
    change(state.audit[0]?.metadata);
    throw new Error('abort');
  }), /abort/u);
  assert.deepEqual(repository.read(state => state.audit[0]?.metadata), expected);
  await repository.mutateCommand(undefined, state => { state.households.push({id: 'h', name: 'H', createdAt: ''}); });
  assert.deepEqual((await persistence.load())?.state.audit[0]?.metadata, expected);
  await repository.close();
}

test('memory commits detach mutable built-ins from callbacks and later operations', () =>
  checkSnapshotIsolation(new MemoryStatePersistence()));

test('incremental stores also detach mutable built-ins from the committed refresh base', () => {
  const backing = new MemoryStatePersistence();
  return checkSnapshotIsolation({
    initialize: () => backing.initialize(),
    load: version => backing.load(version),
    changes: version => backing.changes(version),
    save: (state, version) => backing.save(state, version),
    ready: () => backing.ready(),
    close: () => backing.close(),
  });
});

test('warm refresh isolates new journal rows from a frozen incremental snapshot', async () => {
  const recorded = new Date('2026-01-01T00:00:00Z');
  const metadata = Object.defineProperty({recorded, [Symbol('extra')]: 1}, 'hidden', {value: 'private'});
  const row = {id: 'entry', actorId: 'actor', householdId: null, homeId: null,
    action: 'test', occurredAt: '', metadata};
  const repository = new ControlRepository({
    async initialize() {},
    async load() { return undefined; },
    async changes(version, base) {
      if (version > 0) return undefined;
      const audit = [...base.audit, row];
      Object.freeze(audit);
      return {state: Object.freeze({...base, audit}), version: 1};
    },
    async save() { throw new Error('read only'); },
    async ready() { return true; },
    async close() {},
  });
  await repository.initialize();
  assert.equal(repository.project(undefined, state => state.audit.length), 0);
  await repository.refresh();
  repository.project(undefined, state => {
    const value = state.audit[0]?.metadata;
    assert.ok(value && typeof value === 'object' && 'recorded' in value && value.recorded instanceof Date);
    assert.deepEqual(Reflect.ownKeys(value), ['recorded']);
    value.recorded.setUTCFullYear(2031);
  });
  assert.equal(recorded.getUTCFullYear(), 2026);
  assert.deepEqual(repository.read(state => state.audit[0]?.metadata), {recorded});
  await repository.close();
});

test('consecutive replica refreshes isolate each appended row across scoped reads', async () => {
  const entries = ['first', 'second'].map(id => ({id, actorId: 'actor', householdId: null,
    homeId: null, action: id, occurredAt: '', metadata: null}));
  const repository = new ControlRepository({
    async initialize() {},
    async load() { return undefined; },
    async changes(version, base) {
      const row = entries[version];
      return row ? {state: {...base, audit: [...base.audit, row]}, version: version + 1} : undefined;
    },
    async save() { throw new Error('read only'); },
    async ready() { return true; },
    async close() {},
  });
  await repository.initialize();
  assert.equal(repository.project(undefined, state => state.audit.length), 0);
  for (const row of entries) {
    await repository.refresh();
    assert.equal(repository.readHomeRuntime('missing', state => state.homes.length), 0);
    Reflect.set(row, 'action', 'changed after refresh');
  }
  assert.deepEqual(repository.read(state => state.audit.map(row => row.action)), ['first', 'second']);
  await repository.close();
});

test('memory snapshots preserve cycles and shared children without trusting shallow freezes', async () => {
  const repository = new ControlRepository();
  await repository.initialize();
  const value = {label: 'original'};
  const shared = Object.freeze({value});
  const cycle: {shared: typeof shared; next?: unknown} = {shared};
  cycle.next = cycle;
  await repository.mutateCommand(undefined, draft => {
    draft.audit.push({id: 'entry', actorId: 'actor', householdId: null, homeId: null,
      action: 'test', occurredAt: '', metadata: {cycle, shared}});
  });
  assert.throws(() => { value.label = 'edited'; }, TypeError);
  const copy = repository.project(undefined, state => state.audit[0]?.metadata);
  assert.ok(copy && typeof copy === 'object' && 'cycle' in copy && 'shared' in copy);
  const node = copy.cycle;
  assert.ok(node && typeof node === 'object' && 'next' in node && 'shared' in node);
  assert.equal(node.next, node);
  assert.equal(node.shared, copy.shared);
  assert.deepEqual(copy.shared, {value: {label: 'original'}});
  await repository.close();
});

function queuedCommand() {
  const state = emptyControlState();
  state.homes.push({
    summary: {id: 'h', householdId: 'hh', name: 'Home', role: 'owner', lifecycle: 'shadow',
      worldRevision: 0, configRevision: 1, eventSequence: 0, createdAt: '', updatedAt: ''},
    edge: {id: 'e', homeId: 'h', state: 'online', lastSeenAt: null, leaseExpiresAt: null,
      version: null, architecture: null},
    snapshotDigest: null, cameras: [], occupancy: [], zones: [], lights: [], discoveries: [], events: [],
  });
  const head = {edgeId: 'e', homeId: 'h', idempotencyKey: 'first', expectedConfigRevision: 1,
    command: {action: 'home.sync', payload: {}}, createdAt: '', completedAt: null, result: null};
  return {state, head};
}

for (const source of ['same', 'other'] as const) {
  test(`a public load returned by a replacement loader on the ${source} store stays mutable`, async () => {
    const {state, head} = queuedCommand();
    state.edgeCommands.push({...head, completedAt: 'done'});
    const backing = new MemoryStatePersistence();
    await backing.save(state, 0);
    const loaded = await backing.load();
    assert.ok(loaded);
    const adapter = source === 'same' ? backing : new MemoryStatePersistence();
    adapter.load = async () => loaded;
    const repository = new ControlRepository(adapter);
    await repository.initialize();
    assert.deepEqual(repository.edgeDispatch(['e'], 1).get('e')?.commands, []);
    loaded.state.edgeCommands[0] = head;
    assert.deepEqual(repository.edgeDispatch(['e'], 1).get('e')?.commands, [head]);
  });
}

test('a persistence subclass may retain a public load without inheriting a stale dispatch index', async () => {
  class RetainingStore extends MemoryStatePersistence {
    retained?: ReturnType<typeof emptyControlState>;

    override async load(version?: number) {
      const loaded = await super.load(version);
      if (loaded) this.retained = loaded.state;
      return loaded;
    }
  }
  const {state, head} = queuedCommand();
  state.edgeCommands.push({...head, completedAt: 'done'});
  const persistence = new RetainingStore();
  await persistence.save(state, 0);
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  assert.deepEqual(repository.edgeDispatch(['e'], 1).get('e')?.commands, []);
  assert.ok(persistence.retained);
  persistence.retained.edgeCommands[0] = head;
  assert.deepEqual(repository.edgeDispatch(['e'], 1).get('e')?.commands, [head]);
});

test('partial catalog writes preserve reordering, nested edits and explicit removal across refresh', async () => {
  const persistence = new MemoryStatePersistence();
  const writer = new ControlRepository(persistence);
  const reader = new ControlRepository(persistence);
  await writer.initialize();
  const home = queuedCommand().state.homes[0];
  assert.ok(home);
  const lights = ['a', 'b', 'c'].map((id): LightRuntimeState => ({
    id, homeId: 'h', displayName: id, entityId: 'light.' + id, classification: 'indoor',
    zoneIds: [id], inferredOccupancyEligible: false, managed: true, desiredOn: false,
    reportedState: 'off', connected: true, overrideMode: 'auto', lastReason: null, observedAt: null,
  }));
  const zones = lights.map(({id}): ZoneRuntimeState => ({
    id, homeId: 'h', name: id, sectionId: null, transition: 'off', active: false, reasons: [],
  }));
  await writer.mutate(draft => { draft.homes.push({...home, lights, zones}); });
  await reader.initialize();
  const catalog = () => reader.project('h', state => {
    const current = state.homes[0];
    assert.ok(current);
    return {lights: current.lights, zones: current.zones};
  });
  const original = catalog();
  const zoneIds = ['c', 'b'];
  await writer.mutateEdge('e', draft => {
    const current = draft.homes[0];
    assert.ok(current);
    const [a, b, c] = current.lights;
    const [first, second, third] = current.zones;
    assert.ok(a && b && c && first && second && third);
    draft.homes[0] = {...current, lights: [b, {...c, zoneIds, desiredOn: true}, a],
      zones: [second, {...third, active: true, transition: 'on', reasons: ['direct_visibility']}, first]};
  });
  assert.throws(() => zoneIds.pop(), TypeError);
  assert.deepEqual(catalog(), original);
  await reader.refresh();
  assert.deepEqual(catalog(), {
    lights: [lights[1], {...lights[2], zoneIds: ['c', 'b'], desiredOn: true}, lights[0]],
    zones: [zones[1], {...zones[2], active: true, transition: 'on', reasons: ['direct_visibility']}, zones[0]],
  });
  await writer.mutateEdge('e', draft => {
    const current = draft.homes[0];
    assert.ok(current);
    draft.homes[0] = {...current, lights: [], zones: []};
  });
  await reader.refresh();
  assert.deepEqual(catalog(), {lights: [], zones: []});
  await Promise.all([reader.close(), writer.close()]);
});

test('event eviction preserves changed payloads and isolates the retained snapshot', async () => {
  const repository = new ControlRepository();
  await repository.initialize();
  const {state} = queuedCommand();
  const event = (sequence: number, payload: unknown) => ({
    homeId: 'h', sequence, kind: 'edge.changed' as const, worldRevision: 0, configRevision: 1,
    occurredAt: '', payload,
  });
  const home = state.homes[0];
  assert.ok(home);
  await repository.mutate(draft => {
    draft.homes = [{...home, events: [event(1, 'old'), event(2, 'retained'), event(3, 'replaced')]}];
  });
  const bytes = new Uint8Array([1, 2]);
  await repository.mutateEdge('e', draft => {
    const current = draft.homes[0];
    const retained = current?.events[1];
    assert.ok(current && retained);
    draft.homes[0] = Object.freeze({...current, events: Object.freeze([
      retained, event(3, bytes), event(4, {note: 'new'}),
    ])});
  });
  bytes.fill(9);
  const expected = [event(2, 'retained'), event(3, new Uint8Array([1, 2])), event(4, {note: 'new'})];
  await assert.rejects(repository.mutateEdge('e', draft => {
    const payload = draft.homes[0]?.events[1]?.payload;
    assert.ok(payload instanceof Uint8Array);
    payload.fill(0);
    throw new Error('cancel');
  }), /cancel/u);
  assert.deepEqual(repository.project('h', draft => draft.homes[0]?.events), expected);
  await repository.close();
});

test('command pruning ignores stale deadlines on shallow-frozen adapter lists', async t => {
  const now = Date.parse('2026-09-13T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const expiresAt = new Date(now + 100).toISOString();
  const session = {id: 's', userId: 'user', refreshHash: 'hash', revokedAt: null, createdAt: '', expiresAt};
  const pairing = {id: 'p', homeId: 'h', codeHash: 'hash', consumedAt: null, expiresAt};
  const state = emptyControlState();
  state.refreshSessions.push(session);
  state.edgePairings.push(pairing);
  Object.freeze(state.refreshSessions);
  Object.freeze(state.edgePairings);
  pruneExpiredAuthorizations(state, now);
  session.expiresAt = pairing.expiresAt = new Date(now).toISOString();
  const repository = new ControlRepository({
    async initialize() {},
    async load() { return {state, version: 1}; },
    async changes() { return undefined; },
    async save() { return 2; },
    async ready() { return true; },
    async close() {},
  });
  await repository.initialize();
  await repository.mutateCommand(undefined, draft => {
    assert.deepEqual(draft.refreshSessions, []);
    assert.deepEqual(draft.edgePairings, []);
  });
  await repository.close();
});

test('unchanged session lists recheck replacement and session expiries at the deadline', async t => {
  const repository = new ControlRepository();
  await repository.initialize();
  const epoch = Date.parse('2026-09-13T12:00:00Z');
  let now = epoch;
  t.mock.method(Date, 'now', () => now);
  await repository.mutateCommand(undefined, draft => {
    draft.refreshSessions.push({id: 's', userId: 'user', refreshHash: 'hash', revokedAt: null,
      createdAt: '', expiresAt: new Date(epoch + 20).toISOString(), authenticatorReplacement: {
        id: 'replacement', currentFactorHash: 'current', totpSecretCiphertext: 'sealed',
        recoveryCodeHashes: [], expiresAt: new Date(epoch + 10).toISOString(),
      }});
  });
  const session = () => repository.mutateCommand(undefined, draft => draft.refreshSessions[0]);
  assert.equal((await session())?.authenticatorReplacement?.id, 'replacement');
  now = epoch + 9;
  assert.equal((await session())?.authenticatorReplacement?.id, 'replacement');
  now = epoch + 10;
  const updated = await session();
  assert.equal(updated?.id, 's');
  assert.equal(updated?.authenticatorReplacement, undefined);
  now = epoch + 19;
  assert.equal((await session())?.id, 's');
  now = epoch + 20;
  assert.equal(await session(), undefined);
  await repository.close();
});

test('a cold dispatch stops at the requested head and never visits unrelated payloads', async () => {
  const {state, head} = queuedCommand();
  state.edgeCommands.push(head, {...head, idempotencyKey: 'second',
    command: {action: 'home.sync', get payload(): never { throw new Error('unrelated payload'); }}});
  const persistence = new MemoryStatePersistence();
  persistence.load = async () => ({state, version: 1});
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  const first = repository.edgeDispatch(['e'], 1).get('e');
  assert.deepEqual(first?.commands, [head]);
  assert.equal(repository.edgeDispatch(['e'], 1, new Map([['e', 'first']])).get('e')?.awaitingReceipt, true);
});

test('dispatch rechecks the current writer and delivery order across telemetry, retry and completion', async t => {
  const persistence = new MemoryStatePersistence();
  const repository = new ControlRepository(persistence);
  const writer = new ControlRepository(persistence);
  await Promise.all([repository.initialize(), writer.initialize()]);
  await repository.mutate(state => {
    state.homes.push({
      summary: {id: 'h', householdId: 'hh', name: 'Home', role: 'owner', lifecycle: 'shadow',
        worldRevision: 0, configRevision: 0, eventSequence: 0, createdAt: '', updatedAt: ''},
      edge: {id: 'e', homeId: 'h', state: 'online', lastSeenAt: null, leaseExpiresAt: null,
        version: null, architecture: null},
      snapshotDigest: null, cameras: [], occupancy: [], zones: [], lights: [], discoveries: [], events: [],
    });
    for (let i = 0; i < 500; i++) {
      state.edgeCommands.push({edgeId: 'e', homeId: 'h', idempotencyKey: String(i),
        expectedConfigRevision: 0, command: {action: 'home.sync', payload: {index: i}},
        createdAt: '', completedAt: i === 20 || i === 499 ? null : 'done', result: null});
    }
  });
  // Instrument the built-in method. A per-instance replacement owns the
  // result and must stay on the uncached path tested above.
  const load = MemoryStatePersistence.prototype.load;
  let visits = 0;
  t.mock.method(MemoryStatePersistence.prototype, 'load', async function (
    this: MemoryStatePersistence, afterVersion?: number,
  ) {
    const snapshot = await load.call(this, afterVersion);
    const record = snapshot?.state.edgeCommands[0];
    if (record) {
      const completedAt = record.completedAt;
      Object.defineProperty(record, 'completedAt', {get() { visits++; return completedAt; }});
    }
    return snapshot;
  });
  const reader = new ControlRepository(persistence);
  await reader.initialize();
  const checkDispatch = (key: string) => {
    visits = 0;
    const first = reader.edgeDispatch(['e'], 1).get('e');
    assert.equal(first?.commands[0]?.idempotencyKey, key);
    assert.ok(visits > 0);
    visits = 0;
    assert.deepEqual(reader.edgeDispatch(['e'], 1).get('e'), first);
    assert.equal(visits, 0, 'a second dispatch must not revisit completed history');
  };
  checkDispatch('20');
  const head = () => repository.edgeDispatch(['e'], 1).get('e');
  assert.equal(head()?.commands[0]?.idempotencyKey, '20');
  assert.deepEqual(repository.edgeDispatch(['e']).get('e')?.commands.map(c => c.idempotencyKey), ['20', '499']);
  await repository.mutateEdge('e', draft => {
    const home = draft.homes[0];
    assert.ok(home);
    draft.homes[0] = {...home, edge: {...home.edge, state: 'offline'}};
  });
  assert.equal(head()?.edge.state, 'offline');
  assert.equal(repository.edgeDispatch(['e'], 1, new Map([['e', '20']])).get('e')?.awaitingReceipt, true);
  await writer.mutateEdge('e', draft => {
    const command = draft.edgeCommands[20];
    assert.ok(command);
    draft.edgeCommands[20] = {...command, completedAt: 'done'};
  });
  await repository.refresh();
  await reader.refresh();
  checkDispatch('499');
  assert.equal(head()?.commands[0]?.idempotencyKey, '499');
  await repository.mutateCommand('h', draft => {
    const home = draft.homes[0];
    assert.ok(home);
    draft.homes[0] = {...home, edge: {...home.edge, id: 'another'}};
  });
  assert.equal(head(), undefined);
  assert.deepEqual(repository.edgeDispatch(['another']).get('another')?.commands, []);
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
