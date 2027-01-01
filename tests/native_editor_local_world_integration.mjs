import {openQuietStream} from './editor_live_websocket_fixture.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

const [nativeEditor, portableEditor, openssl, tar, dpapi] =
  process.argv.slice(2);
if (!nativeEditor || !portableEditor || !openssl || !tar || !dpapi) {
  throw new Error(
    'Expected native editor, portable editor, openssl, tar, and DPAPI helper paths.',
  );
}

const temporary = mkdtempSync(
  join(tmpdir(), 'lumensight-native-edge-world-'),
);
const homeId = 'native-edge-world-home';
const edgeToken = 'native-edge-token-123456789';
const world = join(temporary, 'source.lumenworld');
const archive = join(temporary, 'source.tar');
const certificate = join(temporary, 'localhost.pem');
const privateKey = join(temporary, 'localhost-key.pem');
const stableProfile = process.platform === 'win32'
  ? join(temporary, 'LumenSight','Lumen')
  : process.platform === 'darwin'
    ? join(temporary,'Library','Application Support','io.lumensight.lumen')
    : join(temporary,'lumensight');
const cacheProfile = process.platform === 'darwin'
  ? join(temporary,'Library','Caches','io.lumensight.lumen') : stableProfile;
const nightlyCache = join(cacheProfile,'nightly',process.platform === 'win32' ? 'editor-cache' : 'editor');
const sessionPath = join(stableProfile,'nightly','session.json');
const stableSession = join(stableProfile,'session.json');
mkdirSync(join(stableProfile,'nightly'), {recursive:true,mode:0o700});
writeFileSync(stableSession, '{"endpoint":"https://stable.invalid"}', {mode:0o600});

function command(executable, arguments_, options = {}) {
  const result = spawnSync(executable, arguments_, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      `${executable} failed (exit ${result.status}, signal ${result.signal}).`,
    );
  }
  return result;
}

function filesBelow(root, directory = root) {
  const result = [];
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...filesBelow(root, path));
    else if (entry.isFile()) result.push(relative(root, path).replaceAll('\\', '/'));
  }
  return result;
}

function json(response, status, value) {
  const content = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': content.length,
    'cache-control': 'no-store',
  });
  response.end(content);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Use the same hostname as the editor so a second address family is not required.
    server.listen(0, 'localhost', () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Test server did not expose a TCP address.'));
        return;
      }
      resolve(address.port);
    });
  });
}

// Only record fixture actions and byte counts, never credentials or response data.
let lastRequest;
let launch = 0;
function runEditor(scenario, arguments_, environment, output = 'pipe') {
  const label = `Launch ${++launch} (${scenario})`;
  console.log(label);
  lastRequest = 'none';
  return new Promise((resolve, reject) => {
    const child = spawn(nativeEditor, arguments_, {
      env: environment,
      windowsHide: true,
      stdio: ['ignore', output, 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    const timeout = setTimeout(() => {
      const state = child.exitCode === null ? 'running' : `exited ${child.exitCode}, waiting for pipes`;
      child.kill('SIGKILL');
      reject(new Error(`${label} timed out after 20 seconds. Process ${state}, last request ${lastRequest}, `
        + `stdout ${Buffer.concat(stdout).length} bytes, stderr ${Buffer.concat(stderr).length} bytes.`));
    }, 20_000);
    child.stdout?.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    // Wait for the pipes so a short-lived failure cannot lose its diagnostic.
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

let localServer;
let cloudServer;
const upgradedSockets = new Set();
try {
  const managedConsole = command(portableEditor, [
    '--snapshot', '--home', homeId, '--endpoint', 'https://localhost',
  ]);
  if (!managedConsole.stdout.includes('components 0')
      || !managedConsole.stdout.includes('no authenticated local writer adapter')) {
    throw new Error('Managed console must expose an honest empty, read-only world.');
  }
  for (const input of ['seek 9223372036854775807\n', 'seek -1\n', 'seek invalid\n']) {
    const result = spawnSync(portableEditor, [], {
      encoding: 'utf8', windowsHide: true, input,
    });
    if (result.status !== 2 || !result.stderr.includes('Time must be non-negative')) {
      throw new Error('Console must reject invalid time before nanosecond conversion.');
    }
  }
  command(portableEditor, [], {
    input: `save ${world}\nquit\n`,
  });
  if (!statSync(world).isDirectory()) {
    throw new Error('Portable editor did not create a world project.');
  }
  const verifiedId = 'verified-layout-from-local-writer';
  const manifest = join(world, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({
    ...JSON.parse(readFileSync(manifest, 'utf8')),
    world_id: verifiedId,
  }));
  const worldFiles = filesBelow(world);
  if (worldFiles.length === 0) {
    throw new Error('Portable editor created an empty world project.');
  }
  // Git for Windows ships GNU tar, which treats a drive letter in -f as a
  // remote host. Relative paths work with it and the system's BSD tar.
  command(tar, [
    '--format', 'ustar', '-cf', relative(temporary, archive),
    '-C', relative(temporary, world), ...worldFiles,
  ], {cwd: temporary});
  const initialBundle = readFileSync(archive);
  const initialDigest = createHash('sha256')
    .update(initialBundle)
    .digest('hex');

  // A directory named for the verified archive can contain a different,
  // internally consistent world. Its contents must never replace the download.
  const homeCache = join(nightlyCache, homeId);
  const oldCache = join(homeCache, initialDigest + '.lumenworld');
  mkdirSync(homeCache, {recursive: true, mode: 0o700});
  cpSync(world, oldCache, {recursive: true});
  const foreignId = 'foreign-valid-cache';
  const oldManifest = join(oldCache, 'manifest.json');
  const foreignManifest = JSON.stringify({
    ...JSON.parse(readFileSync(oldManifest, 'utf8')),
    world_id: foreignId,
  });
  writeFileSync(oldManifest, foreignManifest);
  const otherSession = join(homeCache, '.transfer-other-window');
  mkdirSync(otherSession, {mode: 0o700});
  writeFileSync(join(otherSession, 'draft'), 'preserve me');
  const originalEntries = readdirSync(homeCache).sort();

  command(openssl, [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    privateKey,
    '-out',
    certificate,
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,digitalSignature',
  ]);

  let replaceSignIn;
  let localGets = 0;
  let localPuts = 0;
  let sentForeignProject = false;
  let sentVerifiedProject = false;
  let sentReviewedEdit = false;
  let delayPublication = true;
  let receiptMode = 'valid';
  let metadataReads = 0;
  let metadataRevision = '0';
  let metadataDigest = initialDigest;
  let cloudPuts = 0;
  let cloudRequests = 0;
  let refreshReplacement;
  let refreshResponses = 0;
  let oversizedRuntime = false;
  let quietRecovery = false;
  let sightGets = 0;
  const resumeCursors = [];
  let runtimeGets = 0;
  let stallBackgroundRuntime = false;
  let stalledRuntimeResponses = 0;
  let runtimeDisconnected;
  let cloudUpgrades = 0;
  const runtimePending = join(temporary, 'runtime-pending');
  localServer = createHttpsServer(
    {
      cert: readFileSync(certificate),
      key: readFileSync(privateKey),
    },
    async (request, response) => {
      if (request.headers.authorization !== `Bearer ${edgeToken}`) {
        json(response, 401, {error: {code: 'unauthorized'}});
        return;
      }
      const runtimePath = `/api/v2/homes/${homeId}/runtime`;
      const worldPath = `/api/v2/homes/${homeId}/world`;
      if (request.method === 'GET' && request.url === runtimePath) {
        lastRequest = 'local runtime';
        runtimeGets += 1;
        if (stallBackgroundRuntime && runtimeGets === 3) {
          // Initial load reads twice; the worker's read must cancel on shutdown.
          stalledRuntimeResponses += 1;
          runtimeDisconnected = new Promise((resolve) => response.once('close', () => resolve(true)));
          writeFileSync(runtimePending, '', {flag: 'wx'});
          return;
        }
        json(response, 200, {
          home: {
            id: homeId,
            name: 'Native Edge World',
            lifecycle: 'shadow',
            world_revision: 0,
            config_revision: 0,
            event_sequence: quietRecovery ? 71 : 0,
          },
          edge_id: 'edge-native',
          connected_to_cloud: false,
          active_lease: true,
          cameras: [],
          lights: [],
          occupancy: [],
          zones: [],
        });
        return;
      }
      if (request.method === 'GET' && request.url === `/api/v2/homes/${homeId}/sight`) {
        lastRequest = 'local sight';
        sightGets += 1;
        json(response, 200, {home_id: homeId, world_revision: 0, age_ms: 0, zones: []});
        return;
      }
      if (request.method === 'HEAD' && request.url === worldPath) {
        replaceSignIn?.('HEAD');
        lastRequest = 'local world HEAD';
        metadataReads += 1;
        if (delayPublication) await new Promise((resolve) => setTimeout(resolve, 300));
        response.writeHead(200, {
          etag: '"' + metadataDigest + '"',
          'x-lumen-world-revision': metadataRevision,
        });
        response.end();
        return;
      }
      if (request.method === 'GET' && request.url === worldPath) {
        replaceSignIn?.('GET');
        lastRequest = 'local world GET';
        localGets += 1;
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': initialBundle.length,
          etag: `"${initialDigest}"`,
          'x-lumen-world-revision': '0',
        });
        response.end(initialBundle);
        return;
      }
      if (request.method === 'PUT' && request.url === worldPath) {
        lastRequest = 'local world PUT';
        localPuts += 1;
        if (
          typeof request.headers['idempotency-key'] !== 'string' ||
          !request.headers['idempotency-key'].startsWith('editor-world-0-')
        ) {
          json(response, 400, {error: {code: 'missing_idempotency'}});
          return;
        }
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (
          body.expected_world_revision !== 0 ||
          typeof body.content_base64 !== 'string'
        ) {
          json(response, 400, {error: {code: 'invalid_request'}});
          return;
        }
        const committed = Buffer.from(body.content_base64, 'base64');
        sentForeignProject ||= committed.includes(foreignId);
        sentVerifiedProject ||= committed.includes(verifiedId);
        sentReviewedEdit ||= committed.includes('writer-check') && committed.includes('reviewed');
        if (delayPublication) await new Promise((resolve) => setTimeout(resolve, 350));
        const digest = createHash('sha256').update(committed).digest('hex');
        if (receiptMode === 'dropped') {
          response.destroy();
          return;
        }
        json(response, 200, {
          digest: receiptMode === 'different' ? 'b'.repeat(64) : digest,
          world_revision: 1,
          cloud_sync: 'queued',
        });
        return;
      }
      json(response, 404, {error: {code: 'not_found'}});
    },
  );
  let localConnections = 0;
  let localRequests = 0;
  localServer.on('connection', () => { localConnections += 1; });
  localServer.on('request', () => { localRequests += 1; });
  const localPort = await listen(localServer);

  cloudServer = createHttpServer((request, response) => {
    lastRequest = request.url === '/api/v2/auth/refresh' ? 'cloud refresh' : 'cloud API';
    cloudRequests += 1;
    if (quietRecovery && request.url === '/api/v2/homes/' + homeId + '/runtime') {
      json(response, 200, {home_id: homeId, event_sequence: 7, world_revision: 0,
        config_revision: 2, lifecycle: 'shadow', edge: {state: 'online'}});
      return;
    }
    if (oversizedRuntime && request.url === `/api/v2/homes/${homeId}/runtime`) {
      // A chunked response has no declared size. Enforce the limit as it arrives.
      response.writeHead(200, {'content-type': 'application/json'});
      for (let index = 0; index < 144; ++index) response.write(Buffer.alloc(65536, 32));
      response.end();
      return;
    }
    if (request.url === '/api/v2/auth/refresh' && refreshReplacement) {
      // The response is in flight while another CLI process replaces storage.
      writeFileSync(sessionPath, JSON.stringify(refreshReplacement), {mode: 0o600});
      refreshResponses += 1;
      json(response, 200, {
        accessToken: 'rotated-access-token',
        refreshToken: 'rotated-refresh-token',
        accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
        refreshTokenExpiresAt: '2099-01-02T00:00:00.000Z',
      });
      return;
    }
    if (request.method === 'PUT') cloudPuts += 1;
    json(response, 503, {error: {code: 'cloud_offline'}});
  });
  cloudServer.on('upgrade', (request, socket) => {
    lastRequest = 'stream upgrade';
    cloudUpgrades += 1;
    const key = request.headers['sec-websocket-key'];
    if (!quietRecovery || typeof key !== 'string'
        || request.headers.authorization !== 'Bearer native-access-token-123456789'
        || request.headers['sec-websocket-protocol'] !== 'lumen.v2.protobuf') {
      socket.destroy();
      return;
    }
    resumeCursors.push(new URL(request.url, 'http://localhost').searchParams.get('after_sequence'));
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    openQuietStream(socket, key, homeId, 7);
    socket.on('error', () => socket.destroy());
  });
  const cloudPort = await listen(cloudServer);
  const cloudEndpoint = `http://localhost:${cloudPort}`;
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      endpoint: `http://LOCALHOST:${cloudPort}///`,
      tokens: {
        accessToken: 'native-access-token-123456789',
        accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
        refreshToken: 'native-refresh-token-12345678',
        refreshTokenExpiresAt: '2099-01-02T00:00:00.000Z',
      },
      selectedHomeId: homeId,
      localEdges: {
        [homeId]: {
          endpoint: `https://localhost:${localPort}`,
          token: edgeToken,
        },
      },
    }, null, 2)}\n`,
    {mode: 0o600},
  );

  const environment = {
    ...process.env,
    CURL_CA_BUNDLE: certificate,
    SSL_CERT_FILE: certificate,
    LUMEN_FORCE_SOFTWARE_RENDERER: '1',
    HOME: temporary, APPDATA: temporary, LOCALAPPDATA: temporary,
    XDG_CONFIG_HOME: temporary, XDG_CACHE_HOME: temporary,
    LUMEN_RELEASE_CHANNEL: 'nightly',
    LUMEN_SESSION_FILE: '',
  };
  // Describe failed checks without logging session bytes, request bodies or child output.
  function sessionChanged(priorSession) {
    try {
      return readFileSync(sessionPath, 'utf8') !== priorSession;
    } catch {
      return 'unreadable';
    }
  }
  function describeRun(result, expectedError, priorSession) {
    return JSON.stringify({
      exit: result.code,
      signal: result.signal,
      stdoutBytes: Buffer.byteLength(result.stdout),
      expectedError,
      errorMatched: expectedError && result.stderr.includes(expectedError),
      sessionChanged: priorSession === undefined ? undefined : sessionChanged(priorSession),
      runtimeGets, metadataReads, localGets, localPuts, cloudRequests, cloudPuts,
    });
  }
  const originalSession = readFileSync(sessionPath, 'utf8');
  for (const [endpoint, mode] of [
    [`http://127.0.0.1:${cloudPort}`, '--managed-save-smoke-test'],
    [`${cloudEndpoint}/other`, '--managed-save-smoke-test'],
    [`${cloudEndpoint}/other`, '--graphics-info'],
    [`${cloudEndpoint}/other`, '--smoke-test'],
  ]) {
    const mismatch = await runEditor(`mismatched endpoint, ${mode}`, [
      '--home', homeId, '--endpoint', endpoint, mode, '--renderer=portable',
    ], environment);
    const expected = 'another control-plane endpoint';
    if (mismatch.signal || mismatch.code !== 2 || !mismatch.stderr.includes(expected)
        || localGets || localPuts || cloudRequests || metadataReads || runtimeGets
        || sessionChanged(originalSession)) {
      throw new Error(`Endpoint mismatch check failed for ${mode}. `
        + describeRun(mismatch, expected, originalSession));
    }
  }

  // The controller's temporary CA is trusted only by the runs that opt into it.
  const untrusted = await runEditor('untrusted controller', [
    '--home', homeId, '--endpoint', cloudEndpoint, '--graphics-info', '--renderer=portable',
  ], {...environment, CURL_CA_BUNDLE: '', SSL_CERT_FILE: ''});
  if (untrusted.code !== 2 || localConnections === 0 || localRequests !== 0
      || cloudRequests === 0 || cloudPuts !== 0) {
    throw new Error('An untrusted controller must receive no HTTP requests before cloud fallback. '
      + describeRun(untrusted));
  }

  const result = await runEditor(
    'publish reviewed edit',
    [
      '--home',
      homeId,
      '--endpoint',
      cloudEndpoint,
      '--managed-save-smoke-test',
      '--renderer=portable',
    ],
    environment,
  );
  if (
    result.code !== 0 ||
    result.signal ||
    !result.stdout.includes('Managed world save smoke test passed')
  ) {
    throw new Error('Managed editor save failed. ' + describeRun(result, undefined, originalSession));
  }
  if (metadataReads < 1 || localGets !== 1 || localPuts !== 1 || cloudPuts !== 0) {
    throw new Error(
      `Unexpected writer routing: local GET=${localGets}, local PUT=${localPuts}, cloud PUT=${cloudPuts}.`,
    );
  }
  delayPublication = false;
  const rendered = Number(/frames=(\d+)/u.exec(result.stdout)?.[1] ?? '0');
  if (rendered < 3) {
    throw new Error(`Publisher stopped presenting the UI during delayed HEAD and PUT (${rendered} frames).`);
  }
  if (sentForeignProject || !sentVerifiedProject || !sentReviewedEdit) {
    throw new Error('Expected exactly the reviewed edit of the verified download.');
  }
  // A newer revision may contain identical bytes after an explicit rollback.
  // A changed ETag on an unchanged revision can indicate a replacement writer.
  for (const [revision, digest] of [['1', initialDigest], ['0', 'a'.repeat(64)]]) {
    metadataRevision = revision;
    metadataDigest = digest;
    const previousReads = metadataReads;
    const priorSession = readFileSync(sessionPath, 'utf8');
    const stale = await runEditor('stale writer', [
      '--home', homeId, '--endpoint', cloudEndpoint,
      '--managed-save-smoke-test', '--renderer=portable',
    ], environment);
    const expected = 'active layout changed';
    if (stale.signal || stale.code !== 5 || metadataReads <= previousReads || localPuts !== 1
        || cloudPuts !== 0 || !stale.stderr.includes(expected)) {
      throw new Error('Stale publication check failed. ' + describeRun(stale, expected, priorSession));
    }
  }
  metadataRevision = '0';
  metadataDigest = initialDigest;
  for (const mode of ['dropped', 'different']) {
    receiptMode = mode;
    const priorPuts = localPuts;
    const unconfirmed = await runEditor(`${mode} receipt`, [
      '--home', homeId, '--endpoint', cloudEndpoint,
      '--managed-save-smoke-test', '--renderer=portable',
    ], environment);
    const expected = 'Publication unconfirmed. Editor open for review.';
    if (unconfirmed.code !== 5 || localPuts !== priorPuts + 1 || cloudPuts !== 0
        || !unconfirmed.stderr.includes(expected)) {
      throw new Error(`A ${mode} receipt must keep the editor open without replaying the PUT. `
        + describeRun(unconfirmed, expected));
    }
  }
  receiptMode = 'valid';
  const protectedSession = readFileSync(sessionPath, 'utf8');
  runtimeGets = 0;
  stallBackgroundRuntime = true;
  const cloudBeforeShutdown = cloudRequests;
  const upgradesBeforeShutdown = cloudUpgrades;
  const shutdownStarted = performance.now();
  const shutdownResult = await runEditor('pending read during shutdown', [
    '--home', homeId, '--endpoint', cloudEndpoint, '--smoke-test', '--renderer=portable',
  ], {...environment, LUMEN_SMOKE_RUNTIME_PENDING: runtimePending});
  stallBackgroundRuntime = false;
  // Child exit and socket close can be delivered in either order.
  const disconnected = runtimeDisconnected && await Promise.race([
    runtimeDisconnected,
    delay(Math.max(1, 5000 - (performance.now() - shutdownStarted)), false, {ref: false}),
  ]);
  const elapsed = performance.now() - shutdownStarted;
  const upgrades = cloudUpgrades - upgradesBeforeShutdown;
  if (shutdownResult.code !== 0 || stalledRuntimeResponses !== 1 || runtimeGets !== 3
      || !disconnected || elapsed > 5000 || cloudRequests !== cloudBeforeShutdown || upgrades !== 0) {
    throw new Error('Editor shutdown must cancel the background HTTP read without beginning fallback or upgrade. '
      + `Elapsed=${Math.round(elapsed)}ms, pending=${stalledRuntimeResponses}, closed=${!!disconnected}, upgrades=${upgrades}. `
      + describeRun(shutdownResult, undefined, protectedSession));
  }
  if (
    !protectedSession.includes('"version": 2') ||
    protectedSession.includes(edgeToken) ||
    protectedSession.includes('native-access-token')
  ) {
    throw new Error('Native editor did not protect the migrated CLI session.');
  }
  async function runQuietStream(mode, output) {
    resumeCursors.length = 0;
    const run = await runEditor(output === undefined ? mode : 'read-only output', [
      '--home', homeId, '--endpoint', cloudEndpoint, mode, '--renderer=portable',
    ], environment, output);
    if (!resumeCursors.length || resumeCursors.some(cursor => cursor !== '7')) {
      throw new Error(`${mode} did not resume from the cloud cursor. ` + describeRun(run));
    }
    return run;
  }
  quietRecovery = true;
  const quiet = await runQuietStream('--runtime-smoke-test');
  if (quiet.code !== 0 || !quiet.stdout.includes('event=7 world=0 config=2')) {
    throw new Error('Quiet stream did not report its cloud baseline. ' + describeRun(quiet));
  }
  // An authenticated stream alone cannot make a diagnostic with lost output pass.
  const readOnly = openSync(archive, 'r');
  try {
    const missing = await runQuietStream('--runtime-smoke-test', readOnly);
    const expected = 'Could not write the managed editor test result';
    if (missing.code !== 4 || !missing.stderr.includes(expected)) {
      throw new Error('An unwritable output must fail the runtime test. ' + describeRun(missing, expected));
    }
  } finally {
    closeSync(readOnly);
  }
  if (sightGets !== 0) throw new Error('Local sight must be opt-in, including after an authenticated reconnect.');
  const sight = await runQuietStream('--sight-smoke-test');
  quietRecovery = false;
  if (sight.code !== 0 || sightGets === 0 || !sight.stdout.includes('Local sight summary presented')
      || !sight.stdout.includes('event=7 world=0 config=2')) {
    throw new Error('Authenticated local sight should coexist with a quiet cloud stream. ' + describeRun(sight));
  }
  // Changing accounts must invalidate both an opening property and a save
  // that is preparing its first PUT, even on the same server and property.
  for (const phase of ['GET', 'HEAD']) {
    const before = localPuts;
    let replaced = false;
    const next = {...JSON.parse(originalSession), authGeneration: randomUUID()};
    replaceSignIn = method => {
      if (method !== phase || replaced) return;
      writeFileSync(sessionPath, JSON.stringify(next), {mode: 0o600});
      replaced = true;
    };
    const stale = await runEditor(`account replaced during ${phase}`, [
      '--home', homeId, '--endpoint', cloudEndpoint,
      '--managed-save-smoke-test', '--renderer=portable',
    ], environment);
    replaceSignIn = undefined;
    if (!replaced || stale.code !== (phase === 'GET' ? 2 : 5) || stale.signal
        || !stale.stderr.includes('account has changed') || localPuts !== before || cloudPuts !== 0) {
      throw new Error(`The editor must reject a replacement account before publishing after ${phase}. `
        + describeRun(stale, 'account has changed'));
    }
  }
  const originalTokens = {
    accessToken: 'original-access-token',
    refreshToken: 'original-refresh-token',
    accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    refreshTokenExpiresAt: '2099-01-02T00:00:00.000Z',
  };
  writeFileSync(sessionPath, JSON.stringify({endpoint: cloudEndpoint, tokens: originalTokens}), {mode: 0o600});
  oversizedRuntime = true;
  const oversized = await runEditor('oversized cloud response', [
    '--home', homeId, '--endpoint', cloudEndpoint, '--graphics-info', '--renderer=portable',
  ], environment);
  oversizedRuntime = false;
  if (oversized.code !== 2 || !oversized.stderr.includes('response exceeded the client byte limit')) {
    throw new Error('Native editor did not reject an oversized chunked runtime response at its byte boundary.');
  }
  for (const replacement of [
    {endpoint: 'https://new-account.invalid', tokens: originalTokens},
    {endpoint: cloudEndpoint},
    {endpoint: cloudEndpoint, tokens: {...originalTokens, refreshToken: 'new-account-refresh'}},
    {endpoint: cloudEndpoint, tokens: originalTokens, selectedHomeId: 'new-selection',
      localEdges: {'other-home': {endpoint: 'https://other-edge.invalid', token: edgeToken}}},
  ]) {
    writeFileSync(sessionPath, JSON.stringify({endpoint: cloudEndpoint, tokens: originalTokens}), {mode: 0o600});
    refreshReplacement = replacement;
    const previousResponses = refreshResponses;
    const failedRuntime = await runEditor('refresh during session replacement', [
      '--home', homeId, '--endpoint', cloudEndpoint, '--graphics-info', '--renderer=portable',
    ], environment);
    if (failedRuntime.code !== 2 || refreshResponses !== previousResponses + 1) {
      throw new Error('Session race fixture did not execute exactly one refresh.');
    }
    let persisted = JSON.parse(readFileSync(sessionPath, 'utf8'));
    if (persisted.version === 2) {
      const decoded = command(dpapi, ['unprotect'], {
        input: Buffer.from(persisted.protected_payload, 'base64'),
      });
      persisted = JSON.parse(decoded.stdout);
    }
    if (replacement.selectedHomeId) {
      if (persisted.selectedHomeId !== replacement.selectedHomeId
          || persisted.localEdges?.['other-home']?.token !== edgeToken
          || persisted.tokens?.refreshToken !== 'rotated-refresh-token') {
        throw new Error('Native refresh lost a concurrent selection/binding update.');
      }
    } else if (!isDeepStrictEqual(persisted, replacement)) {
      throw new Error('Native refresh restored a signed-out or replaced account.');
    }
  }
  refreshReplacement = undefined;
  if (readFileSync(stableSession,'utf8') !== '{"endpoint":"https://stable.invalid"}'
      || !statSync(join(nightlyCache,homeId)).isDirectory()) {
    throw new Error('Nightly must isolate its managed sessions and editor cache.');
  }
  if (!isDeepStrictEqual(readdirSync(homeCache).sort(), originalEntries)
      || readFileSync(oldManifest, 'utf8') !== foreignManifest
      || readFileSync(join(otherSession, 'draft'), 'utf8') !== 'preserve me') {
    throw new Error('Closing a managed editor must remove only its own working copies.');
  }
  console.log(
    `native editor local-edge writer integration passed (${randomUUID()})`,
  );
} finally {
  if (localServer) {
    await new Promise((resolve) => localServer.close(resolve));
  }
  if (cloudServer) {
    const closed = new Promise((resolve) => cloudServer.close(resolve));
    // HTTP server shutdown leaves upgraded WebSocket connections to the caller.
    for (const socket of upgradedSockets) socket.destroy();
    await closed;
  }
  rmSync(temporary, {recursive: true, force: true});
}
