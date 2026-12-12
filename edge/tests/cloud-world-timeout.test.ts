import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CloudLink} from '../services/cloud.js';
import {EdgeStore} from '../services/store.js';

for (const operation of ['download', 'upload'] as const) {
  for (const stall of ['headers', 'body'] as const) {
    test(`cloud world ${operation} bounds stalled ${stall} and allows a retry`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'lumen-world-deadline-'));
      const store = new EdgeStore(join(directory, 'edge.sqlite'));
      let healthy = false;
      const server = createServer((request, response) => {
        request.resume();
        if (healthy) {
          response.end(operation === 'download' ? 'world' : JSON.stringify({
            digest: createHash('sha256').update('world').digest('hex'), world_revision: 1,
          }));
        } else if (stall === 'body') {
          response.writeHead(200);
          response.write(operation === 'download' ? 'partial' : '{');
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const cloud = new CloudLink(store, {
          endpoint: `ws://127.0.0.1:${address.port}/edge`,
          edgeId: 'edge', sessionToken: 'test-only', allowInsecureTransport: true,
          worldRequestTimeoutMs: 100,
        });
        const run = () => operation === 'download'
          ? cloud.fetchWorld('home')
          : cloud.uploadWorld('home', 0, Buffer.from('world'), 'world-retry-key');
        await assert.rejects(run(), (error: unknown) =>
          error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
        healthy = true;
        const result = await run();
        if (result instanceof Uint8Array) assert.equal(Buffer.from(result).toString(), 'world');
        else assert.equal(result.worldRevision, 1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        store.close();
        rmSync(directory, {recursive: true, force: true});
      }
    });
  }
}

for (const operation of ['download', 'upload'] as const) {
  for (const failure of ['declared-overflow', 'streamed-overflow', 'http-error'] as const) {
    test(`cloud world ${operation} cancels ${failure} response bodies`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'lumen-world-response-'));
      const store = new EdgeStore(join(directory, 'edge.sqlite'));
      const disconnected = Promise.withResolvers<void>();
      const maximum = operation === 'download' ? 64 * 1024 * 1024 : 64 * 1024;
      const server = createServer((request, response) => {
        request.resume();
        response.on('close', () => disconnected.resolve());
        response.writeHead(failure === 'http-error' ? 503 : 200,
          failure === 'declared-overflow' ? {'content-length': String(maximum + 1)} : {});
        if (failure !== 'streamed-overflow') {
          response.write('partial');
          return;
        }
        let remaining = maximum + 1;
        const chunk = Buffer.alloc(64 * 1024, 32);
        const write = (): void => {
          while (remaining > 0 && !response.destroyed) {
            const count = Math.min(remaining, chunk.length);
            remaining -= count;
            if (!response.write(chunk.subarray(0, count))) {
              response.once('drain', write);
              return;
            }
          }
          // Keep the response open: rejection must actively cancel it.
        };
        write();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const cloud = new CloudLink(store, {
          endpoint: `ws://127.0.0.1:${address.port}/edge`,
          edgeId: 'edge', sessionToken: 'test-only', allowInsecureTransport: true,
          worldRequestTimeoutMs: 5_000,
        });
        await assert.rejects(operation === 'download' ? cloud.fetchWorld('home')
          : cloud.uploadWorld('home', 0, Buffer.from('world'), 'world-retry-key'),
        failure === 'http-error' ? /HTTP 503/u : /byte limit/u);
        await Promise.race([
          disconnected.promise,
          new Promise<never>((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Response body was not cancelled.')), 1_000);
            timer.unref();
          }),
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        store.close();
        rmSync(directory, {recursive: true, force: true});
      }
    });
  }
}

test('prefixed deployments keep the same coordinator path and reject inconsistent upload receipts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-proxy-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  const link = new CloudLink(store, {
    endpoint: 'wss://control.invalid/tenant/property/api/v2/events/edge?transport=ws',
    edgeId: 'edge name', sessionToken: 'synthetic',
  });
  const digest = createHash('sha256').update('world').digest('hex');
  let receipt = {digest: '0'.repeat(64), world_revision: 2};
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    paths.push(url.href);
    return init.method === 'PUT' ? Response.json(receipt) : new Response('world');
  });
  assert.equal(Buffer.from(await link.fetchWorld('home name')).toString(), 'world');
  const upload = () => link.uploadWorld('home name', 1, Buffer.from('world'), 'key');
  await assert.rejects(upload(), /does not match/u);
  receipt = {digest, world_revision: 1};
  await assert.rejects(upload(), /does not match/u);
  receipt = {digest, world_revision: 2};
  assert.deepEqual(await upload(), {digest, worldRevision: 2});
  assert.equal(paths.shift(), 'https://control.invalid/tenant/property/api/v2/homes/home%20name/world');
  assert.deepEqual(paths, Array(3).fill(
    'https://control.invalid/tenant/property/api/v2/edges/edge%20name/homes/home%20name/world',
  ));
});
