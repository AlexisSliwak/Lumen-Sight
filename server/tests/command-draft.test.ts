import assert from 'node:assert/strict';
import test from 'node:test';
import {applyRecords, droppedRows, recordChanges, replacedCommand, type RecordsPatch} from '../control-records.js';
import {
  appendAudit, appendEdgeCommand, appendReceipt, ControlRepository, emptyControlState,
  edgeCommandPayloadDigest, findEdgeCommand, findReceipt, firstPendingEdgeCommand, hasPendingEdgeCommand,
  MemoryEventBus, MemoryStatePersistence, updatePendingEdgeCommand,
  readOnlyCollection,
  type AuditRecord, type ControlState, type EdgeCommandRecord, type HomeRecord, type IdempotencyRecord,
} from '../store.js';

const stamp = '2026-01-01T00:00:00Z';
const later = '2099-01-01T00:00:00Z';

function audit(id: number | string): AuditRecord {
  return {id: `audit-${id}`, actorId: 'user', householdId: 'house', homeId: 'home-a',
    action: 'test', occurredAt: stamp, metadata: {nested: {id}}};
}

function receipt(key: number | string, scope = 'scope', userId = 'user'): IdempotencyRecord {
  return {userId, scope, key: `key-${key}`, requestHash: 'hash', statusCode: 200,
    response: {nested: {key}}, createdAt: stamp};
}

function home(id: string): HomeRecord {
  return {
    summary: {id: `home-${id}`, householdId: 'house', name: id, role: 'owner', lifecycle: 'shadow',
      worldRevision: 0, configRevision: 1, eventSequence: 0, createdAt: stamp, updatedAt: stamp},
    edge: {id: `edge-${id}`, homeId: `home-${id}`, state: 'online', lastSeenAt: null,
      leaseExpiresAt: later, version: null, architecture: null},
    snapshotDigest: null, cameras: [], occupancy: [], zones: [], lights: [], discoveries: [], events: [],
  };
}

function seeded(rows: number): ControlState {
  return {
    ...emptyControlState(),
    homes: [home('a'), home('b')],
    users: [{id: 'user', email: 'user@example.test', password: {algorithm: 'argon2id', salt: '', digest: '', memory: 1, passes: 1, parallelism: 1},
      totpSecretCiphertext: '', totpVerified: true, recoveryCodeHashes: [], disabled: false, createdAt: stamp}],
    edgeSequences: [{edgeId: 'edge-a', homeId: 'home-a', lastSequence: 1}],
    edgeCommands: [{edgeId: 'edge-a', homeId: 'home-a', idempotencyKey: 'command',
      payloadDigest: 'digest', expectedConfigRevision: 1, command: {action: 'home.sync', payload: null},
      createdAt: stamp, completedAt: stamp, result: {ok: true}}],
    audit: Array.from({length: rows}, (_, index) => audit(index)),
    idempotency: Array.from({length: rows}, (_, index) => receipt(index)),
  };
}

function pendingCommand(key: string, writer = 'a'): EdgeCommandRecord {
  return {edgeId: 'edge-' + writer, homeId: 'home-' + writer, idempotencyKey: key,
    expectedConfigRevision: 1, dispatchStarted: false,
    command: {action: 'light.hold', payload: {id: 'light-' + key}},
    createdAt: stamp, completedAt: null, result: null};
}

test('reserving and completing a command keeps immutable retries, exact patches and queue order', async () => {
  const state = seeded(0);
  state.edgeCommands.push(pendingCommand('first', 'b'), pendingCommand('first'), pendingCommand('second'));
  const {persistence, repository} = await open(state);
  const dispatch = (edge = 'edge-a') => repository.edgeDispatch([edge], 1).get(edge)?.commands[0];
  const before = dispatch();
  assert.equal(before?.dispatchStarted, false);
  await repository.mutateEdge('edge-a', draft => {
    assert.equal(findEdgeCommand(draft, 'edge-b', 'first'), undefined);
    assert.equal(firstPendingEdgeCommand(draft, 'edge-b', 'home-b'), undefined);
  });
  await repository.mutateEdge('edge-a', draft => {
    const first = firstPendingEdgeCommand(draft, 'edge-a', 'home-a');
    assert.ok(first);
    assert.equal(first.idempotencyKey, 'first');
    updatePendingEdgeCommand(draft, first, {dispatchStarted: true});
  });
  const reserved = persistence.last;
  replay(reserved);
  assert.deepEqual(reserved.patch.entries.map(r => [r.collection, r.ordinal]), [['edgeCommands', 2]]);
  assert.equal(droppedRows(reserved.next.edgeCommands, reserved.prior.edgeCommands), undefined);
  assert.equal(reserved.prior.edgeCommands[2]?.dispatchStarted, false);
  assert.equal(dispatch()?.dispatchStarted, true);
  assert.equal(dispatch('edge-b')?.dispatchStarted, false);
  await repository.mutateEdge('edge-a', draft => {
    const first = findEdgeCommand(draft, 'edge-a', 'first');
    assert.ok(first?.dispatchStarted);
    updatePendingEdgeCommand(draft, first, {completedAt: later, result: {ok: false, message: 'rejected'}});
  });
  const settled = persistence.last;
  replay(settled);
  assert.deepEqual(settled.patch.entries.map(r => [r.collection, r.ordinal]), [['edgeCommands', 2]]);
  assert.equal(replacedCommand(settled.next.edgeCommands, settled.prior.edgeCommands), 2);
  assert.equal(replacedCommand(settled.next.edgeCommands, reserved.prior.edgeCommands), undefined);
  assert.equal(droppedRows(settled.next.edgeCommands, settled.prior.edgeCommands), undefined);
  assert.deepEqual(settled.prior.edgeCommands[2]?.command.payload, {id: 'light-first'});
  assert.equal(settled.prior.edgeCommands[2]?.completedAt, null);
  assert.deepEqual(settled.next.edgeCommands[2]?.result, {ok: false});
  assert.equal(settled.next.edgeCommands[2]?.command.payload, null);
  assert.equal(dispatch()?.idempotencyKey, 'second');
  assert.equal(dispatch('edge-b')?.idempotencyKey, 'first');
  await repository.mutateCommand('home-a', draft => {
    const first = findEdgeCommand(draft, 'edge-a', 'first');
    assert.equal(first?.completedAt, later);
    assert.equal(first?.payloadDigest, edgeCommandPayloadDigest({id: 'light-first'}));
    appendEdgeCommand(draft, pendingCommand('third'));
  });
  replay(persistence.last);
  assert.equal(dispatch()?.idempotencyKey, 'second');
});

test('mixed queue edits fall back to the scoped list and keep other writers intact', async () => {
  const state = seeded(0);
  state.edgeCommands.push(pendingCommand('same'), pendingCommand('same', 'b'), pendingCommand('tail'));
  const {persistence, repository} = await open(state);
  const foreign = persistence.last.next.edgeCommands[2];
  assert.ok(foreign);
  await assert.rejects(repository.mutateEdge('edge-a', draft => {
    updatePendingEdgeCommand(draft, foreign, {dispatchStarted: true});
  }), /current property queue/);
  await repository.mutateEdge('edge-a', draft => {
    const head = findEdgeCommand(draft, 'edge-a', 'same');
    assert.ok(head);
    updatePendingEdgeCommand(draft, head, {dispatchStarted: true});
    const staged = findEdgeCommand(draft, 'edge-a', 'same');
    assert.ok(staged?.dispatchStarted);
    assert.equal(head.dispatchStarted, false);
    updatePendingEdgeCommand(draft, staged, {completedAt: later, result: {ok: true}});
    assert.equal(firstPendingEdgeCommand(draft, 'edge-a', 'home-a')?.idempotencyKey, 'tail');
    draft.edgeCommands.splice(2, 0, pendingCommand('repair'));
  });
  replay(persistence.last);
  const {prior, next} = persistence.last;
  assert.equal(replacedCommand(next.edgeCommands, prior.edgeCommands), undefined);
  assert.deepEqual(next.edgeCommands.map(row => row.idempotencyKey), ['command', 'same', 'same', 'repair', 'tail']);
  assert.equal(next.edgeCommands[2], foreign);
  assert.equal(repository.edgeDispatch(['edge-a'], 1).get('edge-a')?.commands[0]?.idempotencyKey, 'repair');
});

test('duplicate keys preserve the first receipt and a rejection commits no speculative changes', async () => {
  const state = seeded(0);
  state.edgeCommands.push(pendingCommand('command'), pendingCommand('later'));
  const {persistence, repository} = await open(state);
  const last = persistence.last;
  await assert.rejects(repository.mutateEdge('edge-a', draft => {
    const earlier = findEdgeCommand(draft, 'edge-a', 'command');
    assert.equal(earlier?.completedAt, stamp);
    const pending = firstPendingEdgeCommand(draft, 'edge-a', 'home-a');
    assert.ok(pending && pending !== earlier);
    updatePendingEdgeCommand(draft, pending, {dispatchStarted: true});
    assert.equal(draft.edgeCommands[1]?.dispatchStarted, true);
    throw new Error('discard this attempt');
  }), /discard this attempt/);
  assert.equal(persistence.last, last);
  assert.equal(repository.edgeDispatch(['edge-a'], 1).get('edge-a')?.commands[0]?.dispatchStarted, false);
});

interface Commit {readonly prior: ControlState; readonly next: ControlState; readonly patch: RecordsPatch}

/** Keep every committed snapshot with the patch production would persist. */
class RecordingPersistence extends MemoryStatePersistence {
  readonly commits: Commit[] = [];
  onSave: (() => void) | undefined;

  override async save(state: ControlState, version: number, prior?: ControlState): Promise<number> {
    this.onSave?.();
    const saved = await super.save(state, version);
    if (prior) this.commits.push({prior, next: state, patch: recordChanges(prior, state)});
    return saved;
  }

  get last(): Commit {
    const commit = this.commits.at(-1);
    assert.ok(commit);
    return commit;
  }
}

async function open(state: ControlState) {
  const persistence = new RecordingPersistence();
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  await repository.mutate(draft => { Object.assign(draft, state); });
  // The first command verifies and freezes the snapshot that later ones share.
  await repository.mutateCommand(undefined, () => undefined);
  return {persistence, repository};
}

function replay({prior, next, patch}: Commit): void {
  const rows = patch.entries.map(entry => ({
    revision: '1', collection: entry.collection, owner: entry.owner, ordinal: String(entry.ordinal), body: entry.body,
  }));
  const sizes = {revision: '1', collection: 'sizes', owner: '', ordinal: '0', body: patch.sizes};
  assert.deepEqual(applyRecords(prior, [sizes, ...rows]), next, 'the patch rebuilds the committed state');
  // Detached copies have no proven history, so they take the complete scan.
  assert.deepEqual(patch, recordChanges(structuredClone(prior), structuredClone(next)));
}

test('a command keeps every collection it does not read, including across a read-only access', async () => {
  const {persistence, repository} = await open(seeded(20));
  await repository.mutateCommand('home-a', draft => {
    assert.deepEqual(draft.homes.map(item => item.summary.id), ['home-a']);
    assert.equal(draft.users.find(user => user.id === 'user')?.email, 'user@example.test');
    appendAudit(draft, audit('new'));
  });
  const {prior, next, patch} = persistence.last;
  for (const name of Object.keys(prior)) {
    if (name === 'audit') continue;
    assert.equal(Reflect.get(next, name), Reflect.get(prior, name), `${name} keeps its committed list`);
  }
  assert.equal(next.audit.length, 21);
  assert.equal(next.audit[0], prior.audit[0]);
  assert.deepEqual(patch.entries.map(row => [row.collection, row.ordinal]), [['audit', 0]]);
  assert.deepEqual(patch.trim, []);
});

test('in-place draft edits commit without changing the prior snapshot', async () => {
  const {persistence, repository} = await open(seeded(3));
  let retained: ControlState | undefined;
  await repository.mutateCommand(undefined, draft => {
    retained = draft;
    draft.audit.push(audit('pushed'));
    draft.idempotency.splice(0, 1);
    draft.edgeSequences.length = 0;
    draft.homes.reverse();
    draft.memberships = [{userId: 'user', householdId: 'house', role: 'owner'}];
    assert.equal(draft.audit, draft.audit, 'one operation always sees the same private list');
  });
  const {prior, next} = persistence.last;
  assert.equal(prior.audit.length, 3);
  assert.deepEqual(prior.homes.map(item => item.summary.id), ['home-a', 'home-b']);
  assert.equal(prior.edgeSequences.length, 1);
  assert.equal(prior.idempotency.length, 3);
  assert.equal(prior.memberships.length, 0);
  assert.deepEqual(next.homes.map(item => item.summary.id), ['home-b', 'home-a']);
  replay(persistence.last);

  // A callback that keeps its draft cannot reach the committed state.
  assert.ok(retained);
  const before = repository.read(state => state);
  const late = retained;
  assert.throws(() => appendAudit(late, audit('late')), TypeError, 'an edited list is frozen by its commit');
  assert.throws(() => { late.homes.length = 0; }, TypeError);
  late.users.length = 0;
  assert.deepEqual(repository.read(state => state), before);
  assert.throws(() => { next.audit.push(audit('illegal')); }, TypeError);
  assert.throws(() => { next.idempotency.length = 0; }, TypeError);
});

test('a rejected command leaves state, receipts and later drafts unchanged', async () => {
  const {repository} = await open(seeded(3));
  assert.equal(repository.hasIdempotency('scope', 'key-1'), true);
  const before = repository.read(state => state);
  await assert.rejects(repository.mutateCommand(undefined, draft => {
    appendAudit(draft, audit('rejected'));
    appendReceipt(draft, receipt('rejected'));
    draft.homes.length = 0;
    throw new Error('rejected');
  }), /rejected/u);
  assert.deepEqual(repository.read(state => state), before);
  assert.equal(repository.hasIdempotency('scope', 'key-rejected'), false);
  await assert.rejects(repository.mutateCommand('home-a', draft => { draft.homes = [home('b')]; }), /property identity/u);
  await assert.rejects(repository.mutateCommand('home-a', draft => { draft.homes.length = 0; }), /property identity/u);
  assert.deepEqual(repository.read(state => state), before);
});

test('journal appends match plain lists across reads, limits and evictions', async () => {
  const {persistence, repository} = await open(seeded(1_500));
  const reference = seeded(1_500);
  const append = <Row>(rows: Row[], row: Row, limit: number) => {
    rows.push(row);
    if (rows.length > limit) rows.splice(0, 1_000);
  };
  for (const [step, {count, limit, read}] of [
    {count: 1, limit: 2_000, read: false}, // append
    {count: 3, limit: 1_502, read: false}, // evict the oldest thousand
    {count: 2, limit: 505, read: true}, // more than remains, after a read
    {count: 2, limit: 1, read: false}, // more than remains, without a read
    {count: 4, limit: 100, read: true},
  ].entries()) {
    await repository.mutateCommand('home-a', draft => {
      for (let index = 0; index < count; ++index) {
        const id = `${step}-${index}`;
        appendAudit(draft, audit(id), limit);
        appendReceipt(draft, receipt(id), limit);
        append(reference.audit, audit(id), limit);
        append(reference.idempotency, receipt(id), limit);
        const expected = reference.idempotency.find(row => row.key === `key-${id}`);
        assert.deepEqual(findReceipt(draft, 'user', 'scope', `key-${id}`), expected);
        if (read) assert.equal(draft.audit.length, reference.audit.length);
      }
    });
    const {next} = persistence.last;
    assert.deepEqual(next.audit, reference.audit, `audit after step ${step}`);
    assert.deepEqual(next.idempotency, reference.idempotency, `receipts after step ${step}`);
    replay(persistence.last);
  }
});

test('only proven appends and prefix evictions skip the journal scan', async () => {
  const {persistence, repository} = await open(seeded(1_200));
  const dropped = () => droppedRows(persistence.last.next.audit, persistence.last.prior.audit);
  const cases: readonly (readonly [string, (draft: ControlState) => void, number | undefined])[] = [
    ['append', draft => appendAudit(draft, audit('a')), 0],
    ['evict', draft => appendAudit(draft, audit('b'), 1_200), 1_000],
    ['in-place append', draft => { draft.audit.push(audit('c')); }, 0],
    ['in-place eviction', draft => { draft.audit.splice(0, 7); draft.audit.push(audit('d')); }, 7],
    ['replace a row', draft => { draft.audit[1] = audit('e'); }, undefined],
    ['remove the tail', draft => { draft.audit.pop(); }, undefined],
    ['remove the middle', draft => { draft.audit.splice(2, 1); }, undefined],
    ['swap', draft => { draft.audit.splice(0, 2, ...draft.audit.slice(0, 2).reverse()); }, undefined],
    ['rebuild', draft => { draft.audit = [audit('f'), audit('g')]; }, undefined],
    ['clear', draft => { draft.audit = []; }, undefined],
    ['refill', draft => { draft.audit.push(audit('h')); }, 0],
  ];
  for (const [name, change, expected] of cases) {
    await repository.mutateCommand(undefined, change);
    assert.equal(dropped(), expected, name);
    replay(persistence.last);
  }
  // Any other pair of lists is unproven, even with equal contents.
  const {next, prior} = persistence.last;
  assert.equal(droppedRows(next.audit, [...prior.audit]), undefined);
  assert.equal(droppedRows([...next.audit], prior.audit), undefined);
});

test('receipt lookups stay exact as history grows, evicts and is replaced', async () => {
  const {persistence, repository} = await open({...seeded(0), idempotency: [
    receipt('shared', 'one', 'first'), receipt('shared', 'one', 'second'), receipt('shared', 'two', 'first'),
    ...Array.from({length: 1_100}, (_, index) => receipt(index)),
  ]});
  const check = () => {
    const rows = persistence.last.next.idempotency;
    for (const scope of ['one', 'two', 'scope', 'missing']) {
      for (const key of ['shared', '0', '999', '1050', 'new', 'inserted', 'missing', 'failed']) {
        assert.equal(repository.hasIdempotency(scope, `key-${key}`),
          rows.some(row => row.scope === scope && row.key === `key-${key}`), `${scope} ${key}`);
        for (const user of ['first', 'second', 'user']) {
          const expected = rows.find(row => row.userId === user && row.scope === scope && row.key === `key-${key}`);
          assert.deepEqual(repository.project(undefined, state => findReceipt(state, user, scope, `key-${key}`)), expected);
        }
      }
    }
  };
  check();
  await repository.mutateCommand(undefined, draft => {
    assert.equal(findReceipt(draft, 'user', 'scope', 'key-new'), undefined);
    appendReceipt(draft, receipt('new'));
    appendReceipt(draft, receipt('shared', 'one', 'user'));
    assert.equal(findReceipt(draft, 'user', 'scope', 'key-new')?.key, 'key-new');
  });
  check();
  // A failed save must not leave the index describing uncommitted rows.
  persistence.onSave = () => { throw new Error('storage unavailable'); };
  await assert.rejects(repository.mutateCommand(undefined, draft => appendReceipt(draft, receipt('failed'))), /unavailable/u);
  persistence.onSave = undefined;
  check();
  await repository.mutateCommand(undefined, draft => {
    appendReceipt(draft, receipt('evicting'), 1_100);
    assert.equal(findReceipt(draft, 'first', 'one', 'key-shared'), undefined, 'evicted rows are gone at once');
  });
  check();
  await repository.mutateCommand(undefined, draft => { draft.idempotency.splice(1, 0, receipt('inserted')); });
  check();
  await repository.mutateCommand(undefined, draft => {
    const last = draft.idempotency.length - 1;
    draft.idempotency[last] = receipt('replacement');
    assert.equal(findReceipt(draft, 'user', 'scope', 'key-replacement')?.key, 'key-replacement',
      'a mutable draft is always scanned');
  });
  check();
  await repository.mutateCommand(undefined, draft => { draft.idempotency = []; });
  check();
});

test('a replica keeps receipt lookups current across remote commits', async () => {
  const {persistence, repository} = await open(seeded(5));
  const replica = new ControlRepository(persistence);
  await replica.initialize();
  await replica.mutateCommand(undefined, () => undefined);
  await repository.refresh();
  assert.equal(replica.hasIdempotency('scope', 'key-remote'), false);
  assert.equal(repository.hasIdempotency('scope', 'key-1'), true);
  await repository.mutateCommand(undefined, draft => appendReceipt(draft, receipt('remote')));
  await replica.refresh();
  assert.equal(replica.hasIdempotency('scope', 'key-remote'), true);
  assert.equal(replica.hasIdempotency('scope', 'key-1'), true);
});

test('values that cannot be shared are copied instead of trusted', async () => {
  const {persistence, repository} = await open(seeded(2));
  const mutable = {when: new Date(0)};
  await repository.mutateCommand(undefined, draft => {
    appendAudit(draft, {...audit('date'), metadata: mutable});
  });
  mutable.when.setTime(1_000);
  assert.deepEqual(repository.read(state => state.audit.at(-1)?.metadata), {when: new Date(0)});
  assert.equal(droppedRows(persistence.last.next.audit, persistence.last.prior.audit), undefined);
});

test('readOnlyCollection, appendEdgeCommand, projectReadOnly, and home-scoped EventBus preserve semantics', async () => {
  const {persistence, repository} = await open(seeded(25));
  const extra: EdgeCommandRecord = {
    edgeId: 'edge-a',
    homeId: 'home-a',
    idempotencyKey: 'cmd-appended-1',
    payloadDigest: 'digest-1',
    expectedConfigRevision: 1,
    command: {action: 'light.override', payload: {id: 'light-1'}},
    createdAt: stamp,
    completedAt: null,
    result: null,
  };
  await repository.mutateCommand('home-a', draft => {
    const users = readOnlyCollection(draft, 'users');
    assert.equal(Object.isFrozen(users), true, 'readOnlyCollection keeps committed tables frozen');
    assert.equal(users[0]?.id, 'user');
    assert.equal(findEdgeCommand(draft, 'edge-a', 'command')?.idempotencyKey, 'command');
    assert.equal(hasPendingEdgeCommand(draft, 'edge-a', 'home-a'), false);
    appendEdgeCommand(draft, extra);
    assert.equal(findEdgeCommand(draft, 'edge-a', 'cmd-appended-1')?.idempotencyKey, 'cmd-appended-1');
    assert.equal(hasPendingEdgeCommand(draft, 'edge-a', 'home-a'), true);
  });
  const commit = persistence.last;
  assert.equal(commit.next.users, commit.prior.users, 'readOnlyCollection avoids copying users');
  assert.equal(commit.next.refreshSessions, commit.prior.refreshSessions);
  assert.equal(commit.next.memberships, commit.prior.memberships);
  assert.equal(droppedRows(commit.next.edgeCommands, commit.prior.edgeCommands), 0);
  replay(commit);

  const scopedHomeIds = repository.projectReadOnly('home-a', state => state.homes.map(h => h.summary.id));
  assert.deepEqual(scopedHomeIds, ['home-a']);

  const bus = new MemoryEventBus();
  await bus.initialize();
  const seenA: number[] = [];
  const seenB: number[] = [];
  const seenAll: number[] = [];
  const offA = await bus.subscribe(event => seenA.push(event.sequence), 'home-a');
  const offB = await bus.subscribe(event => seenB.push(event.sequence), 'home-b');
  const offAll = await bus.subscribe(event => seenAll.push(event.sequence));
  await bus.publish({
    homeId: 'home-a', sequence: 1, worldRevision: 1, configRevision: 1,
    kind: 'camera.changed', occurredAt: stamp, payload: {},
  });
  await bus.publish({
    homeId: 'home-b', sequence: 2, worldRevision: 1, configRevision: 1,
    kind: 'camera.changed', occurredAt: stamp, payload: {},
  });
  assert.deepEqual(seenA, [1]);
  assert.deepEqual(seenB, [2]);
  assert.deepEqual(seenAll, [1, 2]);
  await offA();
  await offB();
  await offAll();
  await bus.close();
});
