import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {scheduleSocketReconnect} from '../socket-lifecycle.js';

class Socket extends EventEmitter {
  readonly OPEN = 1;
  state = 1;
  stateReads = 0;
  readonly closes: {code: number; reason: string}[] = [];

  get readyState(): number {
    this.stateReads += 1;
    return this.state;
  }

  close(code: number, reason: string): void {
    this.closes.push({code, reason});
    this.disconnect();
  }

  disconnect(): void {
    this.state = 3;
    this.emit('close');
  }
}

test('live sockets rotate at the twelve-minute deadline and release their close listener', (context) => {
  context.mock.timers.enable({apis: ['setTimeout']});
  const socket = new Socket();
  scheduleSocketReconnect(socket);
  context.mock.timers.tick(12 * 60_000 - 1);
  assert.deepEqual(socket.closes, []);
  context.mock.timers.tick(1);
  assert.deepEqual(socket.closes, [{code: 4000, reason: 'scheduled reconnect'}]);
  assert.equal(socket.listenerCount('close'), 0);
});

test('disconnect churn cancels deadlines instead of revisiting retired sockets', (context) => {
  context.mock.timers.enable({apis: ['setTimeout']});
  const sockets = Array.from({length: 1000}, () => new Socket());
  for (const socket of sockets) {
    scheduleSocketReconnect(socket);
    socket.disconnect();
    socket.stateReads = 0;
    assert.equal(socket.listenerCount('close'), 0);
  }
  context.mock.timers.tick(12 * 60_000);
  for (const socket of sockets) {
    assert.equal(socket.stateReads, 0, 'cancelled deadlines must not run socket callbacks');
    assert.deepEqual(socket.closes, []);
  }
});

test('late authentication or subscription completion cannot schedule a retired socket', (context) => {
  context.mock.timers.enable({apis: ['setTimeout']});
  for (const state of [2, 3]) {
    const socket = new Socket();
    socket.state = state;
    scheduleSocketReconnect(socket);
    socket.stateReads = 0;
    assert.equal(socket.listenerCount('close'), 0);
    context.mock.timers.tick(12 * 60_000);
    assert.equal(socket.stateReads, 0);
    assert.deepEqual(socket.closes, []);
  }
});
