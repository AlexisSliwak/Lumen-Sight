import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {
  createPlatformSessionProtector,
  UnreadableSessionError,
  SessionStore,
  type SessionProtector,
} from '../services/session-store.js';

const roots: string[] = [];

test('session transactions serialize across processes and recover a crashed holder', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-process-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const moduleUrl = new URL('../services/session-store.js', import.meta.url).href;
  const script = `
    import {SessionStore} from ${JSON.stringify(moduleUrl)};
    const mode = process.argv[2];
    const provider = {
      protection: 'windows-dpapi-current-user',
      async protect(_, value) {
        if (mode === 'crash') { process.stdout.write('locked'); await new Promise(() => {}); }
        return Buffer.from(value).toString('base64');
      },
      async unprotect(_, value) { return Buffer.from(value, 'base64').toString(); }
    };
    const store = new SessionStore(process.argv[1], provider);
    if (mode === 'crash') setInterval(() => {}, 1000);
    for (let i = 0; i < (mode === 'crash' ? 1 : 10); i++) {
      await store.update('https://control.test', current => ({...current,
        selectedHomeId: String(Number(current.selectedHomeId ?? 0) + 1)}));
    }
  `;
  const run = (mode: string) => spawn(process.execPath, ['--input-type=module', '-e', script, path, mode], {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
  const children = [run('increment'), run('increment')];
  await Promise.all(children.map(async child => {
    let diagnostic = '';
    child.stderr.on('data', value => { diagnostic += String(value); });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, diagnostic);
  }));
  const crashed = run('crash');
  try {
    await once(crashed.stdout, 'data');
  } finally {
    const stopped = once(crashed, 'exit');
    crashed.kill();
    await stopped;
  }
  const resumed = run('increment');
  const [code] = await once(resumed, 'exit');
  assert.equal(code, 0);
  const metadata = JSON.parse(await readFile(path, 'utf8')) as {protected_payload: string};
  const session = JSON.parse(Buffer.from(metadata.protected_payload, 'base64').toString()) as {selectedHomeId: string};
  assert.equal(session.selectedHomeId, '30');
  await assert.rejects(stat(`${path}.lock`), {code: 'ENOENT'});
});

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

  async delete(reference: string): Promise<void> {
    this.values.delete(reference);
  }

  async protect(
    reference: string,
    plaintext: string,
  ): Promise<undefined> {
    if (this.fail) {
      throw new Error(
        'Secure session storage failed. Secret Service is unavailable.',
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

test('late deletion cleanup never removes a newer sign-in or a different coordinator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-deleted-session-'));
  roots.push(root);
  const store = new SessionStore(join(root, 'session.json'), new MemorySecretService());
  const latest = {endpoint: 'https://one.test', authGeneration: 'new', selectedHomeId: 'keep'};
  await store.save(latest);
  await store.clearIfCurrent({...latest, authGeneration: 'old'});
  await store.clearIfCurrent({...latest, endpoint: 'https://two.test'});
  assert.deepEqual(await store.load(latest.endpoint), latest);
  await store.clearIfCurrent(latest);
  const cleared = await store.load(latest.endpoint);
  assert.equal(cleared.selectedHomeId, undefined);
  assert.notEqual(cleared.authGeneration, latest.authGeneration);
});

for (const phase of ['inspect', 'reap', 'marker', 'release'] as const) {
  test(`session lock survives a Windows sharing violation during ${phase} without replaying the update`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lumen-session-sharing-'));
    roots.push(root);
    const path = join(root, 'session.json');
    const lock = path + '.lock';
    const store = new SessionStore(path, new MemorySecretService());
    const denied = async () => {
      throw Object.assign(new Error('Sharing violation'), {code: 'EPERM'});
    };
    if (phase === 'inspect' || phase === 'reap') {
      // Windows rejects a directory rename over an empty lock. POSIX can
      // replace it, so model the same contention on every test host.
      await filesystem.mkdir(lock);
      t.mock.method(filesystem, 'rename').mock.mockImplementationOnce(denied);
    }
    const failure = phase === 'inspect'
      ? t.mock.method(filesystem, 'readdir')
      : phase === 'marker'
        ? t.mock.method(filesystem, 'unlink')
        : t.mock.method(filesystem, 'rmdir');
    failure.mock.mockImplementationOnce(denied);
    syncBuiltinESMExports();
    let calls = 0;
    try {
      await store.update(signedInSession.endpoint, current => {
        calls++;
        return {...current, selectedHomeId: 'home-1'};
      });
      assert.ok(failure.mock.callCount() >= 1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(calls, 1);
    await assert.rejects(stat(lock), {code: 'ENOENT'});
    assert.equal((await store.load(signedInSession.endpoint)).selectedHomeId, 'home-1');
  });
}

test('a timed out contender preserves a live or unknown session owner', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-contended-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const lock = path + '.lock';
  const store = new SessionStore(path, new MemorySecretService());
  await filesystem.mkdir(lock);
  let clock = 0;
  t.mock.method(performance, 'now', () => clock += 10_000);
  for (const owner of [`owner-${process.pid}-00000000-0000-4000-8000-000000000123`, 'unknown-owner']) {
    const marker = join(lock, owner);
    await writeFile(marker, 'preserve');
    await assert.rejects(store.update(signedInSession.endpoint, () => {
      throw new Error('An update ran without lock ownership.');
    }), /busy in another process/u);
    assert.equal(await readFile(marker, 'utf8'), 'preserve');
    assert.deepEqual(await filesystem.readdir(root), ['session.json.lock']);
    await filesystem.unlink(marker);
  }
});

test('persistent sharing violations stop cleanup without replaying a committed update', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-busy-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const store = new SessionStore(path, new MemorySecretService());
  const busy = t.mock.method(filesystem, 'rmdir', async () => {
    throw Object.assign(new Error('Directory busy'), {code: 'EBUSY'});
  });
  syncBuiltinESMExports();
  let calls = 0;
  try {
    await assert.rejects(store.update(signedInSession.endpoint, current => {
      calls++;
      return {...current, selectedHomeId: 'home-1'};
    }), {code: 'EBUSY'});
    assert.equal(busy.mock.callCount(), 4);
  } finally {
    busy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(calls, 1);
  assert.equal((await store.load(signedInSession.endpoint)).selectedHomeId, 'home-1');
});

test('session cleanup propagates an unexpected filesystem error without deleting another marker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-io-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const store = new SessionStore(path, new MemorySecretService());
  const marker = join(path + '.lock', 'unknown-owner');
  const mocked = t.mock.method(filesystem, 'rmdir', async () => {
    await writeFile(marker, 'preserve');
    throw Object.assign(new Error('Storage failure'), {code: 'EIO'});
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.save(signedInSession), {code: 'EIO'});
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(marker, 'utf8'), 'preserve');
});

test('immutable provider publication preserves the current secret on failure and orphan writes', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-provider-publication-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const provider = new MemorySecretService();
  const store = new SessionStore(path, provider);
  await store.save(signedInSession);
  const before = await readFile(path, 'utf8');
  const initial = JSON.parse(before) as {reference: string};
  const rename = filesystem.rename;
  const mocked = context.mock.method(filesystem, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[1] === path) throw new Error('Synthetic metadata failure');
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.save({...signedInSession, selectedHomeId: 'failed'}), /atomically replace/);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await store.load(signedInSession.endpoint), signedInSession);
  assert.deepEqual([...provider.values.keys()], [initial.reference]);
  await store.save({...signedInSession, selectedHomeId: 'new'});
  const current = JSON.parse(await readFile(path, 'utf8')) as {reference: string};
  assert.notEqual(current.reference, initial.reference);
  assert.deepEqual([...provider.values.keys()], [current.reference]);
  // Model a provider child completing after its parent died and another
  // process published a newer session. Its old reference cannot be current.
  await provider.protect(initial.reference, JSON.stringify(signedInSession));
  assert.equal((await store.load(signedInSession.endpoint)).selectedHomeId, 'new');
  for (let index = 0; index < 5; index += 1) await store.save({...signedInSession, selectedHomeId: String(index)});
  assert.equal(provider.values.size, 2, 'ordinary saves retain only current plus the simulated orphan');
});

test('reset can recover a missing credential, but leaves a locked store or a newer login alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-session-reset-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const provider = new MemorySecretService();
  const store = new SessionStore(path, provider);
  const {endpoint} = signedInSession;
  await store.save(signedInSession);
  const metadata = await readFile(path, 'utf8');
  provider.values.clear();
  await assert.rejects(store.load(endpoint), UnreadableSessionError);
  await assert.rejects(store.update(endpoint, () => ({endpoint})), UnreadableSessionError);
  provider.fail = true;
  await assert.rejects(store.resetUnreadable(endpoint), /unavailable/);
  assert.equal(await readFile(path, 'utf8'), metadata);
  provider.fail = false;
  await store.resetUnreadable(endpoint);
  const cleared = await store.load(endpoint);
  assert.equal(cleared.tokens, undefined);
  assert.equal(cleared.localEdges, undefined);
  assert.ok(cleared.authGeneration);
  assert.equal(provider.values.size, 1);
  await store.save(signedInSession);
  await assert.rejects(store.resetUnreadable(endpoint), /readable again/);
  assert.deepEqual(await store.load(endpoint), signedInSession);
});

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
    /Secure session storage failed.*Secret Service is unavailable/u,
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
  const signedOut = await store.load('https://fallback.example.test');
  assert.equal(signedOut.endpoint, 'https://control.example.test');
  assert.equal(signedOut.tokens, undefined);
  assert.equal(signedOut.localEdges, undefined);
  assert.equal(typeof signedOut.authGeneration, 'string');
  assert.doesNotMatch(
    await readFile(path, 'utf8'),
    /access-secret|refresh-secret|edge-secret/u,
  );
});

test(
  'macOS Keychain preserves a large signed-in session across service restarts',
  {skip: process.platform !== 'darwin'},
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumen-session-keychain-'));
    roots.push(root);
    const path = join(root, 'session.json');
    const session = {
      ...signedInSession,
      tokens: {...signedInSession.tokens, accessToken: 'access-secret'.repeat(160)},
      selectedHomeId: 'café-夜',
    };
    const store = new SessionStore(path);
    await store.verifyProtection();
    await store.save(session);
    const text = await readFile(path, 'utf8');
    const metadata: unknown = JSON.parse(text);
    assert.ok(typeof metadata === 'object' && metadata !== null &&
      'reference' in metadata && typeof metadata.reference === 'string');
    const provider = createPlatformSessionProtector();
    try {
      assert.deepEqual(metadata, {
        version: 2, protection: 'macos-keychain', reference: metadata.reference,
      });
      assert.doesNotMatch(text, /access-secret|refresh-secret|edge-secret/u);
      assert.deepEqual(await new SessionStore(path).load(session.endpoint), session);
    } finally {
      await provider.delete?.(metadata.reference);
    }
    await assert.rejects(new SessionStore(path).load(session.endpoint), /macOS Keychain/u);
  },
);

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
