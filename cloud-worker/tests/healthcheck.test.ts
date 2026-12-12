import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {workerListener} from '../listener.js';

const run = promisify(execFile);
const probePath = fileURLToPath(new URL('../healthcheck.js', import.meta.url));

test('worker listener defaults to port 8080 on all IPv4 interfaces', () => {
  assert.deepEqual(workerListener({}), {host: '0.0.0.0', port: 8080});
});

test('container liveness probe uses the worker port, honors PORT precedence and rejects unhealthy workers', async (t) => {
  let status = 200;
  const paths: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    response.writeHead(status).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = String(address.port);
  const probe = (config: NodeJS.ProcessEnv) =>
    run(process.execPath, [probePath], {env: config, timeout: 5_000});

  await probe({LUMEN_WORKER_PORT: port});
  await probe({PORT: port, LUMEN_WORKER_PORT: '0', LUMEN_WORKER_HOST: '127.0.0.1'});
  status = 503;
  await assert.rejects(probe({PORT: port}), {code: 1});
  assert.deepEqual(paths, ['/health/live', '/health/live', '/health/live']);
});
