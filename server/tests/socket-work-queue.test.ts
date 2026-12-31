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

test('only adjacent, waiting groups share work and every slot is released on failure', async () => {
  const gate = Promise.withResolvers<void>();
  const applied: number[] = [];
  let failures = 0;
  const queue = new SocketWorkQueue(assert.fail, () => { failures += 1; }, 5);
  const group = {};
  queue.enqueue(async () => { await gate.promise; applied.push(1); }, group);
  await setImmediate();
  queue.enqueue(async () => { applied.push(2); throw new Error('unavailable'); }, group);
  queue.enqueue(async () => { applied.push(3); }, group);
  queue.enqueue(async () => { applied.push(4); });
  queue.enqueue(async () => { applied.push(5); }, group);
  gate.resolve();
  await setImmediate();
  assert.equal(failures, 1);
  assert.deepEqual(applied, [1, 2, 4, 5]);
  for (let i = 6; i <= 10; ++i) queue.enqueue(async () => { applied.push(i); });
  await setImmediate();
  assert.deepEqual(applied, [1, 2, 4, 5, 6, 7, 8, 9, 10]);
});
