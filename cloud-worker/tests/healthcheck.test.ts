import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {workerListener} from '../listener.js';

const run = promisify(execFile);
const probePath = fileURLToPath(new URL('../healthcheck.js', import.meta.url));

function probe(env: NodeJS.ProcessEnv) {
  return run(process.execPath, [probePath], {env, timeout: 5_000});
}

test('worker listener defaults to port 8080 on all IPv4 interfaces', () => {
  assert.deepEqual(workerListener({}), {host: '0.0.0.0', port: 8080});
});

test('container liveness probe uses the worker port, honors PORT precedence and rejects unhealthy workers', async (t) => {
  let status = 200;
  const paths: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    assert.equal(request.headers.authorization, undefined);
    if (status === 101) {
      response.writeHead(status, {connection: 'Upgrade', upgrade: 'private-protocol'}).end();
      return;
    }
    response.writeHead(status, 'private reason', {'x-details': 'private header'});
    if (status === 299) response.write('unfinished private body');
    else response.end('private body');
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
  assert.deepEqual(await probe({LUMEN_WORKER_PORT: port}), {stdout: '', stderr: ''});
  status = 299;
  assert.deepEqual(await probe({PORT: port, LUMEN_WORKER_PORT: '0', LUMEN_WORKER_HOST: '127.0.0.1'}),
    {stdout: '', stderr: ''});
  for (status of [101, 300, 503]) {
    await assert.rejects(probe({PORT: port, LUMEN_INFERENCE_WORKER_SECRET: 'private token'}), {
      code: 1, stdout: '',
      stderr: `Cloud worker liveness check returned HTTP ${status}. Check the worker logs.\n`,
    });
  }
  assert.deepEqual(paths, ['/health/live', '/health/live', '/health/live', '/health/live', '/health/live']);
});

test('worker probe gives a safe configuration hint for invalid ports', async () => {
  for (const port of ['private-value', '0', '65536']) {
    await assert.rejects(probe({PORT: port}), {
      code: 1, stdout: '',
      stderr: 'Cloud worker liveness check needs a valid host and port. Check LUMEN_WORKER_HOST and PORT or LUMEN_WORKER_PORT.\n',
    });
  }
});

test('worker probe distinguishes an unresponsive worker from a stopped listener', async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  t.after(() => { if (server.listening) server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const env = {PORT: String(address.port)};
  await assert.rejects(probe(env), {
    code: 1, stdout: '', stderr: 'Cloud worker liveness check timed out. Check worker load and retry.\n',
  });
  await new Promise<void>(resolve => server.close(() => resolve()));
  await assert.rejects(probe(env), {
    code: 1, stdout: '',
    stderr: 'Cloud worker liveness check could not connect. Check that the worker is running on the configured host and port.\n',
  });
});
