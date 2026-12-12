import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';

test('owner setup rejects credentials, query, and fragment in the service base', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-owner-endpoint-'));
  try {
    const preload = join(directory, 'terminal.mjs');
    await writeFile(preload, `
Object.defineProperty(process.stdin, 'isTTY', {value: true});
Object.defineProperty(process.stdout, 'isTTY', {value: true});
`);
    for (const endpoint of ['https://user:synthetic@example.invalid/control',
      'https://example.invalid/control?token=synthetic', 'https://example.invalid/control#fragment']) {
      await assert.rejects(promisify(execFile)(process.execPath,
        ['--import', pathToFileURL(preload).href, resolve('scripts/setup-owner.mjs')],
        {env: {...process.env, LUMEN_CONTROL_URL: endpoint}, timeout: 10_000, windowsHide: true}),
      /must not contain credentials, a query, or a fragment/u);
    }
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

for (const suffix of ['/control', '/control/']) {
  test(`interactive owner setup preserves the configured base path ${suffix}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lumen-owner-prefix-'));
    const requests: string[] = [];
    const source = createServer((request, response) => {
      requests.push(request.url ?? '');
      request.resume();
      response.setHeader('content-type', 'application/json');
      if (request.url === '/control/api/v2/auth/register') {
        response.end(JSON.stringify({totp_secret: 'synthetic',
          otpauth_uri: 'synthetic', recovery_codes: ['synthetic']}));
      } else if (request.url === '/control/api/v2/auth/totp/verify') {
        response.end('{}');
      } else {
        response.writeHead(404).end('{"error":{"message":"Wrong base path"}}');
      }
    });
    try {
      await new Promise<void>((done) => source.listen(0, '127.0.0.1', done));
      const address = source.address();
      assert.ok(address && typeof address !== 'string');
      const preload = join(directory, 'terminal.mjs');
      await writeFile(preload, `
import readline from 'node:readline/promises';
import {syncBuiltinESMExports} from 'node:module';
Object.defineProperty(process.stdin, 'isTTY', {value: true});
Object.defineProperty(process.stdout, 'isTTY', {value: true});
process.stdin.setRawMode = () => {};
let secrets = 0;
process.stdin.resume = () => {
  queueMicrotask(() => process.stdin.emit('data', ++secrets === 1 ? 'synthetic-test-password\\n' : '123456\\n'));
  return process.stdin;
};
readline.createInterface = () => ({
  question: async (label) => label.includes('email') ? 'owner@example.test' : 'Test home',
  close() {},
});
syncBuiltinESMExports();
`);
      const result = await promisify(execFile)(process.execPath,
        ['--import', pathToFileURL(preload).href, resolve('scripts/setup-owner.mjs')],
        {env: {...process.env, LUMEN_CONTROL_URL: `http://127.0.0.1:${address.port}${suffix}`},
          timeout: 10_000, windowsHide: true});
      assert.deepEqual(requests, ['/control/api/v2/auth/register', '/control/api/v2/auth/totp/verify']);
      assert.match(result.stdout, /\/control/u);
      assert.match(result.stdout, /Owner created and TOTP verified/u);
    } finally {
      source.closeAllConnections();
      await new Promise<void>((done) => source.close(() => done()));
      await rm(directory, {recursive: true, force: true});
    }
  });
}

test('interactive owner setup does not forward its password through a redirect', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-owner-redirect-'));
  let forwarded = 0;
  let registrations = 0;
  const target = createServer((_request, response) => {
    forwarded += 1;
    response.end('{}');
  });
  const source = createServer((request, response) => {
    registrations += 1;
    assert.equal(request.url, '/api/v2/auth/register');
    const address = target.address();
    assert.ok(address && typeof address !== 'string');
    response.writeHead(307, {location: `http://127.0.0.1:${address.port}/sink`});
    response.end();
  });
  try {
    await new Promise<void>((done) => target.listen(0, '127.0.0.1', done));
    await new Promise<void>((done) => source.listen(0, '127.0.0.1', done));
    const address = source.address();
    assert.ok(address && typeof address !== 'string');
    // Supply synthetic terminal input to the real entrypoint without exposing
    // credentials in arguments or requiring an interactive test runner.
    const preload = join(directory, 'terminal.mjs');
    await writeFile(preload, `
import readline from 'node:readline/promises';
import {syncBuiltinESMExports} from 'node:module';
Object.defineProperty(process.stdin, 'isTTY', {value: true});
Object.defineProperty(process.stdout, 'isTTY', {value: true});
process.stdin.setRawMode = () => {};
process.stdin.resume = () => {
  queueMicrotask(() => process.stdin.emit('data', 'synthetic-test-password\\n'));
  return process.stdin;
};
readline.createInterface = () => ({
  question: async (label) => label.includes('email') ? 'owner@example.test' : 'Test home',
  close() {},
});
syncBuiltinESMExports();
`);
    await assert.rejects(promisify(execFile)(process.execPath,
      ['--import', pathToFileURL(preload).href, resolve('scripts/setup-owner.mjs')],
      {env: {...process.env, LUMEN_CONTROL_URL: `http://127.0.0.1:${address.port}`},
        timeout: 10_000, windowsHide: true}), /fetch failed/u);
    assert.equal(registrations, 1);
    assert.equal(forwarded, 0);
  } finally {
    source.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise<void>((done) => source.close(() => done())),
      new Promise<void>((done) => target.close(() => done()))]);
    await rm(directory, {recursive: true, force: true});
  }
});
