import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';

const manifest = process.argv[2];
const {services} = JSON.parse(readFileSync(0, 'utf8'));
for (const [name, service] of Object.entries(services)) {
  for (const port of service.ports ?? []) {
    if (port.host_ip !== '127.0.0.1' && port.host_ip !== '::1') {
      throw new Error(manifest + ' publishes ' + name + ' outside loopback');
    }
  }
}

// Run the resolved probe against a private listener, even if a real home is on 8787.
const [mode, program, ...args] = (services.coordinator ?? services['control-plane']).healthcheck.test;
assert.deepEqual([mode, program], ['CMD', 'node']);
const endpoint = 'http://127.0.0.1:8787/readyz';
assert.ok(args.some(arg => arg.includes(endpoint)), manifest);
let status;
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.method + ' ' + request.url);
  if (request.url === '/healthz') return response.end();
  if (status === 'disconnect') return response.destroy();
  if (status === 302) response.setHeader('Location', '/healthz');
  if (status === 101) response.setHeader('Upgrade', 'websocket').setHeader('Connection', 'Upgrade');
  response.writeHead(status).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const local = 'http://127.0.0.1:' + server.address().port + '/readyz';
  const probe = args.map(arg => arg.replaceAll(endpoint, local));
  for (status of [200, 503, 'disconnect', 101, 204, 302, 200]) {
    requests.length = 0;
    const child = spawn(process.execPath, probe, {stdio: 'ignore', timeout: 5000});
    const [code] = await once(child, 'exit');
    assert.equal(code, status === 200 ? 0 : 1, manifest + ' readiness response ' + status);
    assert.deepEqual(requests, ['GET /readyz'], manifest);
  }
} finally {
  server.close();
  server.closeAllConnections();
}
