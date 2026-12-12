import assert from 'node:assert/strict';
import test from 'node:test';
import {ControlRepository, MemoryStatePersistence, emptyControlState,
  type StatePersistence} from '../store.js';

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return {promise, resolve};
}

async function fixture() {
  const backing = new MemoryStatePersistence();
  let reads = 0;
  let afterRead = async () => {};
  const persistence: StatePersistence = {
    initialize: () => backing.initialize(),
    load: async (version) => {
      const result = await backing.load(version);
      if (version !== undefined) { reads += 1; await afterRead(); }
      return result;
    },
    save: (state, version) => backing.save(state, version),
    ready: () => backing.ready(), close: () => backing.close(),
  };
  const repository = new ControlRepository(persistence);
  await repository.initialize();
  return {repository, backing, reads: () => reads,
    onRead: (callback: () => Promise<void>) => { afterRead = callback; }};
}

test('concurrent waiting readers share changed and unchanged persistence queries', async () => {
  const f = await fixture();
  const state = emptyControlState();
  state.households.push({id: 'remote', name: 'Remote', createdAt: ''});
  await f.backing.save(state, 0);
  await Promise.all(Array.from({length: 64}, () => f.repository.refresh()));
  assert.equal(f.reads(), 1);
  assert.equal(f.repository.read((value) => value.households[0]?.id), 'remote');
  await Promise.all(Array.from({length: 16}, () => f.repository.refresh()));
  assert.equal(f.reads(), 2);
  await f.repository.close();
});

test('a reader arriving after query start observes later remote commits', async () => {
  const f = await fixture();
  const started = deferred();
  const release = deferred();
  f.onRead(async () => { started.resolve(); await release.promise; });
  const older = f.repository.refresh();
  await started.promise;
  const state = emptyControlState();
  state.households.push({id: 'new', name: 'New', createdAt: ''});
  await f.backing.save(state, 0);
  f.onRead(async () => {});
  await f.repository.refresh();
  assert.equal(f.reads(), 2);
  assert.equal(f.repository.read((value) => value.households[0]?.id), 'new');
  release.resolve();
  await older;
  assert.equal(f.repository.read((value) => value.households[0]?.id), 'new');
  await f.repository.close();
});

test('readers separated by a queued mutation wait for their respective writes', async () => {
  const f = await fixture();
  const started = deferred();
  const release = deferred();
  const firstWrite = f.repository.mutate(async (state) => {
    started.resolve(); await release.promise;
    state.households.push({id: 'first', name: 'First', createdAt: ''});
  });
  await started.promise;
  const early = f.repository.refresh();
  const secondWrite = f.repository.mutate((state) => {
    state.households.push({id: 'second', name: 'Second', createdAt: ''});
  });
  const late = Array.from({length: 16}, () => f.repository.refresh());
  release.resolve();
  await Promise.all([firstWrite, early, secondWrite, ...late]);
  assert.equal(f.reads(), 2);
  assert.deepEqual(f.repository.read((state) => state.households.map((value) => value.id)),
    ['first', 'second']);
  await f.repository.close();
});

test('a failed shared query rejects every waiter and permits a fresh retry', async () => {
  const f = await fixture();
  f.onRead(async () => { throw new Error('offline'); });
  const outcomes = await Promise.allSettled(Array.from({length: 16}, () => f.repository.refresh()));
  assert.equal(f.reads(), 1);
  for (const outcome of outcomes) {
    assert.equal(outcome.status, 'rejected');
    if (outcome.status === 'rejected') assert.match(String(outcome.reason), /offline/u);
  }
  f.onRead(async () => {});
  await f.repository.refresh();
  assert.equal(f.reads(), 2);
  await f.repository.close();
});
