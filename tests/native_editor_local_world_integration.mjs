import {createHash, randomUUID} from 'node:crypto';
import {
  mkdtempSync,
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

const [nativeEditor, projectFixture, openssl, tar] =
  process.argv.slice(2);
if (!nativeEditor || !projectFixture || !openssl || !tar) {
  throw new Error(
    'Expected native editor, project fixture, openssl, and tar paths.',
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
const sessionPath = join(temporary, 'session.json');

function command(executable, arguments_, options = {}) {
  const result = spawnSync(executable, arguments_, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      `${executable} failed (${result.status}): ${result.stderr ?? ''}`,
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

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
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

function runEditor(arguments_, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(nativeEditor, arguments_, {
      env: environment,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Native editor local-world smoke timed out.'));
    }, 20_000);
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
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
try {
  command(projectFixture, [world]);
  if (!statSync(world).isDirectory()) {
    throw new Error('Test fixture did not create a world project.');
  }
  const worldFiles = filesBelow(world);
  if (worldFiles.length === 0) {
    throw new Error('Test fixture created an empty world project.');
  }
  command(tar, ['--format=ustar', '-cf', archive, '-C', world, ...worldFiles]);
  const initialBundle = readFileSync(archive);
  const initialDigest = createHash('sha256')
    .update(initialBundle)
    .digest('hex');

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
  let cloudPuts = 0;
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
        json(response, 200, {
          home: {
            id: homeId,
            name: 'Native Edge World',
            lifecycle: 'shadow',
            world_revision: 0,
            config_revision: 0,
            event_sequence: 0,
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
      if (request.method === 'GET' && request.url === worldPath) {
        localGets += 1;
        replaceSignIn?.();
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
        const digest = createHash('sha256').update(committed).digest('hex');
        json(response, 200, {
          digest,
          world_revision: 1,
          cloud_sync: 'queued',
        });
        return;
      }
      json(response, 404, {error: {code: 'not_found'}});
    },
  );
  const localPort = await listen(localServer, 'localhost');

  cloudServer = createHttpServer((request, response) => {
    if (request.method === 'PUT') cloudPuts += 1;
    json(response, 503, {error: {code: 'cloud_offline'}});
  });
  const cloudPort = await listen(cloudServer);
  const cloudEndpoint = `http://127.0.0.1:${cloudPort}`;
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      endpoint: cloudEndpoint,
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

  const session = JSON.parse(readFileSync(sessionPath, 'utf8'));
  const openManaged = endpoint => runEditor(
    [
      '--home',
      homeId,
      '--endpoint',
      endpoint,
      '--managed-save-smoke-test',
      '--renderer=portable',
    ],
    {
      ...process.env,
      CURL_CA_BUNDLE: certificate,
      SSL_CERT_FILE: certificate,
      LUMEN_FORCE_SOFTWARE_RENDERER: '1',
      LUMEN_SESSION_FILE: sessionPath,
    },
  );
  const result = await openManaged(cloudEndpoint);
  if (
    result.code !== 0 ||
    result.signal ||
    !result.stdout.includes('Managed world save smoke test passed')
  ) {
    throw new Error(
      `Native editor failed (${result.code ?? result.signal}): ${result.stderr}\n${result.stdout}`,
    );
  }
  if (localGets !== 1 || localPuts !== 1 || cloudPuts !== 0) {
    throw new Error(
      `Unexpected writer routing: local GET=${localGets}, local PUT=${localPuts}, cloud PUT=${cloudPuts}.`,
    );
  }
  const protectedSession = readFileSync(sessionPath, 'utf8');
  if (
    !protectedSession.includes('"version": 2') ||
    protectedSession.includes(edgeToken) ||
    protectedSession.includes('native-access-token')
  ) {
    throw new Error('Native editor did not protect the migrated desktop session.');
  }
  // Another workspace can change accounts between selecting and opening a property.
  const previousWrites = localPuts;
  const other = await openManaged(`http://localhost:${cloudPort}`);
  if (other.code === 0 || other.signal || localPuts !== previousWrites ||
      !other.stderr.includes('server has changed')) {
    throw new Error('A stale property window must stop before using another server’s session.');
  }
  replaceSignIn = () => {
    writeFileSync(sessionPath, JSON.stringify({...session, authGeneration: randomUUID()}), {mode: 0o600});
  };
  const differentUser = await openManaged(cloudEndpoint);
  if (differentUser.code !== 5 || differentUser.signal ||
      !differentUser.stderr.includes('account has changed') || localGets !== 2 || localPuts !== previousWrites) {
    throw new Error('The model must not publish across a change of account on the same server.');
  }
  console.log(
    `native editor local-edge writer integration passed (${randomUUID()})`,
  );
} finally {
  if (localServer) {
    await new Promise((resolve) => localServer.close(resolve));
  }
  if (cloudServer) {
    await new Promise((resolve) => cloudServer.close(resolve));
  }
  rmSync(temporary, {recursive: true, force: true});
}
