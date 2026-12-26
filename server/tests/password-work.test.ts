import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createControlPlane} from '../app.js';
import {ControlRepository, MemoryStatePersistence, type ControlState, type StatePersistence, type UserRecord} from '../store.js';
import {PasswordWork, generateTotp, issueTokens, sealSecret, sha256, type PasswordHash} from '../security.js';

const secret = 'test-signing-secret-with-at-least-32-bytes';
const totp = 'JBSWY3DPEHPK3PXP';
const passwordHash: PasswordHash = {algorithm: 'argon2id', salt: 'fixture', digest: 'fixture', memory: 19456, passes: 3, parallelism: 2};

async function fixture(persistence?: StatePersistence) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let jobs = 0;
  const passwords = new PasswordWork({
    hash: async () => {jobs++; entered.resolve(); await release.promise; return {...passwordHash};},
    verify: async () => {jobs++; entered.resolve(); await release.promise; return true;},
  });
  const repository = new ControlRepository(persistence);
  const app = await createControlPlane({repository, passwords, config: {
    host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1:8787', signingSecret: secret,
    environment: 'test', allowInMemoryDependencies: true,
  }});
  const issued = issueTokens('user', 'session', secret);
  await repository.mutate(state => {
    state.users.push({id: 'user', email: 'owner@example.test', password: {...passwordHash},
      totpSecretCiphertext: sealSecret(totp, secret), totpVerified: true, disabled: false,
      recoveryCodeHashes: [sha256('recovery-fixture')], createdAt: ''});
    state.refreshSessions.push({id: 'session', userId: 'user', refreshHash: issued.refreshHash,
      expiresAt: issued.tokens.refreshTokenExpiresAt, revokedAt: null, createdAt: ''});
  });
  return {app, repository, entered, release, jobs: () => jobs,
    headers: {authorization: `Bearer ${issued.tokens.accessToken}`}};
}

async function within<T>(work: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Unrelated control operation waited for password work')), 1_000);
    })]);
  } finally {clearTimeout(timer);}
}

test('queued password derivation leaves unrelated reads and durable writes available', async () => {
  const f = await fixture();
  const registrations = ['first', 'second'].map(name => f.app.inject({method: 'POST', url: '/api/v2/auth/register',
    payload: {email: `${name}@example.test`, password: 'nonsecret fixture password', household_name: name}}));
  const pending = registrations.map(request => request.then(response => response));
  try {
    await f.entered.promise;
    const who = await within(f.app.inject({url: '/api/v2/auth/whoami', headers: f.headers}));
    assert.equal(who.statusCode, 200);
    const written = await within(f.app.inject({method: 'POST', url: '/api/v2/auth/device/start'}));
    assert.equal(written.statusCode, 201);
    assert.equal(f.jobs(), 1, 'Queued authentication must not increase Argon2 concurrency');
    f.release.resolve();
    for (const response of await Promise.all(pending)) assert.equal(response.statusCode, 201, response.body);
    assert.equal(f.jobs(), 2);
  } finally {f.release.resolve(); await Promise.all(pending); await f.app.close();}
});

const changes: Record<string, (user: UserRecord) => UserRecord | undefined> = {
  disabled: user => ({...user, disabled: true}),
  authenticator: user => ({...user, totpSecretCiphertext: sealSecret('KRUGS4ZANFZSAYJA', secret)}),
  deleted: () => undefined,
  replaced: user => ({...user, id: 'replacement'}),
  password: user => ({...user, password: {...user.password, digest: 'changed'}}),
  parameters: user => ({...user, password: {...user.password, passes: user.password.passes + 1}}),
};
for (const route of ['enrollment', 'challenge', 'recovery'] as const) {
  for (const [change, update] of Object.entries(changes)) {
    test(`${route} rejects ${change} account state while password verification is pending`, async () => {
      const f = await fixture();
      const request = f.app.inject({method: 'POST',
        url: route === 'enrollment' ? '/api/v2/auth/totp/verify' : '/api/v2/auth/login',
        payload: {email: 'owner@example.test', password: 'nonsecret fixture password',
          ...(route === 'enrollment' ? {code: generateTotp(totp)} :
            route === 'recovery' ? {recovery_code: 'recovery-fixture'} : {})}}).then(response => response);
      try {
        await f.entered.promise;
        await within(f.repository.mutate(state => {
          const user = state.users[0]; assert.ok(user);
          const changed = update(user); state.users = changed ? [changed] : [];
        }));
        const before = f.repository.read(state => state);
        f.release.resolve();
        const response = await request;
        assert.equal(response.statusCode, 401, response.body);
        assert.deepEqual(f.repository.read(state => state), before, 'Rejected proof must not consume factors or issue sessions');
      } finally {f.release.resolve(); await request; await f.app.close();}
    });
  }
}

for (const change of ['password', 'authenticator', 'used recovery code', 'revoked session', 'cancelled', 'expired']) {
  test(`authenticator replacement rechecks ${change} after password verification`, async () => {
    const f = await fixture();
    const prepare = await f.app.inject({method: 'POST', headers: f.headers,
      url: '/api/v2/auth/totp/replacement', payload: {}});
    assert.equal(prepare.statusCode, 200);
    const setup = prepare.json<{replacement_id: string; totp_secret: string}>();
    const pending = f.app.inject({method: 'POST', headers: f.headers, url: '/api/v2/auth/totp/replace',
      payload: {replacement_id: setup.replacement_id, password: 'nonsecret fixture password',
        code: 'recovery-fixture', new_code: generateTotp(setup.totp_secret)}}).then(response => response);
    try {
      await f.entered.promise;
      const status = await within(f.app.inject({method: 'POST', headers: f.headers,
        url: '/api/v2/auth/totp/replacement/status', payload: {replacement_id: setup.replacement_id}}));
      assert.deepEqual(status.json<unknown>(), {status: 'pending'});
      if (change === 'cancelled') {
        const cancelled = await within(f.app.inject({method: 'DELETE', headers: f.headers,
          url: '/api/v2/auth/totp/replacement', payload: {replacement_id: setup.replacement_id}}));
        assert.equal(cancelled.statusCode, 200);
      } else {
        await within(f.repository.mutate(state => {
          const user = state.users[0];
          const session = state.refreshSessions[0];
          assert.ok(user && session?.authenticatorReplacement);
          if (change === 'password') state.users[0] = {...user, password: {...user.password, digest: 'changed'}};
          if (change === 'authenticator') state.users[0] = {...user, totpSecretCiphertext: sealSecret(totp, secret)};
          if (change === 'used recovery code') state.users[0] = {...user, recoveryCodeHashes: []};
          if (change === 'revoked session') state.refreshSessions[0] = {...session, revokedAt: new Date().toISOString()};
          if (change === 'expired') state.refreshSessions[0] = {...session, authenticatorReplacement: {
            ...session.authenticatorReplacement, expiresAt: new Date(0).toISOString()}};
        }));
      }
      const before = f.repository.read(state => JSON.stringify(state));
      f.release.resolve();
      const reply = await pending;
      assert.equal(reply.statusCode, change === 'revoked session' ? 401 :
        change === 'password' || change === 'used recovery code' ? 403 : 409);
      assert.ok(f.repository.read(state => JSON.stringify(state)) === before);
      assert.equal(f.jobs(), 1);
    } finally {f.release.resolve(); await pending; await f.app.close();}
  });
}

test('registration still enforces unique email when another writer registers during hashing', async () => {
  const f = await fixture();
  const pending = f.app.inject({method: 'POST', url: '/api/v2/auth/register',
    payload: {email: 'new@example.test', password: 'nonsecret fixture password', household_name: 'new'}}).then(response => response);
  try {
    await f.entered.promise;
    await within(f.repository.mutate(state => {
      const user = state.users[0]; assert.ok(user);
      state.users.push({...user, id: 'other-writer', email: 'new@example.test'});
    }));
    const before = f.repository.read(state => state);
    f.release.resolve();
    assert.equal((await pending).statusCode, 409);
    assert.deepEqual(f.repository.read(state => state), before);
  } finally {f.release.resolve(); await pending; await f.app.close();}
});

for (const change of ['second-factor', 'enrollment'] as const) {
  test(`login uses the current ${change} state after password verification`, async () => {
    const f = await fixture();
    const pending = f.app.inject({method: 'POST', url: '/api/v2/auth/login',
      payload: {email: 'owner@example.test', password: 'nonsecret fixture password', totp_code: generateTotp(totp)}}).then(response => response);
    try {
      await f.entered.promise;
      await within(f.repository.mutate(state => {
        const user = state.users[0]; assert.ok(user);
        state.users[0] = change === 'enrollment' ? {...user, totpVerified: false}
          : {...user, totpSecretCiphertext: sealSecret('KRUGS4ZANFZSAYJA', secret)};
      }));
      const before = f.repository.read(state => state);
      f.release.resolve();
      assert.equal((await pending).statusCode, 401);
      assert.deepEqual(f.repository.read(state => state), before);
    } finally {f.release.resolve(); await pending; await f.app.close();}
  });
}

test('concurrent password proofs consume a recovery code only once', async () => {
  const f = await fixture();
  const pending = Array.from({length: 2}, () => f.app.inject({method: 'POST', url: '/api/v2/auth/login',
    payload: {email: 'owner@example.test', password: 'nonsecret fixture password', recovery_code: 'recovery-fixture'}}).then(response => response));
  try {
    await f.entered.promise; f.release.resolve();
    assert.deepEqual((await Promise.all(pending)).map(response => response.statusCode).sort(), [200, 401]);
    assert.equal(f.repository.read(state => state.refreshSessions.length), 2);
    assert.equal(f.repository.read(state => state.users[0]?.recoveryCodeHashes.length), 0);
  } finally {f.release.resolve(); await Promise.all(pending); await f.app.close();}
});

test('password queue advances after rejection without running overlapping jobs', async () => {
  let active = 0; let peak = 0; let jobs = 0;
  const work = new PasswordWork({hash: async () => {
    active++; peak = Math.max(peak, active); const job = ++jobs;
    try {await delay(1); if (job === 1) throw new Error('derivation failed'); return {...passwordHash};}
    finally {active--;}
  }, verify: async () => true});
  const results = await Promise.allSettled([work.hash('first'), work.hash('second'), work.hash('third')]);
  assert.deepEqual(results.map(result => result.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.equal(peak, 1); assert.equal(active, 0);
});

test('a persistence conflict rechecks remote account revocation without repeating password work', async () => {
  class ConcurrentPersistence extends MemoryStatePersistence {
    revokeBeforeSave = false;
    override async save(state: ControlState, version: number): Promise<number> {
      if (this.revokeBeforeSave) {
        this.revokeBeforeSave = false;
        const remote = await super.load(); assert.ok(remote);
        remote.state.users = remote.state.users.map(user => ({...user, disabled: true}));
        await super.save(remote.state, remote.version);
      }
      return super.save(state, version);
    }
  }
  const persistence = new ConcurrentPersistence();
  const f = await fixture(persistence);
  const pending = f.app.inject({method: 'POST', url: '/api/v2/auth/login',
    payload: {email: 'owner@example.test', password: 'nonsecret fixture password', recovery_code: 'recovery-fixture'}}).then(response => response);
  try {
    await f.entered.promise;
    persistence.revokeBeforeSave = true;
    f.release.resolve();
    assert.equal((await pending).statusCode, 401);
    const saved = await persistence.load(); assert.ok(saved);
    assert.equal(saved.state.users[0]?.disabled, true);
    assert.equal(saved.state.users[0]?.recoveryCodeHashes.length, 1);
    assert.equal(saved.state.refreshSessions.length, 1);
    assert.equal(f.jobs(), 1, 'A CAS retry must reuse only the immutable password proof');
  } finally {f.release.resolve(); await pending; await f.app.close();}
});

test('prepared account lookup never exposes repository-owned password or recovery data', async () => {
  const f = await fixture();
  try {
    const prepared = f.repository.userByEmail('owner@example.test'); assert.ok(prepared);
    Object.assign(prepared.password, {digest: 'changed'});
    Object.assign(prepared, {recoveryCodeHashes: [], disabled: true});
    assert.equal(f.repository.userByEmail('owner@example.test')?.password.digest, 'fixture');
    assert.equal(f.repository.userByEmail('owner@example.test')?.disabled, false);
    assert.equal(f.repository.userByEmail('missing'), undefined);
  } finally {await f.app.close();}
});

for (const change of ['verified', 'restarted', 'disabled', 'password'] as const) {
  test(`replacement setup rejects a concurrent change (${change}) after checking the password`, async () => {
    const f = await fixture();
    await f.repository.mutate(state => {
      state.users = state.users.map(user => ({...user, totpVerified: false}));
      state.refreshSessions = [];
    });
    const pending = f.app.inject({method: 'POST', url: '/api/v2/auth/totp/restart',
      payload: {email: 'owner@example.test', password: 'nonsecret fixture password'}}).then(response => response);
    try {
      await f.entered.promise;
      await within(f.repository.mutate(state => {
        const user = state.users[0];
        assert.ok(user);
        if (change === 'verified') state.users[0] = {...user, totpVerified: true};
        else if (change === 'restarted') state.users[0] = {...user, totpSecretCiphertext: sealSecret(totp, secret)};
        else if (change === 'disabled') state.users[0] = {...user, disabled: true};
        else state.users[0] = {...user, password: {...user.password, digest: 'new-password'}};
      }));
      const before = f.repository.read(state => state);
      f.release.resolve();
      assert.equal((await pending).statusCode, 401);
      assert.deepEqual(f.repository.read(state => state), before);
    } finally {f.release.resolve(); await pending; await f.app.close();}
  });
}
