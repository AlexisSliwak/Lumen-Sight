import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {test} from 'node:test';
import {SocketWorkQueue} from '../socket-work-queue.js';

test('socket overload closes once and drops uncommitted queued work', async () => {
  const gate = Promise.withResolvers<void>();
  const applied: number[] = [];
  let overloads = 0;
  const queue = new SocketWorkQueue(() => { overloads += 1; }, assert.fail, 2);
  queue.enqueue(async () => { await gate.promise; applied.push(1); });
  await setImmediate();
  queue.enqueue(async () => { applied.push(2); });
  queue.enqueue(async () => { applied.push(3); });
  queue.enqueue(async () => { applied.push(4); });
  assert.equal(overloads, 1);
  gate.resolve();
  await setImmediate();
  assert.deepEqual(applied, [1]);
});

test('socket queue preserves order and releases capacity after failed work', async () => {
  const applied: number[] = [];
  let failures = 0;
  const queue = new SocketWorkQueue(assert.fail, () => { failures += 1; }, 2);
  queue.enqueue(async () => { applied.push(1); throw new Error('unavailable'); });
  queue.enqueue(async () => { applied.push(2); });
  await setImmediate();
  queue.enqueue(async () => { applied.push(3); });
  await setImmediate();
  assert.deepEqual(applied, [1, 2, 3]);
  assert.equal(failures, 1);
  queue.stop();
  queue.enqueue(async () => { applied.push(4); });
  await setImmediate();
  assert.deepEqual(applied, [1, 2, 3]);
});
