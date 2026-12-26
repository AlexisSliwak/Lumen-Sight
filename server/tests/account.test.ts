import assert from 'node:assert/strict';
import {once} from 'node:events';
import WebSocket from 'ws';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {Pool} from 'pg';
import {parseAccount, personalExport} from '../../shared/account.js';
import {fromWire} from '../../shared/wire.js';
import {createControlPlane} from '../app.js';
import {generateTotp} from '../security.js';
import {ControlRepository, MemoryStatePersistence, PostgresStatePersistence, type StatePersistence} from '../store.js';
import {authenticated, registerOwner} from './control-fixtures.js';

const password = 'correct horse battery staple';
const email = 'owner@example.test';

async function fixture(t: TestContext, storage: StatePersistence = new MemoryStatePersistence()) {
  const repository = new ControlRepository(storage);
  const app = await createControlPlane({repository, config: {
    host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
    signingSecret: 'only-for-isolated-account-test-environments', allowInMemoryDependencies: true,
  }});
  t.after(() => app.close());
  const owner = await registerOwner(app);
  const access = owner.accessToken;
  const get = (path: string, token = access) => app.inject({
    url: '/api/v2' + path, headers: authenticated(token),
  });
  const post = (path: string, payload: Record<string, unknown>, token = access) => app.inject({
    method: 'POST', url: '/api/v2' + path, payload, headers: authenticated(token, randomUUID()),
  });
  const overview = async (token = access) => {
    const response = await get('/auth/account', token);
    assert.equal(response.statusCode, 200, response.body);
    return parseAccount(fromWire(response.json<unknown>()));
  };
  const remove = (review: string, code = owner.recoveryCode, pass = password) =>
    post('/auth/account/delete', {review, email, password: pass, code});
  return {app, repository, owner, get, post, overview, remove};
}

test('remote sign-out invalidates access and refresh, is retryable and scoped to a different session of this user', async t => {
  const {app, owner, get, post, overview, repository} = await fixture(t);
  const guest = await registerOwner(app, 'elsewhere@example.test');
  const login = await post('/auth/login', {email, password, client: 'desktop', totp_code: generateTotp(owner.totpSecret)});
  const {access_token, refresh_token} = login.json<{access_token: string; refresh_token: string}>();
  const account = await overview();
  assert.equal(account.sessions.length, 2);
  const current = account.sessions.find(s => s.current);
  const other = account.sessions.find(s => !s.current);
  assert.ok(current && other);
  assert.equal(other.client, 'desktop');
  const revoke = (session_id: string, token?: string) => post('/auth/sessions/revoke', {session_id}, token);
  assert.equal((await revoke(current.id)).statusCode, 409);
  assert.equal((await revoke(other.id, guest.accessToken)).statusCode, 404);
  assert.equal((await get('/auth/whoami', access_token)).statusCode, 200);
  assert.equal((await revoke(other.id)).statusCode, 200);
  assert.equal((await revoke(other.id)).statusCode, 200);
  assert.equal((await get('/auth/whoami', access_token)).statusCode, 401);
  assert.equal((await post('/auth/refresh', {refresh_token})).statusCode, 401);
  assert.deepEqual((await overview()).sessions, [current]);
  assert.equal(repository.read(s => s.audit.filter(a => a.action === 'account.session_revoked').length), 1);
  assert.equal((await overview(guest.accessToken)).sessions.length, 1);
});

test('revocation stops open snapshot and runtime subscriptions without a reconnect', {timeout: 15000}, async t => {
  const {app, owner, post, overview} = await fixture(t);
  const home = (await post('/homes', {name: 'Reading room'})).json<{home: {id: string}}>().home;
  const second = await post('/auth/login', {email, password, client: 'mobile', totp_code: generateTotp(owner.totpSecret)});
  const token = second.json<{access_token: string}>().access_token;
  const session = (await overview()).sessions.find(s => s.client === 'mobile');
  assert.ok(session);
  const base = (await app.listen({host: '127.0.0.1', port: 0})).replace('http:', 'ws:') + '/api/v2';
  const snapshot = new WebSocket(base + '/homes/' + home.id + '/events', {headers: authenticated(token)});
  const events = new WebSocket(base + '/events');
  t.after(() => { snapshot.terminate(); events.terminate(); });
  const ready = once(events, 'message');
  await Promise.all([once(snapshot, 'open'), once(events, 'open')]);
  events.send(JSON.stringify({type: 'authenticate', access_token: token, home_id: home.id}));
  await ready;
  const disconnected = Promise.all([once(events, 'close'), once(snapshot, 'close')]);
  assert.equal((await post('/auth/sessions/revoke', {session_id: session.id})).statusCode, 200);
  for (const [code] of await disconnected) assert.equal(code, 4401);
});

test('personal export is scoped, paginated and reconstructs only allowed fields', async t => {
  const {owner, app, repository, get, overview} = await fixture(t);
  await registerOwner(app, 'elsewhere@example.test');
  const account = await overview();
  await repository.mutateCommand(undefined, state => {
    for (let i = 0; i < 505; ++i) state.audit.push({
      id: randomUUID(), actorId: account.id, action: 'tested.' + i, occurredAt: new Date().toISOString(),
      homeId: null, householdId: null, metadata: {private: 'do not share'},
    });
  });
  let reads = 0;
  const archive = await personalExport(account, async path => {
    const page = await get(path);
    assert.equal(page.statusCode, 200);
    ++reads;
    return fromWire(page.json<unknown>());
  });
  assert.equal(reads, 2);
  const body: unknown = JSON.parse(archive);
  assert.ok(body && typeof body === 'object' && 'activity' in body && Array.isArray(body.activity));
  assert.equal(body.activity.length, 507);
  assert.match(archive, /tested\.504/u);
  assert.doesNotMatch(archive, /elsewhere|do not share|password|token|hash|ciphertext|metadata/iu);
  for (const secret of [owner.accessToken, owner.totpSecret, owner.recoveryCode, account.review]) {
    assert.ok(!archive.includes(secret));
  }
  assert.equal((await get('/auth/export?before=missing')).statusCode, 409);
  await assert.rejects(personalExport(account, async () => ({...account, id: 'changed'})), /changed/u);
  await assert.rejects(personalExport(account, async () => ({...account, before: 'loop',
    activity: [{action: 'test', occurredAt: new Date().toISOString(), homeId: null}]})), /incomplete/u);
  assert.throws(() => parseAccount({...account, sessions: []}), /incomplete/u);
  assert.throws(() => parseAccount({...account, households: [{...account.households[0],
    outcome: 'remove', properties: [{id: 'x', name: 'X', paired: true}]}]}), /incomplete/u);
});

test('deletion requires fresh proof, matching impact and released controllers, and removes private material', async t => {
  const {owner, repository, overview, get, post, remove} = await fixture(t);
  const first = await overview();
  assert.equal((await remove(first.review, 'invalid')).statusCode, 403);
  assert.equal((await remove(first.review, owner.recoveryCode, 'wrong')).statusCode, 403);
  assert.equal((await post('/homes', {name: 'Library'})).statusCode, 201);
  assert.equal((await remove(first.review)).statusCode, 409);
  const updated = await overview();
  assert.equal(updated.households[0]?.outcome, 'remove');
  await repository.mutateCommand(undefined, state => {
    state.homes = state.homes.map(h => ({...h, edge: {...h.edge, id: 'paired'}}));
  });
  const paired = await overview();
  assert.equal(paired.households[0]?.outcome, 'release');
  assert.equal((await remove(paired.review)).statusCode, 409);
  assert.equal((await remove(updated.review)).statusCode, 409);
  await repository.mutateCommand(undefined, state => {
    state.homes = state.homes.map(h => ({...h, edge: {...h.edge, id: null}}));
  });
  assert.equal((await post('/auth/login', {email, password})).statusCode, 200);
  assert.equal((await remove((await overview()).review)).statusCode, 200);
  assert.equal((await get('/auth/whoami')).statusCode, 401);
  assert.equal((await remove(updated.review)).statusCode, 401);
  assert.ok(repository.read(state => Object.values(state).every(rows => rows.length === 0)));
});

test('account deletion retires an undelivered desktop session', async t => {
  const {post, remove, overview, repository} = await fixture(t);
  const {device_code, user_code} = (await post('/auth/device/start', {})).json<{device_code: string; user_code: string}>();
  assert.equal((await post('/auth/device/approve', {user_code})).statusCode, 200);
  const staged = await post('/auth/device/token', {device_code, client: 'desktop', confirm_delivery: true});
  assert.equal(staged.statusCode, 200);
  assert.equal((await remove((await overview()).review)).statusCode, 200);
  assert.equal((await post('/auth/device/confirm', {device_code,
    refresh_token: staged.json<{refresh_token: string}>().refresh_token})).statusCode, 400);
  assert.ok(repository.read(state => Object.values(state).every(rows => rows.length === 0)));
});

async function ownerHandoff(t: TestContext, storage?: StatePersistence) {
  const {app, owner, post, overview, remove, repository} = await fixture(t, storage);
  const successor = 'new.owner@example.test';
  const other = await registerOwner(app, successor);
  const invite = async (role: string) => {
    const sent = await post('/households/' + owner.householdId + '/invitations', {email: successor, role});
    assert.equal(sent.statusCode, 201);
    const accepted = await post('/invitations/accept', {
      invitation_code: sent.json<{invitation_code: string}>().invitation_code,
      accept_ownership: true,
    }, other.accessToken);
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json<{role: string}>().role, role);
  };
  assert.equal((await post('/homes', {name: 'Shared'})).statusCode, 201);
  await invite('viewer');
  const blocked = await overview();
  assert.equal(blocked.households[0]?.outcome, 'transfer');
  assert.equal((await remove(blocked.review)).statusCode, 409);
  await invite('owner');
  const ready = await overview();
  assert.equal(ready.households[0]?.outcome, 'leave');
  const retryKey = randomUUID();
  const inviteDeparting = (role = 'owner') => app.inject({
    method: 'POST', url: '/api/v2/households/' + other.householdId + '/invitations',
    payload: {email, role}, headers: authenticated(other.accessToken, retryKey),
  });
  const outbound = await inviteDeparting();
  assert.equal(outbound.statusCode, 201);
  assert.equal((await remove(ready.review)).statusCode, 200);
  // A delayed retry by someone else must never recreate the deleted account's invitation.
  const retry = await inviteDeparting();
  assert.equal(retry.statusCode, 410);
  assert.equal(retry.headers['idempotency-replayed'], 'true');
  assert.ok(!retry.body.includes(outbound.json<{invitation_code: string}>().invitation_code));
  assert.ok(!retry.body.includes(email));
  assert.equal((await inviteDeparting('viewer')).statusCode, 409);
  const survivor = await overview(other.accessToken);
  assert.equal(survivor.households.find(h => h.id === owner.householdId)?.properties[0]?.name, 'Shared');
  const stored = repository.read(state => state);
  assert.doesNotMatch(JSON.stringify(stored), /"owner@example\.test"/u);
  assert.equal(stored.invitations.length, 0);
  assert.equal(stored.users.length, 1);
  assert.equal(stored.homes.length, 1);
  if (storage) assert.deepEqual((await storage.load())?.state, stored);
}

test('a sole Owner can hand an existing household to a member without deleting its properties', t => ownerHandoff(t));

test('account removal and handoff survive a new repository session', async t => {
  const storage = new MemoryStatePersistence();
  await ownerHandoff(t, storage);
  const reopened = new ControlRepository(storage);
  await reopened.initialize();
  assert.equal(reopened.read(s => s.users.length), 1);
  assert.equal(reopened.read(s => s.homes[0]?.summary.name), 'Shared');
});

const databaseUrl = process.env.LUMEN_AUDIT_TEST_DATABASE_URL;
test('account removal and handoff survive a PostgreSQL reload', {skip: !databaseUrl}, async t => {
  const schema = 'lumen_account_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({connectionString: databaseUrl});
  const pool = new Pool({connectionString: databaseUrl, options: '-c search_path=' + schema});
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await ownerHandoff(t, new PostgresStatePersistence('postgresql://unused', {pool}));
  } finally {
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
