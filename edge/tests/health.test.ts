import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import test from 'node:test';
import {probeEdge, probeHost} from '../health.js';

test('the probe uses the configured interface and matching address family', () => {
  for (const [host, expected] of [
    ['0.0.0.0', '127.0.0.1'], ['::', '::1'], ['::1', '::1'],
    ['192.0.2.9', '192.0.2.9'], ['localhost', 'localhost'],
  ] as const) assert.equal(probeHost(host), expected);
});

test('liveness requires the right path, a healthy status and a running listener', async t => {
  let status = 200;
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/health/live' && !req.headers.authorization ? status : 404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { if (server.listening) server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const env = {LUMEN_EDGE_PORT: String(address.port)};
  await probeEdge(env);
  status = 503;
  await assert.rejects(probeEdge(env), /liveness/);
  await assert.rejects(probeEdge({...env, LUMEN_EDGE_HOST: '0.0.0.0'}), /TLS/);
  await new Promise<void>(resolve => server.close(() => resolve()));
  await assert.rejects(probeEdge(env));
});
