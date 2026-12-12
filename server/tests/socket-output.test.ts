import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sendSocketPayload, MAXIMUM_SOCKET_BUFFER_BYTES} from '../socket-output.js';
import {CoalescedWork} from '../coalesced-work.js';

test('outbound admission includes encoded UTF-8 bytes and closes before overflow', () => {
  const sent: (string | Uint8Array)[] = [];
  const closes: number[] = [];
  const socket = {
    OPEN: 1, readyState: 1, bufferedAmount: MAXIMUM_SOCKET_BUFFER_BYTES - 2,
    send(data: string | Uint8Array) { sent.push(data); this.bufferedAmount += Buffer.byteLength(data); },
    close(code: number) { closes.push(code); this.readyState = 2; },
  };
  assert.equal(sendSocketPayload(socket, 'é'), true);
  assert.equal(sendSocketPayload(socket, new Uint8Array([1])), false);
  assert.equal(sendSocketPayload(socket, 'later'), false);
  assert.deepEqual(sent, ['é']);
  assert.deepEqual(closes, [1013]);
});

test('a single oversized outbound snapshot cannot bypass the buffer ceiling', () => {
  let closed = 0;
  assert.equal(sendSocketPayload({
    OPEN: 1, readyState: 1, bufferedAmount: 0,
    send: () => assert.fail('oversized payload must not be queued'),
    close: (code) => { closed = code; },
  }, new Uint8Array(MAXIMUM_SOCKET_BUFFER_BYTES + 1)), false);
  assert.equal(closed, 1013);
});

test('command notifications coalesce while preserving a wake-up during refresh', async () => {
  const gate = Promise.withResolvers<void>();
  let refreshes = 0;
  const work = new CoalescedWork(async () => {
    refreshes += 1;
    if (refreshes === 1) await gate.promise;
  });
  work.request();
  for (let index = 0; index < 10000; index += 1) work.request();
  assert.equal(refreshes, 1);
  gate.resolve();
  await work.settled();
  assert.equal(refreshes, 2);
  work.request();
  await work.settled();
  assert.equal(refreshes, 3);
});
