import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {
  SessionStore,
  type SessionProtector,
} from '../services/session-store.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, {recursive: true, force: true}),
    ),
  );
});

class MemorySecretService implements SessionProtector {
  readonly protection = 'linux-secret-service' as const;
  readonly values = new Map<string, string>();
  fail = false;

  async protect(
    reference: string,
    plaintext: string,
  ): Promise<undefined> {
    if (this.fail) {
      throw new Error(
        'Secure CLI session storage failed. Secret Service is unavailable.',
      );
    }
    this.values.set(reference, plaintext);
    return undefined;
  }

  async unprotect(
    reference: string,
    protectedPayload?: string,
  ): Promise<string> {
    if (protectedPayload !== undefined) {
      throw new Error('external provider received embedded payload');
    }
    const value = this.values.get(reference);
    if (value === undefined) throw new Error('missing secret');
    return value;
  }
}

const signedInSession = {
  endpoint: 'https://control.example.test',
  selectedHomeId: 'home-1',
  tokens: {
    accessToken: 'access-secret',
    accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    refreshToken: 'refresh-secret',
    refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
  },
  localEdges: {
    'home-1': {
      endpoint: 'https://edge.example.test',
      token: 'edge-secret',
    },
  },
} as const;

test('session metadata contains only an OS credential reference', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-v2-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const provider = new MemorySecretService();
  const store = new SessionStore(path, provider);

  await store.save(signedInSession);
  const metadataText = await readFile(path, 'utf8');
  const metadata = JSON.parse(metadataText) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(metadata).sort(),
    ['protection', 'reference', 'version'],
  );
  assert.equal(metadata.version, 2);
  assert.equal(metadata.protection, 'linux-secret-service');
  assert.doesNotMatch(
    metadataText,
    /access-secret|refresh-secret|edge-secret/u,
  );
  assert.deepEqual(
    await store.load('https://fallback.example.test'),
    signedInSession,
  );
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});

test('legacy plaintext is migrated only after secure provider success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-migration-'));
  roots.push(root);
  const path = join(root, 'session.json');
  await writeFile(path, JSON.stringify(signedInSession), 'utf8');
  const provider = new MemorySecretService();
  const store = new SessionStore(path, provider);

  assert.deepEqual(
    await store.load('https://fallback.example.test'),
    signedInSession,
  );
  const migrated = await readFile(path, 'utf8');
  assert.doesNotMatch(
    migrated,
    /access-secret|refresh-secret|edge-secret/u,
  );
  assert.equal(
    (JSON.parse(migrated) as {version: number}).version,
    2,
  );
});

test('legacy migration fails closed when secure storage is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-fail-closed-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const legacy = JSON.stringify(signedInSession);
  await writeFile(path, legacy, 'utf8');
  const provider = new MemorySecretService();
  provider.fail = true;
  const store = new SessionStore(path, provider);

  await assert.rejects(
    store.load('https://fallback.example.test'),
    /Secure CLI session storage failed.*Secret Service is unavailable/u,
  );
  assert.equal(await readFile(path, 'utf8'), legacy);
});

test('logout replaces stored credentials with a protected signed-out session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-clear-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const provider = new MemorySecretService();
  const store = new SessionStore(path, provider);
  await store.save(signedInSession);

  await store.clear('https://control.example.test');
  assert.deepEqual(
    await store.load('https://fallback.example.test'),
    {endpoint: 'https://control.example.test'},
  );
  assert.doesNotMatch(
    await readFile(path, 'utf8'),
    /access-secret|refresh-secret|edge-secret/u,
  );
});

test(
  'Windows DPAPI CurrentUser round-trips without plaintext metadata',
  {skip: process.platform !== 'win32'},
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumen-session-dpapi-'));
    roots.push(root);
    const path = join(root, 'session.json');
    const store = new SessionStore(path);
    await store.save(signedInSession);
    const metadata = await readFile(path, 'utf8');
    assert.match(metadata, /windows-dpapi-current-user/u);
    assert.doesNotMatch(
      metadata,
      /access-secret|refresh-secret|edge-secret/u,
    );
    assert.deepEqual(
      await new SessionStore(path).load(
        'https://fallback.example.test',
      ),
      signedInSession,
    );
  },
);
