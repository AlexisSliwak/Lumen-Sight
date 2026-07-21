import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ControlRepository,
  MemoryStatePersistence,
} from '../store.js';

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
