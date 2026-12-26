import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {parseAuthenticatorReplacement, parseAuthenticatorReplacementStatus,
  type AuthenticatorReplacement} from '../../shared/account.js';
import {fromWire} from '../../shared/wire.js';
import {createControlPlane} from '../app.js';
import {generateTotp, openSecret} from '../security.js';
import {ControlRepository, MemoryStatePersistence} from '../store.js';
import {authenticated, registerOwner} from './control-fixtures.js';

const password = 'correct horse battery staple';
const email = 'owner@example.test';
const signingSecret = 'only-for-isolated-account-test-environments';

async function fixture(t: TestContext) {
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({repository, config: {
    host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
    signingSecret, allowInMemoryDependencies: true,
  }});
  t.after(() => app.close());
  const owner = await registerOwner(app);
  const post = (route: string, payload: Record<string, unknown>, token = owner.accessToken) =>
    app.inject({method: 'POST', url: '/api/v2/auth/' + route, payload, headers: authenticated(token)});
  const get = (route: string, token = owner.accessToken) =>
    app.inject({url: '/api/v2/auth/' + route, headers: authenticated(token)});
  const prepare = async (token = owner.accessToken) => {
    const reply = await post('totp/replacement', {}, token);
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(reply.json<object>()).sort(),
      ['expires_at', 'recovery_codes', 'replacement_id', 'totp_secret']);
    return parseAuthenticatorReplacement(fromWire(reply.json<unknown>()));
  };
  const confirm = (setup: AuthenticatorReplacement, overrides: Record<string, unknown> = {}, token?: string) =>
    post('totp/replace', {replacement_id: setup.replacementId, password, code: owner.recoveryCode,
      new_code: generateTotp(setup.totpSecret), ...overrides}, token);
  const status = async (setup: AuthenticatorReplacement, token?: string) => {
    const reply = await post('totp/replacement/status', {replacement_id: setup.replacementId}, token);
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(Object.keys(reply.json<object>()), ['status']);
    return parseAuthenticatorReplacementStatus(reply.json<unknown>());
  };
  const cancel = (setup: AuthenticatorReplacement, token = owner.accessToken) =>
    app.inject({method: 'DELETE', url: '/api/v2/auth/totp/replacement',
      headers: authenticated(token), payload: {replacement_id: setup.replacementId}});
  return {app, owner, repository, prepare, confirm, cancel, status, get, post};
}

test('setup requires sign-in and is never exposed in account data, activity or saved plaintext', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('totp/replacement', {}, 'invalid')).statusCode, 401);
  const setup = await f.prepare();
  assert.ok(Date.parse(setup.expiresAt) > Date.now());
  assert.ok(Date.parse(setup.expiresAt) <= Date.now() + 10 * 60_000);
  assert.equal(await f.status(setup), 'pending');
  const stored = f.repository.read(state => JSON.stringify(state));
  const account = (await f.get('account')).body + (await f.get('export')).body;
  for (const secret of [setup.totpSecret, ...setup.recoveryCodes, f.owner.accessToken]) {
    assert.ok(!stored.includes(secret));
    assert.ok(!account.includes(secret));
  }
  assert.ok(!account.includes(setup.replacementId));
  assert.ok(!/"[^"]*(?:replacement|ciphertext|password|token|hash)[^"]*":/iu.test(account));
  assert.equal((await f.confirm(setup, {new_code: []})).statusCode, 400);
  assert.equal((await f.confirm(setup, {code: null})).statusCode, 400);
  assert.equal((await f.post('totp/replacement/status', {})).statusCode, 400);
  assert.equal((await f.confirm(setup, {}, 'invalid')).statusCode, 401);
  assert.equal((await f.cancel(setup, 'invalid')).statusCode, 401);
  assert.equal((await f.post('totp/replacement/status', {replacement_id: setup.replacementId}, 'invalid')).statusCode, 401);
  assert.equal(await f.status(setup), 'pending');
});

test('the password, current factor and new authenticator are all required, and a failed attempt consumes no recovery code', async t => {
  const f = await fixture(t);
  const setup = await f.prepare();
  for (const invalid of [{password: 'incorrect'}, {code: 'incorrect'}, {new_code: 'incorrect'}]) {
    const reply = await f.confirm(setup, invalid);
    assert.equal(reply.statusCode, 403);
    assert.ok(!reply.body.includes(f.owner.recoveryCode));
    assert.equal(await f.status(setup), 'pending');
  }
  const outcomes = await Promise.all([f.confirm(setup), f.confirm(setup)]);
  assert.deepEqual(outcomes.map(r => r.statusCode).sort(), [200, 409]);
  assert.deepEqual(outcomes.find(r => r.statusCode === 200)?.json<unknown>(), {replaced: true});
  assert.equal(await f.status(setup), 'replaced');
  assert.equal((await f.confirm(setup)).statusCode, 409);
  assert.equal((await f.cancel(setup)).statusCode, 409);
  assert.equal(await f.status(setup), 'replaced');
  assert.equal((await f.get('whoami')).statusCode, 200);
  assert.ok(!f.repository.read(state => state.refreshSessions.some(session => session.authenticatorReplacement)));
  assert.equal(f.repository.read(s => s.audit.filter(row => row.action === 'account.authenticator_replaced').length), 1);
  assert.ok(!(await f.get('export')).body.includes(setup.replacementId));
});

test('the latest preparation in a session supersedes earlier keys, and explicit cancellation retires only that setup', async t => {
  const f = await fixture(t);
  const first = await f.prepare();
  const second = await f.prepare();
  assert.ok(first.totpSecret !== second.totpSecret);
  assert.equal(await f.status(first), 'unavailable');
  assert.equal((await f.confirm(first)).statusCode, 409);
  assert.equal((await f.cancel(first)).statusCode, 409);
  assert.equal(await f.status(second), 'pending');
  const cancelled = await f.cancel(second);
  assert.equal(cancelled.statusCode, 200);
  assert.deepEqual(cancelled.json<unknown>(), {cancelled: true});
  assert.equal(await f.status(second), 'unavailable');
  assert.equal((await f.confirm(second)).statusCode, 409);
  assert.ok(!f.repository.read(s => JSON.stringify(s)).includes(second.replacementId));
  assert.equal((await f.post('login', {email, password, recovery_code: f.owner.recoveryCode})).statusCode, 200);
});

test('a preparation cannot be read, cancelled or committed by a different account or sign-in', async t => {
  const f = await fixture(t);
  const guest = await registerOwner(f.app, 'guest@example.test');
  const signedIn = await f.post('login', {email, password, totp_code: generateTotp(f.owner.totpSecret)});
  const other = signedIn.json<{access_token: string}>().access_token;
  const setup = await f.prepare();
  const separate = await f.prepare(other);
  for (const token of [guest.accessToken, other]) {
    assert.equal(await f.status(setup, token), 'unavailable');
    assert.equal((await f.cancel(setup, token)).statusCode, 409);
    assert.equal((await f.confirm(setup, {}, token)).statusCode, 409);
  }
  assert.equal(await f.status(setup), 'pending');
  assert.equal(await f.status(separate, other), 'pending');
  assert.equal((await f.confirm(setup)).statusCode, 200);
  assert.equal(await f.status(setup, guest.accessToken), 'unavailable');
  assert.equal((await f.get('whoami', guest.accessToken)).statusCode, 200);
  assert.equal((await f.get('whoami', other)).statusCode, 401);
  assert.ok(!f.repository.read(s => JSON.stringify(s)).includes(separate.replacementId));
});

test('a verified new authenticator replaces both earlier factors and issues no new session', async t => {
  const f = await fixture(t);
  const setup = await f.prepare();
  const reply = await f.confirm(setup, {code: generateTotp(f.owner.totpSecret)});
  assert.equal(reply.statusCode, 200);
  assert.equal(f.repository.read(s => s.refreshSessions.length), 1);
  const user = f.repository.read(s => s.users[0]);
  assert.ok(user && openSecret(user.totpSecretCiphertext, signingSecret) === setup.totpSecret);
  assert.ok(f.owner.totpSecret !== setup.totpSecret);
  assert.equal((await f.post('login', {email, password, recovery_code: f.owner.recoveryCode})).statusCode, 401);
  assert.equal((await f.post('login', {email, password, totp_code: generateTotp(setup.totpSecret)})).statusCode, 200);
  const recovery = {email, password, recovery_code: setup.recoveryCodes[0]};
  assert.equal((await f.post('login', recovery)).statusCode, 200);
  assert.equal((await f.post('login', recovery)).statusCode, 401);
  const later = await f.prepare();
  assert.equal((await f.confirm(later, {code: setup.recoveryCodes[0]})).statusCode, 403);
});

test('commit preserves a refreshed sign-in and cancels earlier signed-in devices, login challenges and approved codes', async t => {
  const f = await fixture(t);
  const signin = await f.post('login', {email, password, totp_code: generateTotp(f.owner.totpSecret)});
  const other = signin.json<{access_token: string; refresh_token: string}>();
  const retiring = (await f.post('login', {email, password, totp_code: generateTotp(f.owner.totpSecret)}))
    .json<{refresh_token: string}>();
  const challenge = (await f.post('login', {email, password})).json<{totp_challenge_id: string}>();
  const device = (await f.post('device/start', {})).json<{user_code: string; device_code: string}>();
  assert.equal((await f.post('device/approve', {user_code: device.user_code})).statusCode, 200);
  const pending = (await f.post('device/start', {})).json<{user_code: string; device_code: string}>();
  assert.equal((await f.post('device/approve', {user_code: pending.user_code})).statusCode, 200);
  const staged = await f.post('device/token', {device_code: pending.device_code, client: 'desktop', confirm_delivery: true});
  assert.equal(staged.statusCode, 200);
  const setup = await f.prepare(other.access_token);
  const fresh = (await f.post('refresh', {refresh_token: other.refresh_token})).json<{
    access_token: string; refresh_token: string}>();
  assert.equal((await f.confirm(setup, {}, fresh.access_token)).statusCode, 200);
  const refreshed = (await f.post('refresh', {refresh_token: fresh.refresh_token})).json<{access_token: string}>();
  assert.equal(await f.status(setup, refreshed.access_token), 'replaced');
  assert.equal((await f.get('whoami')).statusCode, 401);
  assert.equal((await f.post('refresh', {refresh_token: retiring.refresh_token})).statusCode, 401);
  assert.equal((await f.post('totp', {challenge_id: challenge.totp_challenge_id,
    code: generateTotp(setup.totpSecret)})).statusCode, 401);
  assert.equal((await f.post('device/token', {device_code: device.device_code})).statusCode, 400);
  assert.equal((await f.post('device/confirm', {device_code: pending.device_code,
    refresh_token: staged.json<{refresh_token: string}>().refresh_token})).statusCode, 400);
  assert.equal(f.repository.read(s => s.refreshSessions.filter(row => row.revokedAt === null).length), 1);
});

test('expired setup is unavailable and its sealed material is discarded on the next durable write', async t => {
  const f = await fixture(t);
  const setup = await f.prepare();
  await f.repository.mutate(state => {
    const session = state.refreshSessions[0];
    assert.ok(session?.authenticatorReplacement);
    state.refreshSessions[0] = {...session, authenticatorReplacement: {
      ...session.authenticatorReplacement, expiresAt: new Date(0).toISOString()}};
  });
  assert.equal(await f.status(setup), 'unavailable');
  assert.equal((await f.confirm(setup)).statusCode, 409);
  await f.repository.mutateCommand(undefined, () => undefined);
  assert.ok(!f.repository.read(s => JSON.stringify(s)).includes(setup.replacementId));
  assert.equal((await f.post('login', {email, password, recovery_code: f.owner.recoveryCode})).statusCode, 200);
  const active = await f.prepare();
  assert.equal((await f.post('logout', {})).statusCode, 200);
  assert.ok(!f.repository.read(s => JSON.stringify(s)).includes(active.replacementId));
});

test('remote sign-out retires another session’s pending setup without affecting this session', async t => {
  const f = await fixture(t);
  const started = await f.post('login', {email, password, totp_code: generateTotp(f.owner.totpSecret)});
  const other = started.json<{access_token: string}>();
  const accepted = await f.prepare();
  const retired = await f.prepare(other.access_token);
  const account = (await f.get('account')).json<{sessions: {id: string; current: boolean}[]}>();
  const otherSession = account.sessions.find(session => !session.current);
  assert.ok(otherSession);
  assert.equal((await f.post('sessions/revoke', {session_id: otherSession.id})).statusCode, 200);
  assert.equal((await f.confirm(retired, {}, other.access_token)).statusCode, 401);
  assert.ok(!f.repository.read(s => JSON.stringify(s)).includes(retired.replacementId));
  assert.equal(await f.status(accepted), 'pending');
  assert.equal((await f.confirm(accepted)).statusCode, 200);
});
