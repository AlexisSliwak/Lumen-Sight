import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MemoryRateLimiter} from '../store.js';

test('in-memory limiter sweeps expired disjoint keys without resetting active windows', async (context) => {
  let now = 1000;
  context.mock.method(Date, 'now', () => now);
  const limiter = new MemoryRateLimiter();
  for (let index = 0; index < 1000; index += 1) {
    assert.equal(await limiter.limited(`past-${index}`, 1, 1), false);
  }
  assert.equal(await limiter.limited('active', 1, 60), false);
  assert.equal(limiter.retainedKeyCount, 1001);
  now = 2000;
  assert.equal(await limiter.limited('new-client', 1, 60), false);
  assert.equal(limiter.retainedKeyCount, 2);
  assert.equal(await limiter.limited('active', 1, 60), true);
  assert.equal(await limiter.limited('past-0', 1, 1), false);
  assert.equal(await limiter.limited('past-0', 1, 1), true);
  await limiter.close();
  assert.equal(limiter.retainedKeyCount, 0);
});
