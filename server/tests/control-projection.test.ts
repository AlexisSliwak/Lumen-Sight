import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {Pool} from 'pg';
import {createControlPlane} from '../app.js';
import {sha256} from '../security.js';
import type {RuntimeEvent} from '../../shared/contracts.js';
import {
  appendEdgeCommand, ControlRepository, edgeCommandPayloadDigest, emptyControlState, findEdgeCommand,
  firstPendingEdgeCommand, PostgresStatePersistence, updatePendingEdgeCommand,
  type EdgeDraft, type HomeRecord, type IdempotencyRecord,
} from '../store.js';
import {applyRecords, recordChanges, type PersistedRow} from '../control-records.js';

const databaseUrl = process.env.LUMEN_AUDIT_TEST_DATABASE_URL;
const stamp = '2026-11-01T00:00:00.000Z';

function change(id: string, sequence: number): RuntimeEvent {
  return {homeId: id, sequence, kind: 'edge.changed', worldRevision: 2, configRevision: 3,
    occurredAt: stamp, payload: {state: 'online'}};
}

function home(id: string, count = 3): HomeRecord {
  return {
    summary: {id, householdId: 'house', name: id, role: 'owner', lifecycle: 'shadow',
      worldRevision: 2, configRevision: 3, eventSequence: count, createdAt: stamp, updatedAt: stamp},
    snapshotDigest: null,
    edge: {homeId: id, id: 'edge-' + id, state: 'online', lastSeenAt: stamp,
      leaseExpiresAt: '2099-12-01T00:00:00.000Z', version: null, architecture: null},
    cameras: [], occupancy: [], zones: [], lights: [], discoveries: [],
    events: Array.from({length: count}, (_, index) => change(id, index + 1)),
  };
}

function receipt(id: string, key: string): IdempotencyRecord {
  return {userId: 'edge:edge-' + id, scope: 'publication', key, requestHash: 'stored',
    statusCode: 200, response: {id}, createdAt: stamp, event: change(id, 3)};
}

function initial() {
  const state = emptyControlState();
  state.homes = [{...home('A'), publicationReceipt: receipt('A', 'publish')}, home('B')];
  state.households = [{id: 'house', name: 'House', createdAt: stamp}];
  state.memberships = [{householdId: 'house', userId: 'owner', role: 'owner'}];
  state.edgeCredentials = ['A', 'B'].map(id => ({homeId: id, edgeId: 'edge-' + id, credentialHash: 'test-' + id,
    publicKey: 'fixture', createdAt: stamp, revokedAt: null}));
  state.edgeCommands = ['A', 'B', 'A'].map((id, i) => ({
    edgeId: 'edge-' + id, homeId: id, idempotencyKey: 'command-' + i, expectedConfigRevision: 3,
    command: {action: 'home.sync', payload: {id}}, createdAt: stamp, completedAt: null, result: null,
  }));
  state.idempotency = [receipt('A', 'replay')];
  return state;
}

function advance(draft: EdgeDraft, id: string) {
  const current = draft.homes[0];
  assert.ok(current);
  assert.equal(draft.homes.length, 1);
  assert.equal(current.summary.id, id);
  const sequence = current.summary.eventSequence + 1;
  draft.homes[0] = {...current, summary: {...current.summary, eventSequence: sequence},
    events: [...current.events, change(id, sequence)].slice(-3)};
  return sequence;
}

test('edge writes share immutable journals without exposing another property or retaining failed changes', async () => {
  const repository = new ControlRepository();
  await repository.initialize();
  await repository.mutate(state => Object.assign(state, initial()));
  await assert.rejects(repository.mutateEdge('edge-A', draft => {
    assert.equal(draft.homes.length, 1);
    assert.equal(draft.edgeCredentials.length, 1);
    Object.assign(draft.homes[0]?.summary ?? {}, {id: 'B'});
  }), TypeError);
  await assert.rejects(repository.mutateEdge('edge-A', draft => {
    draft.homes[0] = home('B');
  }), /ownership/u);
  await assert.rejects(repository.mutateEdge('edge-A', draft => {
    assert.deepEqual(draft.edgeCommands.map(c => c.idempotencyKey), ['command-0', 'command-2']);
    draft.edgeSequences.push({edgeId: 'edge-A', homeId: 'B', lastSequence: 4});
  }), /different property/u);
  assert.deepEqual(repository.read(state => state), initial());
  await repository.close();
});

test('one changed home and one appended event require two records even at the history limit', () => {
  const old = initial();
  old.homes = [home('A', 2048), home('B', 2048)];
  const state = structuredClone(old);
  const updated = home('A', 2049);
  state.homes[0] = {...updated, events: updated.events.slice(1)};
  const patch = recordChanges(old, state);
  assert.deepEqual(patch.entries.map(row => [row.collection, row.ordinal]), [['events', 2049], ['homes', 0]]);
  assert.deepEqual(patch.trim, [{collection: 'events', owner: 'A', first: 2, end: 2050}]);
  const updates: PersistedRow[] = [{revision: '42', collection: 'sizes', ordinal: '0', owner: '', body: patch.sizes},
    ...patch.entries.map(row => ({...row, revision: '42', ordinal: String(row.ordinal)}))];
  assert.deepEqual(applyRecords(old, updates), state);
  assert.equal(old.homes[0]?.events[0]?.sequence, 1);
  assert.throws(() => applyRecords(old, updates.filter(row => row.collection !== 'events')), /event scope/u);
  assert.throws(() => applyRecords(old, updates.map(row => row.collection === 'events'
    ? {...row, owner: 'B'} : row)), /Invalid persisted event/u);
});

async function isolated(run: (pool: Pool, replica: Pool, connect: () => Pool) => Promise<void>) {
  const schema = 'lumen_projection_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({connectionString: databaseUrl});
  const options = {connectionString: databaseUrl, options: '-c search_path=' + schema};
  const primary = new Pool(options);
  const replica = new Pool(options);
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await run(primary, replica, () => new Pool(options));
  } finally {
    await Promise.all([primary.end(), replica.end()]);
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
}

test('atomic backfill validates old state, fences retired writers and supports a verified downgrade', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const persistence = new PostgresStatePersistence('postgresql://unused', {pool});
  const second = new PostgresStatePersistence('postgresql://unused', {pool: peer});
  const state = initial();
  await pool.query(`CREATE TABLE control_state (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton), state JSONB NOT NULL,
    version BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('INSERT INTO control_state (state, version) VALUES ($1, 41)',
    [JSON.stringify({...state, homes: [home('A'), home('A')]})]);
  await assert.rejects(persistence.initialize(), /duplicate key/u);
  assert.equal((await pool.query('SELECT version FROM control_state WHERE state IS NOT NULL')).rows[0].version, '41');
  assert.equal((await pool.query("SELECT to_regclass('control_records') AS projection")).rows[0].projection, null);
  const foreign = {...home('A'), events: [change('B', 3)]};
  await pool.query('UPDATE control_state SET state = $1', [JSON.stringify({...state, homes: [foreign]})]);
  await assert.rejects(persistence.initialize(), /check constraint/u);
  const invalid = {...home('A'), events: [{...change('A', 3), configRevision: 1.5}]};
  await pool.query('UPDATE control_state SET state = $1', [JSON.stringify({...state, homes: [invalid]})]);
  await assert.rejects(persistence.initialize(), /Incompatible legacy event history/u);
  await pool.query('UPDATE control_state SET state = $1', [JSON.stringify(state)]);
  await Promise.all([persistence.initialize(), second.initialize()]);
  assert.deepEqual(await persistence.load(), {version: 41, state});
  await assert.rejects(pool.query('UPDATE control_state SET state = $1', [JSON.stringify(state)]), /column .*state/u);
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  assert.equal(await repository.mutateEdge('edge-A', draft => advance(draft, 'A')), 4);
  const changed = await persistence.load();
  assert.ok(changed);
  assert.equal(changed.version, 42);
  assert.equal(changed.state.homes[0]?.publicationReceipt?.key, 'publish');
  assert.deepEqual(changed.state.homes[1], state.homes[1]);
  assert.deepEqual((await pool.query('SELECT state FROM control_state_export')).rows[0].state, changed.state);
  assert.equal((await pool.query('SELECT FROM control_records WHERE revision = 42')).rowCount, 2);
  const restore = await readFile('server/maintenance/restore-001.sql', 'utf8');
  await pool.query("UPDATE control_state SET sizes = sizes || '{\"homes\": 3}'::jsonb");
  const client = await pool.connect();
  try {
    await assert.rejects(client.query(restore), /export is incomplete/u);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  await pool.query("UPDATE control_state SET sizes = sizes || '{\"homes\": 2}'::jsonb");
  assert.deepEqual(await persistence.load(), changed);
  await pool.query(restore);
  assert.deepEqual((await pool.query('SELECT state FROM control_state')).rows[0].state, changed.state);
  await second.initialize();
  assert.deepEqual(await second.load(), changed);
}));

test('replicas preserve disjoint updates, serialize same-home writes and reauthorize stale command retries', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const a = new PostgresStatePersistence('postgresql://unused', {pool});
  const b = new PostgresStatePersistence('postgresql://unused', {pool: peer});
  const first = new ControlRepository(a);
  const second = new ControlRepository(b);
  await Promise.all([first.initialize(), second.initialize()]);
  await first.mutate(state => Object.assign(state, initial()));
  await Promise.all([first.mutateEdge('edge-A', draft => advance(draft, 'A')),
    second.mutateEdge('edge-B', draft => advance(draft, 'B'))]);
  const sequences = await Promise.all([first.mutateEdge('edge-A', draft => advance(draft, 'A')),
    second.mutateEdge('edge-A', draft => advance(draft, 'A'))]);
  assert.deepEqual(sequences.sort(), [5, 6]);

  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stale = first.mutateEdge('edge-A', async draft => {
    if (draft.edgeCredentials[0]?.revokedAt) throw new Error('Writer revoked');
    started.resolve();
    await resume.promise;
    advance(draft, 'A');
    draft.idempotency.push(receipt('A', 'stale'));
    draft.edgeCommands.splice(0, 1);
  });
  await started.promise;
  await second.mutate(state => {
    state.edgeCredentials = state.edgeCredentials.map(c => c.homeId === 'A' ? {...c, revokedAt: stamp} : c);
    state.memberships = [];
  });
  resume.resolve();
  await assert.rejects(stale, /Writer revoked/u);
  await first.refresh();
  const committed = await a.load();
  assert.ok(committed);
  assert.deepEqual(first.read(state => state), committed.state);
  assert.deepEqual(committed.state.homes.map(h => h.events.map(e => e.sequence)), [[4, 5, 6], [2, 3, 4]]);
  assert.deepEqual(committed.state.memberships, []);
  assert.deepEqual(committed.state.edgeCommands, initial().edgeCommands);
  assert.deepEqual(committed.state.idempotency, [receipt('A', 'replay')]);

  await second.mutate(state => {
    state.homes.reverse();
    state.idempotency = [];
    state.edgeCommands.splice(1, 1);
  });
  await first.refresh();
  assert.deepEqual(first.read(state => state), (await a.load())?.state);
  await second.mutate(state => { state.homes = state.homes.filter(h => h.summary.id === 'B'); });
  await first.refresh();
  assert.deepEqual(first.read(state => state), (await a.load())?.state);
  assert.equal((await pool.query("SELECT FROM control_records WHERE owner = 'A'")).rowCount, 0);
}));

test('PostgreSQL startup respects replacement loaders and their writable snapshots', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const assigned = initial();
  const inherited = initial();
  const storage = new PostgresStatePersistence('postgresql://unused', {pool});
  storage.load = async () => ({state: assigned, version: 1});
  class CustomStorage extends PostgresStatePersistence {
    override async load() { return {state: inherited, version: 1}; }
  }
  const custom = new CustomStorage('postgresql://unused', {pool: peer});
  for (const [source, state] of [[storage, assigned], [custom, inherited]] as const) {
    const reader = new ControlRepository(source);
    await reader.initialize();
    assert.deepEqual(reader.read(snapshot => snapshot), state);
    const head = () => reader.edgeDispatch(['edge-A']).get('edge-A')?.commands[0]?.idempotencyKey;
    assert.equal(head(), 'command-0');
    state.edgeCommands.shift();
    assert.equal(head(), 'command-2');
  }
}));

test('startup and replica updates protect nested JSON while direct loads remain detached and writable', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const writer = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool}));
  const storage = new PostgresStatePersistence('postgresql://unused', {pool: peer});
  const reader = new ControlRepository(storage);
  await writer.initialize();
  await writer.mutate(state => Object.assign(state, initial()));
  await reader.initialize();
  assert.deepEqual(reader.project('A', state => state.homes[0]?.zones), []);
  for (const active of [true, false]) {
    await writer.mutateEdge('edge-A', draft => {
      const current = draft.homes[0];
      assert.ok(current);
      draft.homes[0] = {
        ...current,
        worldConfiguration: {
          schemaVersion: 3, propertyBoundaryConfirmed: true, cameras: [], portals: [],
          sections: [{id: 's', coverage: 'covered', occupancyPolicy: 'direct', confirmed: true}],
          zones: [{id: 'z', sectionId: 's', confirmed: true, fixtureIds: ['lamp']}],
          fixtures: [{id: 'lamp', entityBindingId: 'light.porch', location: 'indoor',
            managed: true, zoneIds: ['z']}],
        },
        zones: [{
          id: 'z', homeId: 'A', name: 'Porch', sectionId: 's', transition: active ? 'on' : 'off',
          active, reasons: active ? ['direct_visibility'] : [],
        }],
      };
    });
    await reader.refresh();
    const loaded = await storage.load();
    const zone = loaded?.state.homes[0]?.zones[0];
    assert.ok(zone);
    assert.equal(Reflect.set(zone.reasons, 0, 'manual_override'), true);
    const restarted = new ControlRepository(storage);
    await restarted.initialize();
    for (const repository of [reader, restarted]) {
      repository.project('A', state => {
        const current = state.homes[0]?.zones[0];
        const fixture = state.homes[0]?.worldConfiguration?.fixtures[0];
        assert.ok(current && fixture);
        assert.equal(Reflect.set(fixture.zoneIds, 0, 'other'), false);
        assert.equal(Reflect.set(current.reasons, 0, 'manual_override'), false);
        assert.deepEqual(current.reasons, active ? ['direct_visibility'] : []);
        assert.equal(current.active, active);
      });
      assert.deepEqual(repository.read(state => state), writer.read(state => state));
    }
  }
}));

test('a disjoint commit merges once and refreshes both home cursors before the next read', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const a = new PostgresStatePersistence('postgresql://unused', {pool});
  const first = new ControlRepository(a);
  const second = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool: peer}));
  await Promise.all([first.initialize(), second.initialize()]);
  await first.mutate(state => {
    Object.assign(state, initial());
    state.edgeSequences = ['A', 'B'].map(id => ({homeId: id, edgeId: 'edge-' + id, lastSequence: 3}));
  });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let attempts = 0;
  const update = (draft: EdgeDraft, id: string) => {
    assert.equal(draft.edgeSequences.length, 1);
    const record = draft.edgeSequences[0];
    assert.equal(record?.homeId, id);
    assert.ok(record);
    draft.edgeSequences[0] = {...record, lastSequence: advance(draft, id)};
  };
  const pending = first.mutateEdge('edge-A', async draft => {
    attempts++;
    update(draft, 'A');
    started.resolve();
    await resume.promise;
  });
  await started.promise;
  await second.mutateEdge('edge-B', draft => update(draft, 'B'));
  resume.resolve();
  await pending;
  assert.equal(attempts, 1);
  const committed = await a.load();
  assert.ok(committed);
  assert.equal(committed.version, 3);
  assert.deepEqual(committed.state.edgeSequences.map(row => row.lastSequence), [4, 4]);
  assert.deepEqual(first.read(state => state), committed.state);
  await second.refresh();
  assert.deepEqual(second.read(state => state), committed.state);
}));

test('membership changes invalidate a pending command before its receipt and audit become visible', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const a = new PostgresStatePersistence('postgresql://unused', {pool});
  const first = new ControlRepository(a);
  const second = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool: peer}));
  await Promise.all([first.initialize(), second.initialize()]);
  const retained = await first.mutate(state => Object.assign(state, initial()));
  assert.throws(() => retained.memberships.pop(), TypeError);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pending = first.mutateCommand('A', async draft => {
    if (!draft.memberships.some(member => member.userId === 'owner')) throw new Error('Membership revoked');
    assert.deepEqual(draft.homes.map(current => current.summary.id), ['A']);
    started.resolve();
    await resume.promise;
    draft.idempotency.push(receipt('A', 'forbidden'));
    draft.audit.push(audit(0));
    advance(draft, 'A');
  });
  await started.promise;
  await second.mutateCommand(undefined, draft => { draft.memberships.length = 0; });
  resume.resolve();
  await assert.rejects(pending, /Membership revoked/u);
  await first.refresh();
  const committed = await a.load();
  assert.deepEqual(committed, {version: 2, state: {...initial(), memberships: []}});
  assert.deepEqual(first.read(state => state), committed.state);
}));

function audit(index: number) {
  return {id: String(index), actorId: 'owner', householdId: 'house', homeId: 'A',
    occurredAt: stamp, action: 'user.command', metadata: {index}};
}

test('prefix eviction preserves skipped replica versions, reset and reordering for both journals', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const a = new PostgresStatePersistence('postgresql://unused', {pool});
  const first = new ControlRepository(a);
  const second = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool: peer}));
  await Promise.all([first.initialize(), second.initialize()]);
  await first.mutate(state => {
    Object.assign(state, initial());
    state.idempotency = Array.from({length: 100}, (_, i) => receipt('A', String(i)));
    state.audit = Array.from({length: 100}, (_, i) => audit(i));
  });
  await second.refresh();
  for (const i of [100, 101, 102]) {
    await first.mutateCommand('A', draft => {
      draft.audit.splice(0, 10);
      draft.audit.push(audit(i));
      draft.idempotency.splice(0, 10);
      draft.idempotency.push(receipt('A', String(i)));
    });
    assert.equal((await pool.query('SELECT FROM control_records WHERE revision = $1', [i - 98])).rowCount, 2);
  }
  await second.refresh();
  const retained = Array.from({length: 73}, (_, i) => String(30 + i));
  assert.deepEqual(second.read(state => state.audit.map(entry => entry.id)), retained);
  assert.deepEqual(second.read(state => state.idempotency.map(entry => entry.key)), retained);
  await first.mutateCommand('A', state => { state.audit = []; state.idempotency = []; });
  await first.mutateCommand('A', state => {
    state.audit.push(audit(7), audit(3));
    state.idempotency.push(receipt('A', 'z'), receipt('A', 'x'));
  });
  await first.mutateCommand('A', state => { state.audit.reverse(); state.idempotency.reverse(); });
  await second.refresh();
  const expected = {...initial(), audit: [audit(3), audit(7)], idempotency: [receipt('A', 'x'), receipt('A', 'z')]};
  assert.deepEqual(second.read(state => state), expected);
  assert.deepEqual((await a.load())?.state, expected);
  assert.deepEqual((await pool.query('SELECT state FROM control_state_export')).rows[0].state, expected);
}));

test('a restarted HTTP coordinator replays a heartbeat once and rejects a revoked writer', {
  skip: !databaseUrl,
}, () => isolated(async (pool, _, connect) => {
  const storage = new PostgresStatePersistence('postgresql://unused', {pool});
  const administrator = new ControlRepository(storage);
  await administrator.initialize();
  await administrator.mutate(state => {
    Object.assign(state, initial());
    state.edgeCredentials = state.edgeCredentials.map(row => ({...row, credentialHash: sha256(row.credentialHash)}));
  });
  const launch = () => createControlPlane({
    repository: new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool: connect()})),
    config: {
      host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1:8787',
      signingSecret: 'test-signing-secret-with-at-least-32-bytes',
      environment: 'test', allowInMemoryDependencies: true,
    },
  });
  const instance = await launch();
  const heartbeat = (app: typeof instance, version = '1') => app.inject({
    method: 'POST', url: '/api/v2/edges/edge-A/heartbeat', payload: {version},
    headers: {authorization: 'Edge test-A', 'idempotency-key': 'same-heartbeat'},
  });
  let expected: unknown;
  try {
    const result = await heartbeat(instance);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['idempotency-replayed'], 'false');
    assert.equal(result.json<{event_sequence: number}>().event_sequence, 4);
    expected = result.json<unknown>();
  } finally {
    await instance.close();
  }
  const restarted = await launch();
  try {
    const duplicate = await heartbeat(restarted);
    assert.equal(duplicate.statusCode, 200, duplicate.body);
    assert.equal(duplicate.headers['idempotency-replayed'], 'true');
    assert.deepEqual(duplicate.json<unknown>(), expected);
    assert.equal((await heartbeat(restarted, '2')).statusCode, 409);
    const committed = await storage.load();
    assert.equal(committed?.version, 2);
    assert.deepEqual(committed.state.homes[1], initial().homes[1]);
    assert.equal(committed.state.homes[0]?.events.length, 4);
    await administrator.mutateCommand('A', draft => {
      draft.edgeCredentials = draft.edgeCredentials.map(row => row.homeId === 'A' ? {...row, revokedAt: stamp} : row);
    });
    assert.equal((await heartbeat(restarted)).statusCode, 401);
    assert.equal((await storage.load())?.version, 3);
  } finally {
    await restarted.close();
  }
}));

test('a rejected or retried write preserves the confirmed replica head without revealing its draft', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const writer = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool}));
  const reader = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool: peer}));
  await writer.initialize();
  await writer.mutate(state => Object.assign(state, initial()));
  await reader.initialize();
  const head = () => reader.edgeDispatch(['edge-A'], 1).get('edge-A')?.commands[0];
  assert.equal(head()?.idempotencyKey, 'command-0');
  await writer.mutateEdge('edge-A', draft => {
    const current = firstPendingEdgeCommand(draft, 'edge-A', 'A');
    assert.ok(current);
    updatePendingEdgeCommand(draft, current, {dispatchStarted: true});
  });
  await assert.rejects(reader.mutateCommand('A', draft => {
    const current = findEdgeCommand(draft, 'edge-A', 'command-0');
    assert.ok(current?.dispatchStarted);
    updatePendingEdgeCommand(draft, current, {completedAt: stamp, result: {ok: false}});
    throw new Error('local operation rejected');
  }), /local operation rejected/);
  assert.equal(head()?.dispatchStarted, true);
  assert.equal(head()?.completedAt, null);
  let attempts = 0;
  await reader.mutateCommand('A', async draft => {
    const current = firstPendingEdgeCommand(draft, 'edge-A', 'A');
    assert.ok(current);
    if (++attempts === 1) {
      await writer.mutateEdge('edge-A', own => {
        const command = firstPendingEdgeCommand(own, 'edge-A', 'A');
        assert.ok(command);
        updatePendingEdgeCommand(own, command, {completedAt: stamp, result: {ok: true}});
      });
    } else {
      assert.equal(current.idempotencyKey, 'command-2');
      assert.deepEqual(findEdgeCommand(draft, 'edge-A', 'command-0')?.result, {ok: true});
    }
    updatePendingEdgeCommand(draft, current, {dispatchStarted: true});
  });
  assert.equal(attempts, 2);
  assert.equal(head()?.idempotencyKey, 'command-2');
  assert.equal(head()?.dispatchStarted, true);
}));

test('replica command indexes follow reservations, results, append, reordering and missed revisions', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const writer = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool}));
  const reader = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool: peer}));
  await writer.initialize();
  await writer.mutate(state => Object.assign(state, initial()));
  await reader.initialize();
  const head = () => reader.edgeDispatch(['edge-A'], 1).get('edge-A')?.commands[0];
  const reserve = (repository: ControlRepository) => repository.mutateEdge('edge-A', draft => {
    const command = firstPendingEdgeCommand(draft, 'edge-A', 'A');
    assert.ok(command);
    updatePendingEdgeCommand(draft, command, {dispatchStarted: true});
  });
  const complete = (repository: ControlRepository) => repository.mutateEdge('edge-A', draft => {
    const command = firstPendingEdgeCommand(draft, 'edge-A', 'A');
    assert.ok(command?.dispatchStarted);
    updatePendingEdgeCommand(draft, command, {completedAt: stamp, result: {ok: true}});
  });
  assert.equal(head()?.idempotencyKey, 'command-0');
  await reserve(writer);
  await reader.refresh();
  assert.equal(head()?.dispatchStarted, true);
  await complete(reader);
  assert.equal(head()?.idempotencyKey, 'command-2');
  await writer.mutateCommand('A', draft => {
    const previous = findEdgeCommand(draft, 'edge-A', 'command-0');
    assert.equal(previous?.completedAt, stamp);
    assert.equal(previous?.command.payload, null);
    const tail = findEdgeCommand(draft, 'edge-A', 'command-2');
    assert.ok(tail);
    appendEdgeCommand(draft, {...tail, idempotencyKey: 'next'});
  });
  await reader.refresh();
  assert.deepEqual(reader.edgeDispatch(['edge-A']).get('edge-A')?.commands.map(row => row.idempotencyKey),
    ['command-2', 'next']);
  await reserve(writer);
  await complete(writer);
  await reader.refresh();
  assert.equal(head()?.idempotencyKey, 'next');
  // A different command at the same ordinal must not reuse its predecessor's key.
  await writer.mutateCommand('A', draft => {
    const tail = draft.edgeCommands.pop();
    assert.ok(tail);
    draft.edgeCommands.push({...tail, idempotencyKey: 'replacement'});
  });
  await reader.refresh();
  assert.equal(head()?.idempotencyKey, 'replacement');
  await reader.mutateCommand('A', draft => {
    assert.equal(findEdgeCommand(draft, 'edge-A', 'next'), undefined);
    assert.equal(findEdgeCommand(draft, 'edge-A', 'replacement')?.completedAt, null);
  });
  await writer.mutateCommand('A', draft => {
    draft.edgeCommands.reverse();
  });
  await reader.refresh();
  assert.equal(head()?.idempotencyKey, 'replacement');
  assert.deepEqual(reader.read(state => state.edgeCommands), writer.read(state => state.edgeCommands));
}));

test('a queued edge command replays identical payload bytes and compacts to the same digest after restart', {
  skip: !databaseUrl,
}, () => isolated(async (pool, peer) => {
  const first = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool}));
  const storage = new PostgresStatePersistence('postgresql://unused', {pool: peer});
  const restarted = new ControlRepository(storage);
  await first.initialize();
  const payload = {configRevision: 2, reason: 'calibration_rejected', rejectedCommandKey: 'rejected',
    nested: [{sourceRevision: 3, id: 'camera'}]};
  await first.mutateCommand(undefined, draft => {
    Object.assign(draft, initial());
    draft.edgeCommands = [{
      edgeId: 'edge-A', homeId: 'A', idempotencyKey: 'repair', expectedConfigRevision: 1,
      command: {action: 'config.reconcile', payload}, createdAt: stamp, completedAt: null, result: null,
    }];
  });
  const encoded = (repository: ControlRepository) => JSON.stringify(
    repository.edgeDispatch(['edge-A']).get('edge-A')?.commands[0]?.command.payload);
  assert.equal(encoded(first), JSON.stringify(payload));
  await restarted.initialize();
  assert.equal(encoded(restarted), encoded(first));
  await restarted.mutateEdge('edge-A', draft => {
    const command = draft.edgeCommands[0];
    assert.ok(command);
    draft.edgeCommands[0] = {...command, completedAt: stamp, result: {ok: true}};
  });
  assert.equal((await storage.load())?.state.edgeCommands[0]?.payloadDigest, edgeCommandPayloadDigest(payload));
}));

test('an absent or regressed clock cannot silently authorize cached property requests', {
  skip: !databaseUrl,
}, () => isolated(async (pool) => {
  const repository = new ControlRepository(new PostgresStatePersistence('postgresql://unused', {pool}));
  await repository.initialize();
  await repository.mutate(state => Object.assign(state, initial()));
  await pool.query('UPDATE control_state SET version = 0, shared_version = 0');
  await assert.rejects(repository.refresh(), /version regressed/u);
  await pool.query('DELETE FROM control_state');
  assert.equal(await repository.ready(), false);
  await assert.rejects(repository.refresh(), /Invalid repository version/u);
  await assert.rejects(repository.initialize(), /Invalid repository version/u);
}));
