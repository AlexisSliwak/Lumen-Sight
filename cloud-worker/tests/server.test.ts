import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {connect} from 'node:net';
import test from 'node:test';
import {createWorkerServer} from '../server.js';

async function start(worker: ReturnType<typeof createWorkerServer>): Promise<number> {
  worker.server.listen(0, '127.0.0.1');
  await once(worker.server, 'listening');
  const address = worker.server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

test('stopping an idle worker immediately closes its listener and is safe to repeat', {timeout: 2_000}, async t => {
  const worker = createWorkerServer(async (_request, response) => { response.end(); });
  t.after(worker.close);
  await start(worker);
  await Promise.all([worker.close(), worker.close()]);
  assert.equal(worker.server.listening, false);
});

test('a running request completes while another pipelined frame is refused', {timeout: 4_000}, async t => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let admitted = 0;
  const worker = createWorkerServer(async (_request, response) => {
    admitted += 1;
    entered.resolve();
    await finish.promise;
    response.end('completed');
  });
  const port = await start(worker);
  const socket = connect(port, '127.0.0.1');
  t.after(() => {
    finish.resolve();
    socket.destroy();
    return worker.close();
  });
  let replies = '';
  socket.setEncoding('utf8');
  socket.on('data', bytes => { replies += bytes; });
  const disconnected = once(socket, 'close');
  socket.write('GET /first HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await entered.promise;
  const stopping = worker.close();
  assert.equal(worker.server.listening, false);
  const next = once(worker.server, 'request');
  socket.write('GET /second HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  await next;
  finish.resolve();
  await Promise.all([disconnected, stopping]);
  assert.equal(admitted, 1);
  assert.match(replies, /200 OK[\s\S]*completed[\s\S]*503 Service Unavailable/u);
});

test('a client disconnect cannot release the model during native work', {timeout: 3_000}, async t => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const cleaned: string[] = [];
  const worker = createWorkerServer(async () => {
    entered.resolve();
    await finish.promise;
    cleaned.push('buffers');
  }, 100);
  const port = await start(worker);
  const client = request({host: '127.0.0.1', port, agent: false});
  t.after(() => {
    finish.resolve();
    client.destroy();
    return worker.close();
  });
  client.on('error', () => { /* The test deliberately disconnects. */ });
  client.end();
  await entered.promise;
  const closed = once(worker.server, 'close');
  client.destroy();
  const stopping = worker.close().then(() => { cleaned.push('session'); });
  await closed;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(cleaned, []);
  finish.resolve();
  await stopping;
  assert.deepEqual(cleaned, ['buffers', 'session']);
});

test('the grace deadline interrupts a stalled upload and pending authorization', {timeout: 3_000}, async t => {
  const upload = Promise.withResolvers<void>();
  const authorization = Promise.withResolvers<void>();
  const completed: string[] = [];
  const worker = createWorkerServer(async (incoming, _response, deadline) => {
    if (incoming.url === '/upload') {
      upload.resolve();
      try {
        for await (const _chunk of incoming) { /* Wait for the rest of the body. */ }
      } finally {
        if (deadline.aborted && !incoming.complete) completed.push('upload');
      }
    } else {
      authorization.resolve();
      await once(deadline, 'abort');
      completed.push('authorization');
    }
  }, 50);
  const port = await start(worker);
  const clients = ['/upload', '/authorize'].map(path => {
    const client = request({host: '127.0.0.1', port, path, method: 'POST', agent: false});
    client.on('error', () => { /* The deadline closes both sockets. */ });
    return client;
  });
  t.after(() => {
    for (const client of clients) client.destroy();
    return worker.close();
  });
  clients[0]?.write('unfinished');
  clients[1]?.end();
  await Promise.all([upload.promise, authorization.promise]);
  await worker.close();
  assert.deepEqual(completed.sort(), ['authorization', 'upload']);
});
