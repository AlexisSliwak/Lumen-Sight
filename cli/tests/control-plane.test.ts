import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {
  ControlPlaneError,
  HttpControlPlaneClient,
  temporaryReadFailure,
  type CameraSourceInput,
} from '../services/control-plane.js';
import {
  SessionStore,
  UnreadableSessionError,
  type CliSession,
  type SessionProtector,
} from '../services/session-store.js';

const roots: string[] = [];

for (const operation of ['login', 'bind'] as const) {
test(`cross-client logout fences pending ${operation} credential publication`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-pending-identity-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const sessions = new SessionStore(path, new TestSessionProtector());
  await sessions.save({endpoint: 'https://control.test', tokens: {
    accessToken: 'old', refreshToken: 'old-refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const client = new HttpControlPlaneClient({endpoint: 'https://control.test', sessionStore: sessions,
    fetchImplementation: async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/device/token') || url.startsWith('https://edge.test')) {
        entered.resolve(); await resume.promise;
        return operation === 'login' ? jsonResponse({access_token: 'new', refresh_token: 'new-refresh',
          access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'})
          : jsonResponse({homes: [{id: 'home-1', config_revision: 0}]});
      }
      return jsonResponse({id: 'home-1', role: 'owner'});
    }});
  const pending = assert.rejects(operation === 'login'
    ? client.pollDeviceLogin({deviceCode: 'device', userCode: 'user', verificationUri: 'https://control.test', interval: 1, expiresIn: 60})
    : client.connectLocalEdge('home-1', 'https://edge.test', 'private-edge-token'), /no longer active|session changed/);
  await entered.promise;
  await new HttpControlPlaneClient({endpoint: client.endpoint,
    sessionStore: new SessionStore(path, new TestSessionProtector()),
    fetchImplementation: async () => jsonResponse({logged_out: true})}).logout();
  resume.resolve();
  await pending;
  const result = await sessions.load(client.endpoint);
  assert.equal(result.tokens, undefined);
  assert.equal(result.localEdges, undefined);
});
}

class TestSessionProtector implements SessionProtector {
  readonly protection = 'windows-dpapi-current-user' as const;

  async protect(
    _reference: string,
    plaintext: string,
  ): Promise<string> {
    return Buffer.from(plaintext, 'utf8').toString('base64');
  }

  async unprotect(
    _reference: string,
    protectedPayload?: string,
  ): Promise<string> {
    if (!protectedPayload) throw new Error('missing test payload');
    return Buffer.from(protectedPayload, 'base64').toString('utf8');
  }
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, {recursive: true, force: true})),
  );
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

test('only transient transport or service errors allow plan and sight retries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-sight-retry-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  const endpoint = 'https://control.test';
  await sessions.save({endpoint, selectedHomeId:'room',
    localEdges: {room: {endpoint:'https://edge.test', token:'simulated'}},
    tokens:{accessToken:'simulated',refreshToken:'simulated',
      accessTokenExpiresAt:'2099-01-01T00:00:00Z',refreshTokenExpiresAt:'2099-01-01T00:00:00Z'}});
  let role = 'owner';
  let connected = true;
  let local = () => jsonResponse({});
  let requests = 0;
  const client = new HttpControlPlaneClient({endpoint,sessionStore:sessions,
    fetchImplementation: async input => {
      if (String(input).startsWith('https://edge.test/')) {
        requests++;
        return local();
      }
      if (!connected) throw new TypeError('Network down');
      return jsonResponse({id:'room',role});
    }});
  const read = await client.openSightMonitor('room');
  for (const status of [408,429,500,502,503,504,400,403,404,409,410,428]) {
    local = () => jsonResponse({error:{code:'read_failure'}},status);
    const expected = [408,429,500,502,503,504].includes(status);
    await assert.rejects(read(), (error: unknown) => temporaryReadFailure(error) === expected);
  }
  local = () => { throw new TypeError('Offline'); };
  await assert.rejects(client.localPlan('room'), temporaryReadFailure);
  local = () => jsonResponse({home_id:'other',world_revision:1,age_ms:1,zones:[]});
  await assert.rejects(read(), (error: unknown) => !temporaryReadFailure(error));
  local = () => jsonResponse({home_id:'room',world_revision:1,age_ms:5,zones:[]});
  assert.deepEqual(await read(), {worldRevision:1,ageMs:5,zones:[]});
  const reads = requests;
  connected = false;
  await assert.rejects(client.openSightMonitor('room'), temporaryReadFailure);
  connected = true;
  role = 'viewer';
  await assert.rejects(client.localPlan('room'), (error: unknown) =>
    error instanceof ControlPlaneError && error.statusCode === 403 && !temporaryReadFailure(error));
  assert.equal(requests, reads, 'denied access never starts a controller request');
});

for (const replacement of ['login', 'logout-login', 'rotation'] as const) {
test(`a delayed unauthorized mutation preserves account identity across ${replacement}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-retry-account-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const endpoint = 'https://control.example.test';
  const sessions = new SessionStore(path, new TestSessionProtector());
  await sessions.save({endpoint, authGeneration: 'account-a', tokens: {
    accessToken: 'account-a', refreshToken: 'account-a-refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const authorizations: (string | null)[] = [];
  const keys: (string | null)[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async (_input, init) => {
      authorizations.push(new Headers(init?.headers).get('authorization'));
      keys.push(new Headers(init?.headers).get('idempotency-key'));
      if (authorizations.length === 1) {
        entered.resolve(); await release.promise;
        return jsonResponse({error: {code: 'expired', message: 'Expired'}}, 401);
      }
      return jsonResponse({home_id: 'same-account-home'});
    }});
  const work = client.createHome({name: 'Account A intended home'});
  const settled = replacement === 'rotation' ? work : assert.rejects(work, /session changed/);
  await entered.promise;
  const otherStore = new SessionStore(path, new TestSessionProtector());
  if (replacement === 'rotation') {
    await otherStore.update(endpoint, session => ({...session, tokens: {
      accessToken: 'account-a-rotated', refreshToken: 'account-a-refresh-rotated',
      accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
    }}));
  } else {
    const other = new HttpControlPlaneClient({endpoint, sessionStore: otherStore,
      fetchImplementation: async url => String(url).endsWith('/auth/logout') ? jsonResponse({logged_out: true})
        : jsonResponse({access_token: 'account-b', refresh_token: 'account-b-refresh',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'})});
    if (replacement === 'logout-login') await other.logout();
    await other.pollDeviceLogin({deviceCode: 'device', userCode: 'user', verificationUri: endpoint, interval: 1, expiresIn: 30});
  }
  release.resolve();
  await settled;
  assert.deepEqual(authorizations, replacement === 'rotation'
    ? ['Bearer account-a', 'Bearer account-a-rotated'] : ['Bearer account-a']);
  if (replacement === 'rotation') assert.equal(keys[0], keys[1]);
});
}

for (const boundary of ['expired-preflight', 'retry-load'] as const) {
test(`account changes at the ${boundary} await boundary cannot adopt replacement credentials`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-retry-boundary-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const replacement: CliSession = {endpoint, authGeneration: 'account-b', tokens: {
    accessToken: 'account-b', refreshToken: 'account-b-refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }};
  class SwitchingStore extends SessionStore {
    reads = 0;
    override async load(fallback: string): Promise<CliSession> {
      const previous = await super.load(fallback);
      this.reads++;
      if (boundary === 'expired-preflight' && this.reads === 1) {
        await super.save(replacement);
        return previous;
      }
      if (boundary === 'retry-load' && this.reads === 3) {
        await super.save(replacement);
        return super.load(fallback);
      }
      return previous;
    }
  }
  const sessions = new SwitchingStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({endpoint, authGeneration: 'account-a', tokens: {
    accessToken: 'account-a', refreshToken: 'account-a-refresh',
    accessTokenExpiresAt: boundary === 'expired-preflight' ? '2000-01-01T00:00:00Z' : '2099-01-01T00:00:00Z',
    refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const requests: {url: string; authorization: string | null}[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async (input, init) => {
      const url = String(input);
      requests.push({url, authorization: new Headers(init?.headers).get('authorization')});
      return url.endsWith('/auth/refresh')
        ? jsonResponse({access_token: 'account-a-rotated', refresh_token: 'account-a-rotated-refresh',
            access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'})
        : jsonResponse({error: {code: 'expired', message: 'Expired'}}, 401);
    }});
  await assert.rejects(client.createHome({name: 'Account A intended home'}), /session changed/);
  assert.equal(requests.length, boundary === 'expired-preflight' ? 0 : 2);
  assert.ok(requests.every(request => request.authorization !== 'Bearer account-b'));
  assert.equal((await sessions.load(endpoint)).authGeneration, 'account-b');
});
}

test('an expired request cannot join another account refresh already in flight', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-refresh-join-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const path = join(root, 'session.json');
  const published = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readReplacement = Promise.withResolvers<void>();
  class PausedStore extends SessionStore {
    override async load(defaultEndpoint: string): Promise<CliSession> {
      const saved = await super.load(defaultEndpoint);
      if (saved.authGeneration === 'account-b') readReplacement.resolve();
      return saved;
    }
    override async update(defaultEndpoint: string, update: (session: CliSession) => CliSession,
      options: {readonly resetCorruptMetadata?: boolean} = {}): Promise<CliSession> {
      const saved = await super.update(defaultEndpoint, update, options);
      published.resolve(); await release.promise;
      return saved;
    }
  }
  const sessions = new PausedStore(path, new TestSessionProtector());
  const expired = {accessToken: 'account-a', refreshToken: 'account-a-refresh',
    accessTokenExpiresAt: '2000-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z'};
  await sessions.save({endpoint, authGeneration: 'account-a', tokens: expired});
  const authorizations: (string | null)[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async (input, init) => {
      if (String(input).endsWith('/auth/refresh')) return jsonResponse({
        access_token: 'account-a-rotated', refresh_token: 'account-a-refresh-rotated',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'});
      authorizations.push(new Headers(init?.headers).get('authorization'));
      return jsonResponse({id: 'account-a', memberships: []});
    }});
  const original = client.whoami();
  await published.promise;
  await new SessionStore(path, new TestSessionProtector()).save({endpoint,
    authGeneration: 'account-b', tokens: {...expired, accessToken: 'account-b', refreshToken: 'account-b-refresh'}});
  // Hold the first refresh after its durable commit while the second request reads B.
  const joined = client.whoami();
  const rejected = assert.rejects(joined, /session changed/);
  await readReplacement.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([original, rejected]);
  assert.deepEqual(authorizations, ['Bearer account-a-rotated']);
});

test('refresh publication respects a new generation even when replacement token strings match', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-refresh-generation-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({endpoint, authGeneration: 'before', tokens: {
    accessToken: 'expired', refreshToken: 'same-token', accessTokenExpiresAt: '2000-01-01T00:00:00Z',
    refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async () => {
      started.resolve(); await release.promise;
      return jsonResponse({access_token: 'rotated', refresh_token: 'rotated-refresh',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'});
    }});
  const pending = assert.rejects(client.whoami(), /signed out/);
  await started.promise;
  await sessions.update(endpoint, session => ({...session, authGeneration: 'after'}));
  release.resolve();
  await pending;
  assert.equal((await sessions.load(endpoint)).tokens?.refreshToken, 'same-token');
});

test('a desktop can still use an older coordinator without a confirmation step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-older-auth-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  let requests = 0;
  const client = new HttpControlPlaneClient({endpoint: 'https://control.test', sessionStore: sessions,
    fetchImplementation: async (input, init) => {
      ++requests;
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      if (String(input).endsWith('/auth/device/start')) {
        return jsonResponse({device_code: 'device', user_code: 'short-code',
          verification_uri: 'https://control.test/device', interval: 1, expires_in: 60});
      }
      assert.ok(String(input).endsWith('/auth/device/token'));
      assert.deepEqual(JSON.parse(String(init?.body)), {device_code: 'device', client: 'desktop', confirm_delivery: true});
      return jsonResponse({access_token: 'issued', refresh_token: 'issued-refresh',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-02T00:00:00Z'});
    }});
  await client.pollDeviceLogin(await client.beginDesktopLogin());
  assert.equal(requests, 2);
  assert.equal((await sessions.load(client.endpoint)).tokens?.accessToken, 'issued');
});

test('public device authorization avoids reopening secure storage for every request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-public-auth-'));
  roots.push(root);
  let reads = 0;
  class CountingProtector extends TestSessionProtector {
    override async unprotect(reference: string, payload?: string): Promise<string> {
      reads++;
      return super.unprotect(reference, payload);
    }
  }
  const sessions = new SessionStore(join(root, 'session.json'), new CountingProtector());
  await sessions.save({endpoint: 'https://control.test', authGeneration: 'signed-out'});
  let polls = 0;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.test', sessionStore: sessions,
    fetchImplementation: async (input, options) => {
      assert.equal(new Headers(options?.headers).get('authorization'), null);
      if (String(input).endsWith('/auth/device/start')) {
        return jsonResponse({device_code: 'device', user_code: 'user',
          verification_uri: 'https://control.test/authorize', interval: 1, expires_in: 60});
      }
      assert.ok(String(input).endsWith('/auth/device/token'));
      polls++;
      assert.deepEqual(JSON.parse(String(options?.body)), {device_code: 'device'});
      if (polls < 3) return jsonResponse({error: {code: 'authorization_pending'}}, 428);
      return jsonResponse({access_token: 'new', refresh_token: 'new-refresh',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'});
    },
  });
  const authorization = await client.beginDeviceLogin();
  assert.equal(reads, 0, 'a public device challenge does not need saved account credentials');
  await client.pollDeviceLogin(authorization);
  assert.equal(polls, 3);
  assert.equal(reads, 2, 'only capture the initial identity and recheck it at publication');
  const saved = await sessions.load(client.endpoint);
  assert.equal(saved.tokens?.accessToken, 'new');
  assert.notEqual(saved.authGeneration, 'signed-out');
});

test('changing the control endpoint fences account and local-edge credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-endpoint-session-'));
  roots.push(root);
  const path = join(root, 'session.json');
  const sessions = new SessionStore(path, new TestSessionProtector());
  for (const accessTokenExpiresAt of ['2000-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
    const stored = {
      endpoint: 'https://control.example.test',
      tokens: {accessToken: 'account-access', accessTokenExpiresAt,
        refreshToken: 'account-refresh', refreshTokenExpiresAt: '2099-01-01T00:00:00Z'},
      selectedHomeId: 'home-1',
      localEdges: {'home-1': {endpoint: 'https://edge.example.test', token: 'edge-secret'}},
    };
    await sessions.save(stored);
    const before = await readFile(path, 'utf8');
    let requests = 0;
    const client = new HttpControlPlaneClient({
      endpoint: 'https://other-control.example.test', sessionStore: sessions,
      fetchImplementation: async () => { requests++; return jsonResponse({homes: []}); },
    });
    await assert.rejects(client.listHomes(), /Sign in to LumenSight first/);
    await assert.rejects(client.createMobilePairing('home-1'), /Sign in to LumenSight first/);
    assert.equal(requests, 0);
    assert.equal(await readFile(path, 'utf8'), before);
    assert.deepEqual(await sessions.load(stored.endpoint), stored);
  }

  const client = new HttpControlPlaneClient({
    endpoint: 'HTTPS://CONTROL.EXAMPLE.TEST:443/', sessionStore: sessions,
    fetchImplementation: async (_url, options) => {
      assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer account-access');
      return jsonResponse({homes: []});
    },
  });
  assert.deepEqual(await client.listHomes(), []);
});

async function idleSession() {
  const root = await mkdtemp(join(tmpdir(), 'lumen-idle-session-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  const endpoint = 'https://control.example.test';
  const tokens = {accessToken: 'expired', refreshToken: 'original',
    accessTokenExpiresAt: '2020-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z'};
  await sessions.save({endpoint, authGeneration: 'first', tokens, selectedHomeId: 'home-1'});
  const replacement = {endpoint, authGeneration: 'second',
    tokens: {...tokens, accessToken: 'other', refreshToken: 'new', accessTokenExpiresAt: '2099-01-01T00:00:00Z'}};
  return {endpoint, sessions, replacement};
}

test('readiness only exposes bounded, relevant examples for the requested property', async () => {
  const {endpoint, sessions, replacement} = await idleSession();
  await sessions.save(replacement);
  const code = 'managed_fixture_unavailable';
  const first = {code, kind: 'light', id: 'desk'};
  const report = {home_id: 'home-1', config_revision: 1, world_revision: 2,
    active_lease: true, blockers: [code], can_activate: true};
  let body: unknown = report;
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async url => {
    assert.equal(String(url), endpoint + '/api/v2/homes/home-1/readiness');
    return jsonResponse(body);
  }});
  const read = () => client.readiness('home-1', false);
  const legacy = await read();
  assert.equal(legacy.canActivate, false, 'a returned blocker always wins');
  assert.equal(legacy.affected, undefined);
  body = {...report, affected: [null, 4, {}, {...first, home_id: 'home-2'}, {...first, kind: 'other'},
    {...first, id: 'x'.repeat(257)}, {...first, id: 'a\nb'}, {...first, code: 'unknown'},
    {...first, extra: 'private'}, first, {...first, id: 'lamp'}, {...first, id: 'entry'}, {...first, id: 'hall'}]};
  assert.deepEqual((await read()).affected, [first, {...first, id: 'lamp'}, {...first, id: 'entry'}]);
  body = {...report, blockers: [], affected: [first]};
  assert.deepEqual(await read(), {...legacy, blockers: [], canActivate: true});
  for (const invalid of [{home_id: 'home-2'}, {blockers: [null]}, {world_revision: -1}, {can_activate: 1}]) {
    body = {...report, ...invalid};
    await assert.rejects(read(), /Unexpected activation readiness/u);
  }
});

test('remote logout cannot restore credentials or sign out a newer login, even if the device goes offline', async () => {
  for (const offline of [true, false]) {
    const {endpoint, sessions, replacement} = await idleSession();
    const requests: string[] = [];
    const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
      requests.push(String(url).split('/').at(-1) ?? '');
      if (String(url).endsWith('/auth/refresh')) {
        const local = await sessions.load(endpoint);
        assert.equal(local.tokens, undefined);
        assert.equal(local.selectedHomeId, undefined);
        assert.deepEqual(JSON.parse(String(init?.body)), {refresh_token: 'original'});
        if (offline) throw new Error('private network details');
        await sessions.save(replacement);
        return jsonResponse({access_token: 'renewed', refresh_token: 'rotated',
          access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-02-01T00:00:00Z'});
      }
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer renewed');
      return jsonResponse({logged_out: true});
    }});
    if (offline) {
      await assert.rejects(client.logout(), /Signed out locally/);
      assert.equal((await sessions.load(endpoint)).tokens, undefined);
    } else {
      await client.logout();
      assert.deepEqual(await sessions.load(endpoint), replacement);
    }
    assert.deepEqual(requests, offline ? ['refresh'] : ['refresh', 'logout']);
  }
});

test('sign-out can revoke an idle session while a live request is already renewing it', async () => {
  const {endpoint, sessions} = await idleSession();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let renewals = 0;
  const calls: string[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
    if (String(url).endsWith('/auth/refresh')) {
      if (++renewals > 1) return jsonResponse({error: {code: 'invalid_refresh_token'}}, 401);
      started.resolve();
      await release.promise;
      return jsonResponse({access_token: 'first-renewal', refresh_token: 'rotated',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-02-01T00:00:00Z'});
    }
    calls.push(String(url).split('/').at(-1) + ' ' + new Headers(init?.headers).get('authorization'));
    return jsonResponse({logged_out: true});
  }});
  const pending = assert.rejects(client.listHomes(), /signed out|session changed/i);
  await started.promise;
  const logout = client.logout();
  release.resolve();
  await Promise.all([pending, logout]);
  assert.equal(renewals, 1);
  assert.deepEqual(calls, ['logout Bearer first-renewal']);
  assert.equal((await sessions.load(endpoint)).tokens, undefined);
});

test('a rejected token rotation can use a concurrent renewal only for the same login', async () => {
  for (const sameLogin of [true, false]) {
    const {endpoint, sessions, replacement} = await idleSession();
    const calls: string[] = [];
    const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
      if (String(url).endsWith('/auth/refresh')) {
        await sessions.save({...replacement, authGeneration: sameLogin ? 'first' : 'second'});
        return jsonResponse({error: {code: 'invalid_refresh_token'}}, 401);
      }
      calls.push(new Headers(init?.headers).get('authorization') ?? '');
      return jsonResponse({homes: []});
    }});
    if (sameLogin) assert.deepEqual(await client.listHomes(), []);
    else await assert.rejects(client.listHomes(), error => error instanceof ControlPlaneError && error.code === 'session_changed');
    assert.deepEqual(calls, sameLogin ? ['Bearer other'] : []);
  }
});

test('concurrent expired-token requests share one rotating refresh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-refresh-client-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    tokens: {
      accessToken: 'expired-access-token',
      accessTokenExpiresAt: '2000-01-01T00:00:00.000Z',
      refreshToken: 'single-use-refresh-token',
      refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  let refreshRequests = 0;
  let identityRequests = 0;
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/api/v2/auth/refresh')) {
      refreshRequests += 1;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return jsonResponse({
        access_token: 'rotated-access-token',
        access_token_expires_at: '2099-01-01T00:00:00.000Z',
        refresh_token: 'rotated-refresh-token',
        refresh_token_expires_at: '2099-02-01T00:00:00.000Z',
      });
    }
    assert.equal(
      new Headers(init.headers).get('authorization'),
      'Bearer rotated-access-token',
    );
    identityRequests += 1;
    return jsonResponse({
      id: 'user-1',
      email: 'owner@example.test',
      memberships: [],
    });
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });

  const identities = await Promise.all([client.whoami(), client.whoami()]);

  assert.equal(refreshRequests, 1);
  assert.equal(identityRequests, 2);
  assert.deepEqual(
    identities.map((identity) => identity.id),
    ['user-1', 'user-1'],
  );
  assert.equal(
    (await sessions.load('https://control.example.test')).tokens?.refreshToken,
    'rotated-refresh-token',
  );
});

test('authentication retries preserve the mutation idempotency key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-mutation-retry-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    tokens: {
      accessToken: 'revoked-access',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  const mutationKeys: (string | null)[] = [];
  const fakeFetch = (async (input, init = {}): Promise<Response> => {
    if (String(input).endsWith('/api/v2/auth/refresh')) {
      return jsonResponse({
        access_token: 'fresh-access',
        access_token_expires_at: '2099-01-01T00:00:00.000Z',
        refresh_token: 'fresh-refresh',
        refresh_token_expires_at: '2099-01-01T00:00:00.000Z',
      });
    }
    mutationKeys.push(new Headers(init.headers).get('idempotency-key'));
    return mutationKeys.length === 1
      ? jsonResponse({error: {code: 'expired', message: 'Expired'}}, 401)
      : jsonResponse({home_id: 'home-1'});
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });

  await client.createHome({name: 'My home'});

  assert.equal(mutationKeys.length, 2);
  assert.ok(mutationKeys[0]);
  assert.equal(mutationKeys[0], mutationKeys[1]);
});

test('offline logout still removes the local account and edge credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-offline-logout-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({
    endpoint: 'https://control.example.test',
    tokens: {
      accessToken: 'access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    },
    localEdges: {'home-1': {endpoint: 'https://edge.test', token: 'edge-token'}},
  });
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: (async () => {throw new Error('offline');}) as typeof fetch,
  });

  await assert.rejects(client.logout(), /offline/);
  const signedOut = await sessions.load(client.endpoint);
  assert.equal(signedOut.endpoint, client.endpoint);
  assert.equal(signedOut.tokens, undefined);
  assert.equal(signedOut.localEdges, undefined);
  assert.equal(typeof signedOut.authGeneration, 'string');
});

for (const separateClient of [false, true]) {
test(`logout prevents an in-flight refresh from restoring the CLI session (separate client: ${separateClient})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-logout-refresh-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({
    endpoint: 'https://control.example.test',
    tokens: {
      accessToken: 'expired-access',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: (async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        started.resolve();
        await resume.promise;
        return jsonResponse({
          access_token: 'fresh-access',
          access_token_expires_at: '2099-01-01T00:00:00.000Z',
          refresh_token: 'fresh-refresh',
          refresh_token_expires_at: '2099-01-01T00:00:00.000Z',
        });
      }
      if (url.endsWith('/auth/logout')) return jsonResponse({logged_out: true});
      return jsonResponse({error: {code: 'expired', message: 'Expired'}}, 401);
    }) as typeof fetch,
  });

  const pending = assert.rejects(client.whoami(), /signed out/);
  await started.promise;
  const logoutClient = separateClient ? new HttpControlPlaneClient({
    endpoint: client.endpoint,
    sessionStore: new SessionStore(join(root, 'session.json'), new TestSessionProtector()),
    fetchImplementation: async () => jsonResponse({logged_out: true}),
  }) : client;
  await logoutClient.logout();
  resume.resolve();
  await pending;
  const signedOut = await sessions.load(client.endpoint);
  assert.equal(signedOut.endpoint, client.endpoint);
  assert.equal(signedOut.tokens, undefined);
  assert.equal(signedOut.localEdges, undefined);
  assert.equal(typeof signedOut.authGeneration, 'string');
});
}

test('a rotating refresh preserves home selection changed while it was pending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-refresh-selection-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'expired-access',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: (async (input, init = {}) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        started.resolve();
        await resume.promise;
        return jsonResponse({
          access_token: 'fresh-access',
          access_token_expires_at: '2099-01-01T00:00:00.000Z',
          refresh_token: 'fresh-refresh',
          refresh_token_expires_at: '2099-01-01T00:00:00.000Z',
        });
      }
      if (url.endsWith('/homes/home-2')) return jsonResponse({id: 'home-2'});
      return new Headers(init.headers).get('authorization') === 'Bearer fresh-access'
        ? jsonResponse({id: 'user-1', memberships: []})
        : jsonResponse({error: {code: 'expired', message: 'Expired'}}, 401);
    }) as typeof fetch,
  });

  const pending = client.whoami();
  await started.promise;
  await client.selectHome('home-2');
  resume.resolve();
  await pending;
  assert.equal((await sessions.load(client.endpoint)).selectedHomeId, 'home-2');
});

test('local edge binding is home-scoped, persisted privately, and preferred for physical operations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-local-edge-client-'));
  roots.push(root);
  const sessionPath = join(root, 'session.json');
  const sessions = new SessionStore(
    sessionPath,
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
  });
  const requests: {
    readonly url: string;
    readonly method: string;
    readonly headers: Headers;
    readonly body?: string;
  }[] = [];
  const authoredCamera = {
    id: 'camera-authored-1',
    home_id: 'home-1',
    name: 'Backyard',
    state: 'offline',
    source_kind: 'rtsp',
    profile: 'manual',
    calibrated: false,
    reprojection_error: null,
    cloud_inference_enabled: true,
    inference_fps: 5,
    last_frame_at: null,
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.toString()
          : input;
    const request = {
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      ...(typeof init.body === 'string' ? {body: init.body} : {}),
    };
    requests.push(request);
    if (
      url ===
      'https://control.example.test/api/v2/homes/home-1'
    ) {
      return jsonResponse({
        id: 'home-1',
        household_id: 'household-1',
        name: 'Home',
        role: 'owner',
        lifecycle: 'shadow',
        world_revision: 1,
        config_revision: 9,
        event_sequence: 4,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    if (
      url ===
      'https://control.example.test/api/v2/homes/home-1/cameras'
    ) {
      return jsonResponse({cameras: [authoredCamera]});
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes') {
      return jsonResponse({
        homes: [
          {
            id: 'home-1',
            name: 'Home',
            lifecycle: 'shadow',
            world_revision: 1,
            config_revision: 9,
            event_sequence: 4,
          },
        ],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/discover'
    ) {
      return jsonResponse({
        cameras: [
          {
            endpoint_reference: 'urn:uuid:camera-b',
            xaddrs: ['http://192.0.2.20/onvif/device_service'],
            scopes: [
              'onvif://www.onvif.org/name/Back_Patio',
              'onvif://www.onvif.org/hardware/Cam_2000',
            ],
          },
        ],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect'
    ) {
      return jsonResponse({id: 'camera-authored-1', state: 'offline'}, 201);
    }
    if (
      url ===
        'https://edge.example.test:7341/api/v2/homes/home-1/home-assistant' &&
      request.method === 'PUT'
    ) {
      return jsonResponse({
        configured: true,
        connected: true,
        state: 'online',
        reconnect_attempt: 0,
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/lights/candidates'
    ) {
      return jsonResponse({
        lights: [
          {
            entity_id: 'light.z_last',
            name: 'Z Last',
            reported_state: 'on',
            connected: true,
            observed_at: 1_753_000_000_001,
            selection_attestation: {
              payload: 'signed-z-payload',
              signature: 'signed-z-signature',
            },
          },
          {
            entity_id: 'light.a_first',
            name: 'A First',
            reported_state: 'off',
            connected: true,
            observed_at: 1_753_000_000_000,
            selection_attestation: {
              payload: 'signed-a-payload',
              signature: 'signed-a-signature',
            },
          },
        ],
      });
    }
    if (
      url ===
        'https://control.example.test/api/v2/homes/home-1/lights' &&
      request.method === 'POST'
    ) {
      return jsonResponse(
        {
          id: 'light-a',
          home_id: 'home-1',
          display_name: 'A First',
          entity_id: 'light.a_first',
          classification: 'indoor',
          zone_ids: [],
          inferred_occupancy_eligible: false,
          managed: false,
          desired_on: false,
          reported_state: 'off',
          connected: true,
          override_mode: 'auto',
          last_reason: null,
          observed_at: '2026-07-20T00:00:00.000Z',
        },
        201,
      );
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/mobile-pairings'
    ) {
      return jsonResponse(
        {
          pairing_id: 'pairing-1',
          pairing_code: 'ABCD-EFGH',
          expires_at: '2026-07-20T01:05:00.000Z',
          edge_fingerprint: 'f'.repeat(64),
        },
        201,
      );
    }
    if (
      url ===
        'https://edge.example.test:7341/api/v2/homes/home-1/lease/release' &&
      request.method === 'POST'
    ) {
      return jsonResponse({
        active_lease: false,
        release_attestation: {
          payload: 'edge-release-payload',
          signature: 'edge-release-signature',
        },
      });
    }
    if (
      url ===
        'https://control.example.test/api/v2/homes/home-1/edge/release' &&
      request.method === 'POST'
    ) {
      return jsonResponse({
        released: true,
        home: {
          id: 'home-1',
          household_id: 'household-1',
          name: 'Home',
          role: 'owner',
          lifecycle: 'shadow',
          world_revision: 1,
          config_revision: 10,
          event_sequence: 5,
          created_at: '2026-07-20T00:00:00.000Z',
          updated_at: '2026-07-20T00:01:00.000Z',
        },
      });
    }
    return jsonResponse({error: {code: 'not_found'}}, 404);
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  const localToken = 'local-edge-token-private-value';
  assert.deepEqual(
    await client.connectLocalEdge(
      'home-1',
      'https://edge.example.test:7341/',
      localToken,
    ),
    {
      homeId: 'home-1',
      endpoint: 'https://edge.example.test:7341',
    },
  );
  const persistedText = await readFile(sessionPath, 'utf8');
  assert.doesNotMatch(
    persistedText,
    /cloud-access-token|cloud-refresh-token|local-edge-token-private-value/u,
  );
  const persisted = await sessions.load(
    'https://control.example.test',
  );
  assert.equal(persisted.localEdges?.['home-1']?.token, localToken);
  if (process.platform !== 'win32') {
    assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);
  }

  const homeAssistantToken = 'private-home-assistant-access-token';
  assert.deepEqual(
    await client.configureHomeAssistant(
      {
        baseUrl: 'http://homeassistant.local:8123',
        accessToken: homeAssistantToken,
      },
      'home-1',
    ),
    {
      configured: true,
      connected: true,
      state: 'online',
      reconnectAttempt: 0,
    },
  );
  const homeAssistantRequest = requests.find((request) =>
    request.url.endsWith('/home-assistant'),
  );
  assert.equal(homeAssistantRequest?.method, 'PUT');
  assert.equal(
    homeAssistantRequest?.headers.get('authorization'),
    `Bearer ${localToken}`,
  );
  assert.equal(
    typeof homeAssistantRequest?.headers.get('idempotency-key'),
    'string',
  );
  assert.deepEqual(JSON.parse(homeAssistantRequest?.body ?? ''), {
    base_url: 'http://homeassistant.local:8123',
    access_token: homeAssistantToken,
  });
  assert.equal(
    requests
      .filter((request) =>
        request.url.startsWith('https://control.example.test'),
      )
      .some((request) =>
        (request.body ?? '').includes(homeAssistantToken),
      ),
    false,
  );

  const discovery = await client.discoverCameras('home-1');
  assert.equal(discovery.source, 'local_edge');
  assert.equal(discovery.edgeEndpoint, 'https://edge.example.test:7341');
  assert.deepEqual(discovery.cameras, [
    {
      discoveryId: 'urn:uuid:camera-b',
      name: 'Back Patio',
      manufacturer: 'Unknown',
      model: 'Cam 2000',
      profiles: [],
      hostHint: '192.0.2.20',
    },
  ]);
  assert.equal(
    requests.some((request) =>
      request.url.endsWith('/cameras/discover') &&
      request.url.startsWith('https://control.example.test'),
    ),
    false,
  );

  const source: CameraSourceInput = {
    sourceAddress: 'rtsp://operator:camera-secret@192.0.2.20/live',
    username: 'operator',
    password: 'camera-secret',
    profileToken: 'low',
  };
  const connected = await client.connectCamera(
    'camera-authored-1',
    source,
    'home-1',
  );
  assert.equal(connected.camera.id, 'camera-authored-1');
  assert.equal(connected.edgeState, 'offline');
  assert.equal(JSON.stringify(connected).includes('camera-secret'), false);
  const physicalRequest = requests.find((request) =>
    request.url.endsWith('/cameras/connect'),
  );
  assert.ok(physicalRequest);
  assert.equal(
    physicalRequest.url,
    'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect',
  );
  assert.equal(
    physicalRequest.headers.get('authorization'),
    `Bearer ${localToken}`,
  );
  assert.equal(physicalRequest.headers.get('if-config-revision'), '9');
  assert.equal(typeof physicalRequest.headers.get('idempotency-key'), 'string');
  assert.deepEqual(JSON.parse(physicalRequest.body ?? ''), {
    camera_id: 'camera-authored-1',
    name: 'Backyard',
    source_kind: 'rtsp',
    source_address: source.sourceAddress,
    username: 'operator',
    password: 'camera-secret',
    profile_token: 'low',
    cloud_fallback_allowed: true,
  });
  const cloudRequests = requests.filter((request) =>
    request.url.startsWith('https://control.example.test'),
  );
  assert.equal(
    cloudRequests.some((request) =>
      (request.body ?? '').includes('camera-secret'),
    ),
    false,
  );

  const candidates = await client.lightCandidates('home-1');
  assert.deepEqual(candidates, {
    lights: [
      {
        entityId: 'light.a_first',
        name: 'A First',
        reportedState: 'off',
        connected: true,
        observedAt: 1_753_000_000_000,
        selectionAttestation: {
          payload: 'signed-a-payload',
          signature: 'signed-a-signature',
        },
      },
      {
        entityId: 'light.z_last',
        name: 'Z Last',
        reportedState: 'on',
        connected: true,
        observedAt: 1_753_000_000_001,
        selectionAttestation: {
          payload: 'signed-z-payload',
          signature: 'signed-z-signature',
        },
      },
    ],
    source: 'local_edge',
    edgeEndpoint: 'https://edge.example.test:7341',
  });

  const selectedLight = await client.addLight(
    {entityId: 'light.a_first', displayName: ''},
    'home-1',
  );
  assert.equal(selectedLight.entityId, 'light.a_first');
  const selectionRequest = requests.find(
    (request) =>
      request.url.endsWith('/homes/home-1/lights') &&
      request.method === 'POST',
  );
  assert.deepEqual(JSON.parse(selectionRequest?.body ?? ''), {
    entity_id: 'light.a_first',
    display_name: 'A First',
    candidate_attestation: {
      payload: 'signed-a-payload',
      signature: 'signed-a-signature',
    },
    expected_config_revision: 9,
  });

  const pairing = await client.createMobilePairing('home-1');
  assert.deepEqual(pairing, {
    homeId: 'home-1',
    endpoint: 'https://edge.example.test:7341',
    pairingId: 'pairing-1',
    pairingCode: 'ABCD-EFGH',
    expiresAt: '2026-07-20T01:05:00.000Z',
    edgeFingerprint: 'f'.repeat(64),
  });
  const pairingRequest = requests.find((request) =>
    request.url.endsWith('/mobile-pairings'),
  );
  assert.deepEqual(JSON.parse(pairingRequest?.body ?? ''), {
    advertised_endpoint: 'https://edge.example.test:7341',
  });
  for (const request of requests.filter((candidate) =>
    candidate.url.startsWith('https://edge.example.test'),
  )) {
    assert.equal(request.headers.get('authorization'), `Bearer ${localToken}`);
  }

  await assert.rejects(client.releaseEdge('home-1', 8), /Configuration changed/);
  assert.ok(!requests.some(request => request.url.endsWith('/lease/release')));
  const releasedHome = await client.releaseEdge('home-1', 9);
  assert.equal(releasedHome.configRevision, 10);
  const releaseRequest = requests.find((request) =>
    request.url.endsWith('/homes/home-1/edge/release'),
  );
  assert.deepEqual(JSON.parse(releaseRequest?.body ?? ''), {
    release_attestation: {
      payload: 'edge-release-payload',
      signature: 'edge-release-signature',
    },
    expected_config_revision: 9,
  });
  assert.equal(
    (await sessions.load('https://control.example.test')).localEdges?.[
      'home-1'
    ],
    undefined,
  );
});

async function cameraRegistration(localRevisions: number[], existing = false) {
  const root = await mkdtemp(join(tmpdir(), 'lumen-camera-authoring-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
    localEdges: {
      'home-1': {
        endpoint: 'https://edge.example.test:7341',
        token: 'local-edge-secret',
      },
    },
  });
  const requests: Array<{
    url: string;
    method: string;
    body?: string;
    revision: string | null;
  }> = [];
  const camera = {
    id: 'camera.world-entry',
    home_id: 'home-1',
    name: 'Entry camera',
    state: 'connecting',
    source_kind: 'rtsp',
    profile: 'manual',
    calibrated: false,
    reprojection_error: null,
    cloud_inference_enabled: false,
    inference_fps: 5,
    last_frame_at: null,
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    const request = {
      url,
      method: init.method ?? 'GET',
      revision: new Headers(init.headers).get('If-Config-Revision'),
      ...(typeof init.body === 'string' ? {body: init.body} : {}),
    };
    requests.push(request);
    if (url.endsWith('/api/v2/homes/home-1')) {
      return jsonResponse({
        id: 'home-1',
        household_id: 'household-1',
        name: 'Home',
        role: 'manager',
        lifecycle: 'draft',
        world_revision: 1,
        config_revision: 5,
        event_sequence: 2,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    if (url.endsWith('/api/v2/homes/home-1/cameras')) {
      if (request.method === 'POST') return jsonResponse(camera, 201);
      return jsonResponse({cameras: existing ? [camera] : []});
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes') {
      return jsonResponse({
        homes: [{
          id: 'home-1',
          name: 'Home',
          lifecycle: 'draft',
          world_revision: 1,
          config_revision: localRevisions.shift() ?? 5,
          event_sequence: 2,
        }],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect'
    ) {
      if (request.revision !== (existing ? '5' : '6')) {
        return jsonResponse({error: {code: 'revision_conflict'}}, 409);
      }
      return jsonResponse({id: camera.id, state: 'offline'}, 201);
    }
    return jsonResponse({error: {code: 'not_found'}}, 404);
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  const connect = (reviewedRevision?: number) => client.connectCamera(
    'camera.world-entry',
    {
      sourceAddress: 'rtsps://operator:private@camera.lan/low',
      username: 'operator',
      password: 'private',
      displayName: 'Entry camera',
      profile: 'manual',
    },
    'home-1',
    reviewedRevision,
  );
  return {requests, connect};
}

for (const existing of [true, false]) {
  test('camera bind refuses a stale review before contacting the edge or registering a source, existing=' + existing, async () => {
    const {requests, connect} = await cameraRegistration(existing ? [5] : [5, 6], existing);
    await assert.rejects(connect(4), {statusCode: 409, code: 'revision_conflict'});
    assert.deepEqual(requests.map(r => [r.method, r.url]), [
      ['GET', 'https://control.example.test/api/v2/homes/home-1'],
    ]);
    assert.equal((await connect(5)).camera.id, 'camera.world-entry');
    assert.equal(requests.filter(r => r.url.endsWith('/cameras/connect')).length, 1);
  });
}

test('camera connect registers a missing authored ID without sending its secret to cloud', async () => {
  const {requests, connect} = await cameraRegistration([5, 5, 6]);
  const connected = await connect();
  assert.equal(connected.camera.id, 'camera.world-entry');
  assert.equal(requests.filter(request => request.url.endsWith('/cameras/connect')).length, 1);
  const cloudAuthor = requests.find(
    (request) =>
      request.url ===
        'https://control.example.test/api/v2/homes/home-1/cameras' &&
      request.method === 'POST',
  );
  assert.deepEqual(JSON.parse(cloudAuthor?.body ?? ''), {
    camera_id: 'camera.world-entry',
    name: 'Entry camera',
    source_kind: 'rtsp',
    profile: 'manual',
    expected_config_revision: 5,
  });
  assert.doesNotMatch(cloudAuthor?.body ?? '', /camera\.lan|private|operator/u);
  const localBind = requests.find((request) =>
    request.url.endsWith('/cameras/connect'),
  );
  assert.match(localBind?.body ?? '', /camera\.lan/u);
  assert.match(localBind?.body ?? '', /private/u);
  assert.equal(localBind?.revision, '6');
});

test('camera connect resumes an existing catalog entry only after the controller catches up', async () => {
  const {requests, connect} = await cameraRegistration([4, 5], true);
  await connect();
  const posts = requests.filter(request => request.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.revision, '5');
  assert.ok(posts[0]?.url.endsWith('/cameras/connect'));
});

for (const [reason, revisions] of [
  ['a concurrent change', [5, 7]],
  ['a controller that never applies the catalog', [5, 5]],
] as const) {
  test('camera connect keeps credentials on this device after ' + reason, async () => {
    const {requests, connect} = await cameraRegistration([...revisions]);
    await assert.rejects(connect, {statusCode: 409, code: 'revision_conflict'});
    assert.equal(requests.filter(request => request.method === 'POST').length, 1);
    assert.equal(requests.some(request => request.url.endsWith('/cameras/connect')), false);
    assert.ok(requests.every(request => !request.body?.includes('private')));
  });
}

test('local edge binding rejects non-HTTPS origins, wrong homes, and Viewer access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-local-edge-denials-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
  });
  let role: 'owner' | 'manager' | 'viewer' = 'owner';
  const fakeFetch = (async (
    input: string | URL | Request,
  ): Promise<Response> => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.toString()
          : input;
    if (url.startsWith('https://control.example.test')) {
      return jsonResponse({
        id: 'home-1',
        role,
        name: 'Home',
        household_id: 'household-1',
        lifecycle: 'shadow',
        world_revision: 0,
        config_revision: 1,
        event_sequence: 0,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    return jsonResponse({
      homes: [
        {
          id: 'another-home',
          config_revision: 1,
        },
      ],
    });
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  await assert.rejects(
    client.connectLocalEdge(
      'home-1',
      'http://edge.example.test:7341',
      'valid-local-edge-token',
    ),
    /must use https/u,
  );
  await assert.rejects(
    client.connectLocalEdge(
      'home-1',
      'https://edge.example.test:7341',
      'valid-local-edge-token',
    ),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'local_edge_home_mismatch',
  );
  role = 'manager';
  await assert.rejects(
    client.createMobilePairing('home-1'),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'forbidden',
  );
  role = 'viewer';
  await assert.rejects(
    client.connectLocalEdge(
      'home-1',
      'https://edge.example.test:7341',
      'valid-local-edge-token',
    ),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'forbidden',
  );
});

test('Owner lifecycle and camera consent mutations carry optimistic revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-owner-actions-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
  });
  const mutations: Array<{
    url: string;
    body: Record<string, unknown>;
    idempotencyKey: string | null;
  }> = [];
  const home = {
    id: 'home-1',
    household_id: 'household-1',
    name: 'Home',
    role: 'owner',
    lifecycle: 'shadow',
    world_revision: 3,
    config_revision: 7,
    event_sequence: 9,
    created_at: '2026-07-20T00:00:00.000Z',
    updated_at: '2026-07-20T00:00:00.000Z',
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    if ((init.method ?? 'GET') === 'GET') return jsonResponse(home);
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    mutations.push({
      url,
      body,
      idempotencyKey: headers.get('idempotency-key'),
    });
    if (url.endsWith('/lifecycle')) {
      return jsonResponse({...home, lifecycle: body.lifecycle});
    }
    return jsonResponse({
      id: 'camera-1',
      home_id: 'home-1',
      name: 'Backyard',
      state: 'online',
      source_kind: 'onvif',
      profile: 'T',
      calibrated: true,
      reprojection_error: 0.3,
      cloud_inference_enabled: body.enabled,
      inference_fps: 5,
      last_frame_at: null,
    });
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });

  assert.equal((await client.setHomeLifecycle('active')).lifecycle, 'active');
  assert.equal(
    (await client.setCameraCloudInference('camera-1', true))
      .cloudInferenceEnabled,
    true,
  );
  assert.deepEqual(
    mutations.map((mutation) => mutation.body),
    [
      {lifecycle: 'active', expected_config_revision: 7},
      {enabled: true, expected_config_revision: 7},
    ],
  );
  assert.ok(
    mutations.every(
      (mutation) =>
        typeof mutation.idempotencyKey === 'string' &&
        mutation.idempotencyKey.length > 0,
    ),
  );
});

for (const metadata of ['{broken', '{"version":2}', 'null']) {
  test(`explicit logout recovers corrupt session metadata: ${metadata}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumen-corrupt-logout-'));
    roots.push(root);
    const path = join(root, 'session.json');
    await writeFile(path, metadata);
    const sessions = new SessionStore(path, new TestSessionProtector());
    let requests = 0;
    const client = new HttpControlPlaneClient({endpoint: 'https://control.test', sessionStore: sessions,
      fetchImplementation: async () => { requests += 1; throw new Error('Unexpected request'); }});
    await assert.rejects(client.authenticated(), /corrupt|invalid/);
    assert.equal(await readFile(path, 'utf8'), metadata, 'ordinary reads cannot reset corrupt state');
    await client.logout();
    const session = await sessions.load(client.endpoint);
    assert.equal(session.endpoint, client.endpoint);
    assert.equal(session.tokens, undefined);
    assert.equal(session.localEdges, undefined);
    assert.equal(typeof session.authGeneration, 'string');
    assert.equal(requests, 0);
    assert.equal(await client.authenticated(), false);
  });
}

test('logout preserves metadata when the credential provider fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-logout-provider-'));
  roots.push(root);
  const path = join(root, 'session.json');
  await new SessionStore(path, new TestSessionProtector()).save({endpoint: 'https://control.test'});
  const original = await readFile(path, 'utf8');
  const provider: SessionProtector = {protection: 'windows-dpapi-current-user',
    protect: async () => { throw new Error('Provider must not be called for replacement'); },
    unprotect: async () => { throw new Error('Provider unavailable'); }};
  const client = new HttpControlPlaneClient({endpoint: 'https://control.test', sessionStore: new SessionStore(path, provider)});
  await assert.rejects(client.logout(), (error: unknown) => {
    assert.ok(error instanceof UnreadableSessionError && error.cause instanceof Error);
    assert.equal(error.cause.message, 'Provider unavailable');
    assert.match(error.message, /DPAPI CurrentUser is unavailable/);
    assert.doesNotMatch(error.message, /Provider unavailable/);
    return true;
  });
  assert.equal(await readFile(path, 'utf8'), original);
});

test('logout preserves unreadable filesystem state and failed replacement metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-logout-failure-'));
  roots.push(root);
  const directory = join(root, 'session-directory');
  await mkdir(directory);
  const unreadable = new HttpControlPlaneClient({endpoint: 'https://control.test',
    sessionStore: new SessionStore(directory, new TestSessionProtector())});
  await assert.rejects(unreadable.logout(), /could not be read/);
  assert.equal((await stat(directory)).isDirectory(), true);
  const path = join(root, 'session.json');
  await writeFile(path, '{broken');
  const provider: SessionProtector = {protection: 'windows-dpapi-current-user',
    protect: async () => { throw new Error('Provider unavailable'); },
    unprotect: async () => { throw new Error('Unexpected read'); }};
  const replacement = new HttpControlPlaneClient({endpoint: 'https://control.test', sessionStore: new SessionStore(path, provider)});
  await assert.rejects(replacement.logout(), /Provider unavailable/);
  assert.equal(await readFile(path, 'utf8'), '{broken');
});

test('lost create response survives a process restart and a later deliberate create gets its own identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-restart-create-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const path = join(root, 'session.json');
  const sessions = () => new SessionStore(path, new TestSessionProtector());
  await sessions().save({endpoint, authGeneration: 'first', tokens: {
    accessToken: 'demo-access', refreshToken: 'demo-refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const keys: string[] = [];
  const create = () => new HttpControlPlaneClient({endpoint, sessionStore: sessions(),
    fetchImplementation: async (_url, init) => {
      const key = new Headers(init?.headers).get('idempotency-key');
      assert.ok(key);
      keys.push(key);
      if (keys.length === 1) throw new Error('Lost after commit');
      return jsonResponse({home_id: 'home-' + new Set(keys).size});
    },
  }).createHome({name: 'The observatory', householdId: 'family'});
  await assert.rejects(create(), /Lost after commit/);
  assert.equal(Object.keys((await sessions().load(endpoint)).pendingHomeCreations ?? {}).length, 1);
  assert.equal((await create()).homeId, 'home-1');
  assert.equal((await create()).homeId, 'home-2');
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.deepEqual((await sessions().load(endpoint)).pendingHomeCreations, {});
});

test('a queued correction survives a failed retry-key write and recovers with the same key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-count-cleanup-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const protector = new TestSessionProtector();
  const sessions = new SessionStore(join(root, 'session.json'), protector);
  await sessions.save({endpoint, authGeneration: 'owner', tokens: {
    accessToken: 'test', refreshToken: 'refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const protect = protector.protect;
  const keys: string[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (_url, init) => {
    const key = new Headers(init?.headers).get('idempotency-key');
    assert.ok(key);
    keys.push(key);
    if (keys.length === 1) protector.protect = async () => { throw new Error('private provider diagnostic'); };
    return jsonResponse({home_id: 'home', section_id: 'study', request_id: key, requested_count: 0, status: 'queued'});
  }});
  const clear = () => client.clearOccupancy('study', 'home', {count: 2, worldRevision: 8});
  const {cleanupWarning, ...receipt} = await clear();
  assert.deepEqual(receipt, {homeId: 'home', sectionId: 'study', requestId: keys[0], requestedCount: 0, status: 'queued'});
  assert.match(cleanupWarning ?? '', /retry key/i);
  assert.doesNotMatch(cleanupWarning ?? '', /private provider/);
  assert.deepEqual(Object.values((await sessions.load(endpoint)).pendingCountReviews ?? {}), keys);
  await assert.rejects(clear());
  assert.equal(keys.length, 1, 'reservation failure must stop the next request before dispatch');
  protector.protect = protect;
  assert.deepEqual(await clear(), receipt);
  assert.deepEqual((await sessions.load(endpoint)).pendingCountReviews, {});
  assert.notEqual((await clear()).requestId, receipt.requestId);
});

test('an unreadable session after acceptance withholds the scoped correction receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-count-unreadable-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const protector = new TestSessionProtector();
  const sessionStore = new SessionStore(join(root, 'session.json'), protector);
  await sessionStore.save({endpoint, authGeneration: 'owner', tokens: {
    accessToken: 'test', refreshToken: 'refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const client = new HttpControlPlaneClient({endpoint, sessionStore, fetchImplementation: async (_url, init) => {
    const key = new Headers(init?.headers).get('idempotency-key');
    protector.unprotect = async () => { throw new Error('private provider diagnostic'); };
    return jsonResponse({home_id: 'north', section_id: 'study', request_id: key, requested_count: 0, status: 'queued'});
  }});
  await assert.rejects(client.clearOccupancy('study', 'north'), (error: unknown) => {
    assert.ok(error instanceof UnreadableSessionError);
    assert.match(error.message, /Request accepted.*retry key/);
    assert.doesNotMatch(error.message, /north|study|private provider|[a-f0-9-]{36}/i);
    return true;
  });
});

test('a confirmed correction retires older reviews of that section without losing other retry keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-count-reviews-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const sessions = () => new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions().save({endpoint, authGeneration: 'owner', tokens: {
    accessToken: 'test', refreshToken: 'refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const keys: string[] = [];
  const clear = (section: string, count: number, outcome: 'lost' | 'stale' | 'accepted') =>
    new HttpControlPlaneClient({endpoint, sessionStore: sessions(), fetchImplementation: async (_url, init) => {
      const key = new Headers(init?.headers).get('idempotency-key');
      assert.ok(key);
      keys.push(key);
      if (outcome === 'lost') throw new TypeError('fetch failed');
      if (outcome === 'stale') return jsonResponse({error: {code: 'revision_conflict'}}, 409);
      return jsonResponse({home_id: 'home', section_id: section, request_id: key, requested_count: 0, status: 'queued'});
    }}).clearOccupancy(section, 'home', {count, worldRevision: 8});

  await assert.rejects(clear('study', 2, 'lost'));
  await assert.rejects(clear('lobby', 1, 'lost'));
  await assert.rejects(clear('study', 3, 'stale'), {code: 'revision_conflict'});
  await clear('study', 3, 'accepted');
  assert.notEqual(keys[2], keys[3], 'a known rejection needs no retry');
  assert.equal((await clear('lobby', 1, 'accepted')).requestId, keys[1]);
  assert.notEqual((await clear('study', 2, 'accepted')).requestId, keys[0],
    'the same headcount after a confirmed correction represents a new decision');
  assert.deepEqual((await sessions().load(endpoint)).pendingCountReviews, {});
});

test('local pause is bound, retryable without a coordinator and requires the exact Shadow receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-local-pause-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({endpoint, localEdges: {'home-1': {endpoint: 'https://edge.test', token: 'local-only'}}});
  const receipt = {id: 'home-1', edge_id: 'writer', active_lease: true, lifecycle: 'shadow', config_revision: 8};
  const attempts: string[] = [];
  let reply: unknown = receipt;
  let status = 200;
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async (url, init) => {
      const headers = new Headers(init?.headers);
      attempts.push(headers.get('idempotency-key') ?? '');
      assert.equal(String(url), 'https://edge.test/api/v2/homes/home-1/lifecycle');
      assert.equal(init?.method, 'PUT');
      assert.equal(headers.get('authorization'), 'Bearer local-only');
      assert.equal(headers.get('if-config-revision'), '7');
      assert.deepEqual(JSON.parse(String(init?.body)), {lifecycle: 'shadow', edge_id: 'writer'});
      if (attempts.length === 1) throw new Error('Reply lost after commit');
      return jsonResponse(reply, status);
    },
  });
  await assert.rejects(client.localPause('another-home', 7, 'writer'), /bind this property/);
  assert.equal(attempts.length, 0);
  await assert.rejects(client.localPause('home-1', 7, 'writer'), /could not be reached/);
  assert.equal(await client.localPause('home-1', 7, 'writer'), 8);
  assert.deepEqual(attempts, ['pause-home-1-7', 'pause-home-1-7']);
  for (reply of [null, {}, {...receipt, id: 'other'}, {...receipt, lifecycle: 'active'},
    {...receipt, edge_id: 'old-writer'}, {...receipt, active_lease: false},
    ...[undefined, '8', 7, 8.5, 9].map(config_revision => ({...receipt, config_revision}))]) {
    await assert.rejects(client.localPause('home-1', 7, 'writer'), /not confirmed/);
  }
  status = 409;
  reply = receipt;
  await assert.rejects(client.localPause('home-1', 7, 'writer'), /rejected the request/);
  const current = {id: 'home-1', edge_id: 'writer', active_lease: true, config_revision: 10};
  for (const invalid of [{...current, id: 'other'}, {...current, edge_id: 'other'}, {...current, active_lease: false},
    ...[7, -1, 7.5, Number.MAX_SAFE_INTEGER, '9'].map(config_revision => ({...current, config_revision}))]) {
    reply = {error: {code: 'revision_conflict', current: invalid}};
    await assert.rejects(client.localPause('home-1', 7, 'writer'), /not confirmed/);
  }
  reply = {error: {code: 'revision_conflict', current}};
  const beforeConflict = attempts.length;
  assert.deepEqual(await client.localPause('home-1', 7, 'writer'), {retryRevision: 10});
  assert.equal(attempts.length, beforeConflict + 1, 'an explicit confirmation must precede retry');
  reply = {error: {code: 'inactive_edge_lease'}};
  await assert.rejects(client.localPause('home-1', 7, 'writer'), /current controller/);
  const requests = attempts.length;
  for (const invalid of [-1, 7.1, NaN, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(client.localPause('home-1', invalid, 'writer'), /revision/);
  }
  assert.equal(attempts.length, requests);
});

test('a stale pause receipt cannot follow a local binding replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-local-pause-'));
  roots.push(root);
  const endpoint = 'https://control.example.test';
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  const bind = (token: string) => sessions.save({endpoint,
    localEdges: {'home-1': {endpoint: 'https://edge.test', token}}});
  await bind('previous-binding');
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async () => {
      await bind('replacement-binding');
      return jsonResponse({id: 'home-1', edge_id: 'writer', active_lease: true,
        lifecycle: 'shadow', config_revision: 8});
    },
  });
  await assert.rejects(client.localPause('home-1', 7, 'writer'), /controller changed/);
});

test('a calibration frame uses only the selected local binding and the reviewed revision cannot drift', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-frame-client-'));
  roots.push(root);
  const endpoint = 'https://control.example.test/prefix';
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  await sessions.save({endpoint, localEdges: {'home-1': {endpoint: 'https://edge.test', token: 'local-only'}},
    tokens: {accessToken: 'remote-only', refreshToken: 'refresh',
      accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z'}});
  let role = 'owner';
  let frameCalls = 0;
  let frameBytes = 640 * 640 * 3;
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions,
    fetchImplementation: async (url, init) => {
      const headers = new Headers(init?.headers);
      if (String(url).startsWith('https://edge.test')) {
        assert.equal(headers.get('authorization'), 'Bearer local-only');
        assert.equal(init?.redirect, 'error');
        assert.equal(init?.cache, 'no-store');
        assert.match(String(url), /home-1\/cameras\/entry\/calibration-frame$/u);
        frameCalls++;
        return new Response(new Uint8Array(frameBytes), {headers: {
          'content-type': 'application/octet-stream', 'x-lumen-image-space': 'rtmo_640'}});
      }
      assert.equal(headers.get('authorization'), 'Bearer remote-only');
      if (String(url).endsWith('/lifecycle')) {
        assert.equal(JSON.parse(String(init?.body)).expected_config_revision, 3);
        return jsonResponse({error: {code: 'activation_not_ready', message: 'Review the room.',
          details: {blockers: ['eye_calibration_required']}}}, 409);
      }
      return jsonResponse({id: 'home-1', role, config_revision: 9});
    },
  });
  assert.equal((await client.calibrationFrame('home-1', 'entry')).byteLength, frameBytes);
  frameBytes++;
  await assert.rejects(client.calibrationFrame('home-1', 'entry'), /too large/);
  await assert.rejects(client.setHomeLifecycle('active', 'home-1', 3), /eye calibration required/);
  role = 'manager';
  await assert.rejects(client.calibrationFrame('home-1', 'entry'), /Owner/);
  assert.equal(frameCalls, 2);
});

test('camera connect waits for the edge catalog before sending its secret only locally', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-camera-authoring-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
    localEdges: {
      'home-1': {
        endpoint: 'https://edge.example.test:7341',
        token: 'local-edge-secret',
      },
    },
  });
  const requests: Array<{
    url: string;
    method: string;
    body?: string;
  }> = [];
  const camera = {
    id: 'camera.world-entry',
    home_id: 'home-1',
    name: 'Entry camera',
    state: 'connecting',
    source_kind: 'rtsp',
    profile: 'manual',
    calibrated: false,
    reprojection_error: null,
    cloud_inference_enabled: false,
    inference_fps: 5,
    last_frame_at: null,
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    const request = {
      url,
      method: init.method ?? 'GET',
      ...(typeof init.body === 'string' ? {body: init.body} : {}),
    };
    requests.push(request);
    if (url.endsWith('/api/v2/homes/home-1')) {
      return jsonResponse({
        id: 'home-1',
        household_id: 'household-1',
        name: 'Home',
        role: 'manager',
        lifecycle: 'draft',
        world_revision: 1,
        config_revision: 5,
        event_sequence: 2,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    if (url.endsWith('/api/v2/homes/home-1/cameras')) {
      if (request.method === 'POST') return jsonResponse(camera, 201);
      return jsonResponse({cameras: []});
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes') {
      return jsonResponse({
        homes: [{
          id: 'home-1',
          name: 'Home',
          lifecycle: 'draft',
          world_revision: 1,
          config_revision: requests.some(r => r.method === 'POST' && r.url.endsWith('/cameras')) ? 6 : 5,
          event_sequence: 2,
        }],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect'
    ) {
      return jsonResponse({id: camera.id, state: 'offline'}, 201);
    }
    return jsonResponse({error: {code: 'not_found'}}, 404);
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  const connected = await client.connectCamera(
    'camera.world-entry',
    {
      sourceAddress: 'rtsps://operator:private@camera.lan/low',
      username: 'operator',
      password: 'private',
      displayName: 'Entry camera',
      profile: 'manual',
    },
    'home-1',
  );
  assert.equal(connected.camera.id, 'camera.world-entry');
  const cloudAuthor = requests.find(
    (request) =>
      request.url ===
        'https://control.example.test/api/v2/homes/home-1/cameras' &&
      request.method === 'POST',
  );
  assert.deepEqual(JSON.parse(cloudAuthor?.body ?? ''), {
    camera_id: 'camera.world-entry',
    name: 'Entry camera',
    source_kind: 'rtsp',
    profile: 'manual',
    expected_config_revision: 5,
  });
  assert.doesNotMatch(cloudAuthor?.body ?? '', /camera\.lan|private|operator/u);
  const localBind = requests.find((request) =>
    request.url.endsWith('/cameras/connect'),
  );
  assert.match(localBind?.body ?? '', /camera\.lan/u);
  assert.match(localBind?.body ?? '', /private/u);
  // An intervening edit is not approval to bind a different catalog.
  const changed = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: async (url, init) => {
      if (String(url) === 'https://edge.example.test:7341/api/v2/homes') {
        return jsonResponse({homes: [{id: 'home-1', config_revision: 7}]});
      }
      return fakeFetch(url, init);
    },
  });
  await assert.rejects(changed.connectCamera('camera.world-entry',
    {sourceAddress: 'rtsp://camera.lan', username: 'operator', password: 'private'}, 'home-1'),
    /Refresh the property/);
  assert.equal(requests.filter(r => r.url.endsWith('/cameras/connect')).length, 1);
});
