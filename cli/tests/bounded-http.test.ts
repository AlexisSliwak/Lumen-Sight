import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {fetchBoundedText, MAXIMUM_HTTP_RESPONSE_BYTES} from '../services/bounded-http.js';

for (const phase of ['headers', 'body'] as const) {
  test(`HTTP deadline cancels stalled ${phase} and allows the next request`, async (context) => {
    const stalled = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const server = createServer((request, response) => {
      if (request.url === '/stall') {
        response.once('close', () => disconnected.resolve());
        if (phase === 'body') {
          response.writeHead(200, {'content-type': 'application/json'});
          response.write('{');
        } else {
          stalled.resolve();
        }
        return;
      }
      response.end('{"ok":true}');
    });
    context.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // A cold fetch can use the entire deadline before a request reaches the
    // server. Advance the clock only once the intended phase is in flight.
    context.mock.timers.enable({apis: ['setTimeout']});
    let signal: AbortSignal | null | undefined;
    const observe: typeof fetch = async (url, options) => {
      signal = options?.signal;
      const response = await fetch(url, options);
      if (phase === 'body') setImmediate(() => stalled.resolve());
      return response;
    };
    const rejected = assert.rejects(fetchBoundedText(observe, endpoint + '/stall', {}, 100), /timed out/);
    await stalled.promise;
    context.mock.timers.tick(99);
    assert.equal(signal?.aborted, false);
    context.mock.timers.tick(1);
    await rejected;
    assert.equal(signal?.aborted, true);
    await disconnected.promise;
    context.mock.timers.reset();
    const result = await fetchBoundedText(fetch, endpoint + '/retry', {}, 1000);
    assert.equal(result.text, '{"ok":true}');
  });
}

test('response size limit cancels oversized streams before retaining extra bytes', async () => {
  let cancelled = false;
  const fakeFetch: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(MAXIMUM_HTTP_RESPONSE_BYTES));
      controller.enqueue(new Uint8Array([1]));
    },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(fetchBoundedText(fakeFetch, 'https://example.test', {}, 1000), /too large/);
  assert.equal(cancelled, true);
});

test('deadline aborts a pending connector even before a response exists', async () => {
  let signal: AbortSignal | null | undefined;
  const fakeFetch: typeof fetch = (_url, options) => {
    signal = options?.signal;
    return new Promise(() => {});
  };
  await assert.rejects(fetchBoundedText(fakeFetch, 'https://example.test', {}, 10), /timed out/);
  assert.equal(signal?.aborted, true);
});

for (const status of [301, 302, 303, 307, 308]) {
  test(`HTTP ${status} cannot redirect credentials or request bodies`, async (context) => {
    let forwarded = 0;
    const target = createServer((_request, response) => { forwarded++; response.end('{}'); });
    const source = createServer((request, response) => {
      if (request.url === '/direct') { response.end('{"ok":true}'); return; }
      response.writeHead(status, {location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/sink`}).end();
    });
    context.after(() => {
      source.closeAllConnections(); source.close();
      target.closeAllConnections(); target.close();
    });
    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    source.listen(0, '127.0.0.1');
    await once(source, 'listening');
    const origin = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
    await assert.rejects(fetchBoundedText(fetch, origin, {
      method: 'POST', redirect: 'follow',
      headers: {'content-type': 'application/json', authorization: 'Bearer synthetic-token'},
      body: JSON.stringify({access_token: 'synthetic-body-only'}),
    }, 1000));
    assert.equal(forwarded, 0);
    assert.equal((await fetchBoundedText(fetch, origin + '/direct', {}, 1000)).text, '{"ok":true}');
  });
}

for (const phase of ['headers', 'body']) {
  test('external cancellation releases delayed ' + phase + ' even if the transport ignores abort', async () => {
    const pending = Promise.withResolvers<Response>();
    const controller = new AbortController();
    let cancelled = false;
    const response = new Response(new ReadableStream({cancel() { cancelled = true; }}));
    const read = fetchBoundedText(async () => phase === 'headers' ? pending.promise : response,
      'https://control.test/', {signal: controller.signal}, 200);
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort(new Error('Consent withdrawn'));
    pending.resolve(response);
    await assert.rejects(read, /Consent withdrawn/);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(cancelled);
  });
}

test('a cancelled request never opens a connection', async () => {
  let calls = 0;
  await assert.rejects(fetchBoundedText(async () => { ++calls; return new Response(); },
    'https://control.test/', {signal: AbortSignal.abort(new Error('Already cancelled'))}, 100), /Already cancelled/);
  assert.equal(calls, 0);
});
