import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import type {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {probeEdge, probeHost} from '../health.js';

const run = promisify(execFile);
const probePath = fileURLToPath(new URL('../health.js', import.meta.url));

function probe(env: NodeJS.ProcessEnv) {
  return run(process.execPath, [probePath], {env, timeout: 5_000});
}

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  t.after(() => { if (server.listening) server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return String(address.port);
}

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
  const env = {LUMEN_EDGE_PORT: await listen(t, server)};
  await probeEdge(env);
  assert.deepEqual(await probe(env), {stdout: '', stderr: ''});
  status = 503;
  await assert.rejects(probeEdge(env), /liveness/);
  await assert.rejects(probeEdge({...env, LUMEN_EDGE_HOST: '0.0.0.0'}), /TLS/);
  await new Promise<void>(resolve => server.close(() => resolve()));
  await assert.rejects(probeEdge(env));
  await assert.rejects(probe(env), {
    code: 1, stdout: '',
    stderr: 'Edge liveness check could not connect. Check that the controller is running on the configured host and port.\n',
  });
});

test('the edge CLI requires HTTP 200 and discards private response details and unfinished bodies', async t => {
  let status = 204;
  const server = createServer((_request, response) => {
    if (status === 101) {
      response.writeHead(status, {connection: 'Upgrade', upgrade: 'private-protocol'}).end();
      return;
    }
    response.writeHead(status, 'private reason', {'x-details': 'private header'});
    if (status === 204) response.end();
    else response.write('private body');
  });
  const env = {LUMEN_EDGE_PORT: await listen(t, server), LUMEN_EDGE_LOCAL_TOKEN: 'private token'};
  for (status of [101, 204, 503]) {
    await assert.rejects(probe(env), {
      code: 1, stdout: '',
      stderr: `Edge liveness check returned HTTP ${status}. Check the controller logs.\n`,
    });
  }
  status = 200;
  assert.deepEqual(await probe(env), {stdout: '', stderr: ''});
});

test('the edge CLI reports a stalled listener before the child watchdog fires', async t => {
  const port = await listen(t, createServer());
  await assert.rejects(probe({LUMEN_EDGE_PORT: port}), {
    code: 1, stdout: '', stderr: 'Edge liveness check timed out. Check controller load and retry.\n',
  });
});

test('the edge CLI reports configuration problems without revealing host, port or file details', async t => {
  for (const port of ['private-value', '0', '65536']) {
    await assert.rejects(probe({LUMEN_EDGE_PORT: port}), {
      code: 1, stdout: '',
      stderr: 'Edge liveness check needs a valid host and port. Check LUMEN_EDGE_HOST and LUMEN_EDGE_PORT.\n',
    });
  }
  await assert.rejects(probe({LUMEN_EDGE_HOST: 'private-host.invalid'}), {
    code: 1, stdout: '',
    stderr: 'Edge liveness check requires TLS outside loopback. Configure a certificate and key or use loopback.\n',
  });
  const directory = await mkdtemp(join(tmpdir(), 'lumen-probe-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const cert = join(directory, 'private-name.crt');
  const failure = {
    code: 1, stdout: '',
    stderr: 'Edge liveness check could not load the TLS certificate. Check the certificate mount, permissions and format.\n',
  };
  await assert.rejects(probe({LUMEN_EDGE_TLS_CERT_PATH: cert}), failure);
  await writeFile(cert, 'private invalid certificate');
  await assert.rejects(probe({LUMEN_EDGE_TLS_CERT_PATH: cert}), failure);
});

test('the edge CLI accepts only the configured TLS leaf, even on a wildcard listener', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-probe-tls-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  for (const name of ['controller', 'other']) {
    await run('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name}.private.invalid`,
      '-keyout', join(directory, `${name}.key`), '-out', join(directory, `${name}.crt`),
    ]);
  }
  const cert = join(directory, 'controller.crt');
  const server = createSecureServer({
    cert: await readFile(cert), key: await readFile(join(directory, 'controller.key')),
  }, (_request, response) => response.end('private body'));
  const env = {LUMEN_EDGE_HOST: '0.0.0.0', LUMEN_EDGE_PORT: await listen(t, server), LUMEN_EDGE_TLS_CERT_PATH: cert};
  assert.deepEqual(await probe(env), {stdout: '', stderr: ''});
  // Trust both certificates but pin a different leaf.
  const bundle = join(directory, 'private-bundle.crt');
  await writeFile(bundle, Buffer.concat([await readFile(join(directory, 'other.crt')), await readFile(cert)]));
  await assert.rejects(probe({...env, LUMEN_EDGE_TLS_CERT_PATH: bundle}), {
    code: 1, stdout: '',
    stderr: 'Edge liveness check failed during TLS negotiation. Check that the controller presents the configured, valid certificate.\n',
  });
});
