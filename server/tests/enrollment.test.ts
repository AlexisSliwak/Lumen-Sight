import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import {Pool} from 'pg';
import {createControlPlane} from '../app.js';
import {generateTotp, sha256} from '../security.js';
import {ControlRepository, MemoryStatePersistence, PostgresStatePersistence, type StatePersistence} from '../store.js';
import {authenticated, registerOwner} from './control-fixtures.js';

const email = 'owner@example.test';
const password = 'correct horse battery staple';

async function fixture(t: TestContext, persistence: StatePersistence = new MemoryStatePersistence()) {
  const repository = new ControlRepository(persistence);
  const app = await createControlPlane({repository, config: {
    host: '127.0.0.1', port: 0, publicUrl: 'https://studio.test/prefix/', environment: 'test',
    signingSecret: 'only-for-isolated-enrollment-tests', allowInMemoryDependencies: true,
  }});
  t.after(() => app.close());
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({method: 'POST', url: '/api/v2/auth/' + path, payload});
  return {app, repository, post};
}

test('an interrupted Owner can replace only unfinished setup and confirm it without creating a session', async t => {
  const {post, repository} = await fixture(t);
  const registration = await post('register', {email, password, household_name: 'Library'});
  assert.equal(registration.statusCode, 201);
  const original = registration.json<{totp_secret: string; recovery_codes: string[]}>();
  const restart = (proof = password) => post('totp/restart', {email, password: proof});
  const before = repository.read(state => state);
  assert.equal((await restart('wrong')).statusCode, 401);
  assert.equal((await post('totp/restart', {email, password: null})).statusCode, 400);
  assert.deepEqual(repository.read(state => state), before);
  const replaced = await restart();
  assert.equal(replaced.statusCode, 200);
  const setup = replaced.json<{totp_secret: string; otpauth_uri: string; recovery_codes: string[]}>();
  assert.ok(setup.totp_secret !== original.totp_secret && setup.otpauth_uri.includes(setup.totp_secret));
  assert.equal(setup.recovery_codes.length, 8);
  const current = repository.read(state => state);
  assert.equal(current.users.length, 1);
  assert.equal(current.refreshSessions.length, 0);
  assert.deepEqual(current.memberships, before.memberships);
  assert.deepEqual(current.households, before.households);
  assert.ok(original.recovery_codes.every(code => !current.users[0]?.recoveryCodeHashes.includes(sha256(code))));
  const verify = (issue_session: unknown) => post('totp/verify',
    {email, password, code: generateTotp(setup.totp_secret), issue_session});
  assert.equal((await verify('false')).statusCode, 400);
  assert.equal(repository.read(state => state.users[0]?.totpVerified), false);
  for (let attempt = 0; attempt < 2; attempt++) {
    const verified = await verify(false);
    assert.equal(verified.statusCode, 200);
    assert.deepEqual(verified.json(), {verified: true});
  }
  const confirmed = repository.read(state => state);
  assert.equal(confirmed.refreshSessions.length, 0);
  assert.equal(confirmed.audit.filter(a => a.action === 'account.totp_verified').length, 1);
  assert.equal((await restart()).statusCode, 401);
  assert.deepEqual(repository.read(state => state), confirmed);
  assert.equal((await post('login', {email, password, recovery_code: original.recovery_codes[0]})).statusCode, 401);
  assert.equal((await post('login', {email, password, recovery_code: setup.recovery_codes[0]})).statusCode, 200);
});

test('the browser approves only a live device and creates no temporary browser session', async t => {
  const {app, repository, post} = await fixture(t);
  const owner = await registerOwner(app);
  const page = await app.inject({url: '/device'});
  assert.match(page.body, /\/prefix\/api\/v2\/auth\/device\/authorize/u);
  assert.doesNotMatch(page.body, /auth\/login|access_token|refresh_token/u);
  const start = async () => (await post('device/start', {})).json<{user_code: string; device_code: string}>();
  const expired = await start();
  await repository.mutate(state => {
    state.deviceAuthorizations = state.deviceAuthorizations.map(d => ({...d, expiresAt: '2000-01-01T00:00:00Z'}));
  });
  const device = await start();
  const approve = (user_code: string, totp_code = owner.recoveryCode) =>
    post('device/authorize', {email, password, totp_code, user_code});
  const before = repository.read(state => state);
  assert.equal((await post('device/authorize', {email, password, user_code: device.user_code})).statusCode, 400);
  assert.equal((await approve(device.user_code, 'wrong')).statusCode, 401);
  assert.equal((await approve(expired.user_code)).statusCode, 404);
  assert.equal((await approve('unknown')).statusCode, 404);
  assert.deepEqual(repository.read(state => state), before, 'No recovery code consumed on failed approval');
});

test('approval, retry and device exchange create exactly one usable session for the requesting device', async t => {
  const {app, repository, post} = await fixture(t);
  const owner = await registerOwner(app);
  const device = (await post('device/start', {})).json<{user_code: string; device_code: string}>();
  const approve = (user_code: string, totp_code = owner.recoveryCode) =>
    post('device/authorize', {email, password, totp_code, user_code});
  const approved = await approve(device.user_code.toLowerCase());
  assert.equal(approved.statusCode, 200);
  assert.deepEqual(approved.json(), {approved: true});
  assert.equal((await approve(device.user_code)).statusCode, 401, 'A recovery code can be used only once');
  assert.equal((await approve(device.user_code, generateTotp(owner.totpSecret))).statusCode, 200);
  assert.equal(repository.read(state => state.refreshSessions.length), 1);
  const poll = () => post('device/token', {device_code: device.device_code});
  assert.equal((await poll()).statusCode, 200);
  assert.equal((await poll()).statusCode, 400);
  assert.equal((await approve(device.user_code, generateTotp(owner.totpSecret))).statusCode, 404);
  assert.deepEqual(repository.read(state => state.refreshSessions.map(s => s.client)), ['unknown', 'cli']);
});

test('an interrupted desktop delivery is inactive until exactly one receipt is confirmed', async t => {
  const {app, repository, post} = await fixture(t);
  const owner = await registerOwner(app);
  const approve = async () => {
    const device = (await post('device/start', {})).json<{user_code: string; device_code: string}>();
    const result = await app.inject({url: '/api/v2/auth/device/approve', method: 'POST',
      headers: authenticated(owner.accessToken), payload: {user_code: device.user_code}});
    assert.equal(result.statusCode, 200);
    return device.device_code;
  };
  const device_code = await approve();
  const prepare = () => post('device/token', {device_code, client: 'desktop', confirm_delivery: true});
  const confirm = (refresh_token: string, code = device_code) =>
    post('device/confirm', {device_code: code, refresh_token});
  const identity = (accessToken: string) => app.inject({method: 'GET', url: '/api/v2/auth/account',
    headers: authenticated(accessToken)});
  const started = repository.read(s => s.refreshSessions.length);
  const first = (await prepare()).json<{access_token: string; refresh_token: string; confirmation_required: boolean}>();
  assert.equal(repository.read(s => s.refreshSessions.length), started);
  assert.equal(first.confirmation_required, true);
  assert.equal((await identity(first.access_token)).statusCode, 401);
  assert.equal((await post('refresh', {refresh_token: first.refresh_token})).statusCode, 401);
  assert.equal((await post('device/token', {device_code})).statusCode, 400, 'Cannot downgrade a pending delivery');
  const second = (await prepare()).json<typeof first>();
  assert.equal(second.confirmation_required, true);
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal((await confirm(first.refresh_token)).statusCode, 400, 'A delayed old reply cannot activate');
  assert.equal((await confirm(second.refresh_token, await approve())).statusCode, 400);
  assert.equal((await confirm('unrelated')).statusCode, 400);
  assert.equal((await post('device/confirm', {device_code, refresh_token: false})).statusCode, 400);
  assert.equal((await post('device/confirm', {refresh_token: second.refresh_token})).statusCode, 400);
  assert.equal(repository.read(s => s.refreshSessions.length), started);
  const serialized = repository.read(s => JSON.stringify(s.deviceAuthorizations));
  for (const credential of [first.access_token, first.refresh_token, second.access_token, second.refresh_token, device_code]) {
    assert.ok(!serialized.includes(credential));
  }
  const receipts = await Promise.all([confirm(second.refresh_token), confirm(second.refresh_token)]);
  for (const receipt of receipts) assert.deepEqual(receipt.json(), {confirmed: true});
  assert.equal(repository.read(s => s.refreshSessions.length), started + 1);
  assert.equal((await prepare()).statusCode, 400);
  assert.equal((await identity(first.access_token)).statusCode, 401);
  assert.equal((await identity(second.access_token)).statusCode, 200);
  assert.equal((await post('refresh', {refresh_token: second.refresh_token})).statusCode, 200);
  assert.equal((await confirm(second.refresh_token)).statusCode, 400, 'A rotated receipt cannot be confirmed again');
});

for (const reason of ['expired', 'disabled', 'revoked'] as const) {
  test(`desktop delivery cannot restore a grant after it is ${reason}`, async t => {
    const {app, repository, post} = await fixture(t);
    const owner = await registerOwner(app);
    const {device_code, user_code} = (await post('device/start', {})).json<{device_code: string; user_code: string}>();
    const approved = await app.inject({method: 'POST', url: '/api/v2/auth/device/approve',
      headers: authenticated(owner.accessToken), payload: {user_code}});
    assert.equal(approved.statusCode, 200);
    assert.equal((await post('device/token', {device_code, client: 'cli', confirm_delivery: true})).statusCode, 400);
    const tokens = (await post('device/token', {device_code, client: 'desktop', confirm_delivery: true}))
      .json<{access_token: string; refresh_token: string}>();
    const confirm = () => post('device/confirm', {device_code, refresh_token: tokens.refresh_token});
    if (reason === 'revoked') {
      assert.equal((await confirm()).statusCode, 200);
      const result = await app.inject({method: 'POST', url: '/api/v2/auth/logout', headers: authenticated(tokens.access_token)});
      assert.equal(result.statusCode, 200);
    } else {
      await repository.mutate(state => {
        if (reason === 'expired') {
          state.deviceAuthorizations = state.deviceAuthorizations.map(d => ({...d, expiresAt: '2000-01-01T00:00:00Z'}));
        } else {
          state.users = state.users.map(u => ({...u, disabled: true}));
        }
      });
    }
    assert.equal((await confirm()).statusCode, 400);
    assert.equal(repository.read(s => s.refreshSessions.filter(r => !r.revokedAt && r.client === 'desktop').length), 0);
  });
}

const databaseUrl = process.env.LUMEN_AUDIT_TEST_DATABASE_URL;
test('replicas agree on a single desktop receipt after a PostgreSQL reload', {skip: !databaseUrl}, async t => {
  const schema = 'lumen_receipt_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({connectionString: databaseUrl});
  const replica = () => fixture(t, new PostgresStatePersistence('postgresql://unused', {
    pool: new Pool({connectionString: databaseUrl, options: '-c search_path=' + schema}),
  }));
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    const first = await replica();
    const owner = await registerOwner(first.app);
    const {device_code, user_code} = (await first.post('device/start', {})).json<{device_code: string; user_code: string}>();
    const approved = await first.app.inject({method: 'POST', url: '/api/v2/auth/device/approve',
      headers: authenticated(owner.accessToken), payload: {user_code}});
    assert.equal(approved.statusCode, 200);
    const prepared = await first.post('device/token', {device_code, client: 'desktop', confirm_delivery: true});
    const {access_token, refresh_token} = prepared.json<{access_token: string; refresh_token: string}>();
    const second = await replica();
    assert.equal(second.repository.read(s => s.refreshSessions.length), 1);
    const receipts = await Promise.all([first, second].map(({post}) => post('device/confirm', {device_code, refresh_token})));
    for (const receipt of receipts) assert.deepEqual(receipt.json(), {confirmed: true});
    const reloaded = await replica();
    assert.equal(reloaded.repository.read(s => s.refreshSessions.filter(r => r.client === 'desktop').length), 1);
    assert.equal((await reloaded.app.inject({url: '/api/v2/auth/account', headers: authenticated(access_token)})).statusCode, 200);
    assert.equal((await reloaded.post('device/token', {device_code})).statusCode, 400);
  } finally {
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});

test('a browser approval cannot replace an already reviewed account', async t => {
  const {app, post, repository} = await fixture(t);
  const first = await registerOwner(app, 'first@example.test');
  const second = await registerOwner(app);
  const device = (await post('device/start', {})).json<{user_code: string; device_code: string}>();
  const response = await app.inject({method: 'POST', url: '/api/v2/auth/device/approve',
    headers: authenticated(first.accessToken), payload: {user_code: device.user_code}});
  assert.equal(response.statusCode, 200);
  const before = repository.read(state => state);
  const refused = await post('device/authorize', {email, password, user_code: device.user_code, totp_code: second.recoveryCode});
  assert.equal(refused.statusCode, 409);
  assert.deepEqual(repository.read(state => state), before);
});
