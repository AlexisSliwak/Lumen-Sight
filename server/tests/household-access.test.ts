import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {test, type TestContext} from 'node:test';
import WebSocket from 'ws';
import type {HouseholdRole} from '../../shared/contracts.js';
import {createControlPlane} from '../app.js';
import {generateTotp, sha256} from '../security.js';
import {accountOverview} from '../account.js';
import {parseAcceptedInvitation, parseHouseholdAccess, parseInvitationWithdrawn, parseIssuedInvitation,
  parseMemberRemoved} from '../../shared/account.js';
import {fromWire} from '../../shared/wire.js';
import {ControlRepository, MemoryEventBus, MemorySnapshotStore, MemoryStatePersistence} from '../store.js';
import {authenticated, registerOwner} from './control-fixtures.js';

const recipient = 'guest@example.test';
type Offer = {household_id: string; invitation_code: string; invitation_id: string; email: string;
  role: HouseholdRole; expires_at: string};
type Access = {household_id: string; name: string; review: string;
  members: {user_id: string; email: string; role: HouseholdRole}[];
  invitations: Omit<Offer, 'household_id' | 'invitation_code'>[]};

async function fixture(t: TestContext) {
  const storage = new MemoryStatePersistence();
  const eventBus = new MemoryEventBus();
  const snapshots = new MemorySnapshotStore();
  const create = async () => {
    const repository = new ControlRepository(storage);
    const app = await createControlPlane({repository, eventBus, snapshots, config: {
      host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
      signingSecret: 'only-for-isolated-household-tests', allowInMemoryDependencies: true,
    }});
    t.after(() => app.close());
    return {app, repository};
  };
  const {app, repository} = await create();
  const owner = await registerOwner(app);
  const guest = await registerOwner(app, recipient);
  const household = '/households/' + owner.householdId;
  const get = (path: string, token = owner.accessToken) =>
    app.inject({url: '/api/v2' + path, headers: authenticated(token)});
  const post = (path: string, payload: Record<string, unknown>, token = owner.accessToken, key: string = randomUUID()) =>
    app.inject({method: 'POST', url: '/api/v2' + path, payload, headers: authenticated(token, key)});
  const access = async (token?: string) => {
    const response = await get(household + '/access', token);
    assert.equal(response.statusCode, 200, response.body);
    const data = response.json<Access>();
    assert.equal(data.household_id, owner.householdId);
    assert.ok(data.review);
    return data;
  };
  const issue = async (role: HouseholdRole, key?: string, email = recipient) => {
    const response = await post(household + '/invitations', {email, role}, owner.accessToken, key);
    assert.equal(response.statusCode, 201, response.body);
    return response.json<Offer>();
  };
  const accept = (offer: Offer, key?: string) => post('/invitations/accept',
    {invitation_code: offer.invitation_code, accept_ownership: true}, guest.accessToken, key);
  const withdraw = (offer: Offer, review: string, key?: string) =>
    post(household + '/invitations/' + offer.invitation_id + '/withdraw', {review}, owner.accessToken, key);
  const remove = (id: string, review: string, key?: string) =>
    post(household + '/members/' + id + '/remove', {review}, owner.accessToken, key);
  const member = (state: Access) => {
    const row = state.members.find(m => m.email === recipient);
    assert.ok(row);
    return row;
  };
  const createHome = async (token?: string) =>
    (await post('/homes', {name: 'Same name'}, token)).json<{home: {id: string}}>().home.id;
  return {app, create, repository, eventBus, snapshots, owner, guest, household, get, post, access, issue, accept,
    withdraw, remove, member, createHome};
}

test('the Owner roster excludes codes and rejects stale, cross-household and non-Owner reviews', async t => {
  const f = await fixture(t);
  const initial = await f.access();
  const own = initial.members[0];
  assert.ok(own);
  assert.equal(own.role, 'owner');
  assert.equal((await f.remove(own.user_id, initial.review)).statusCode, 409);
  const key = randomUUID();
  const offer = await f.issue('viewer', key, ' Guest@Example.test ');
  assert.equal(offer.household_id, f.owner.householdId);
  assert.equal(offer.email, recipient);
  const pending = await f.access();
  assert.notEqual(pending.review, initial.review);
  assert.deepEqual(pending.invitations, [{invitation_id: offer.invitation_id,
    email: recipient, role: 'viewer', expires_at: offer.expires_at}]);
  assert.doesNotMatch(JSON.stringify(pending), /invitation_code|code_hash|password|secret|generation/u);
  assert.ok(!JSON.stringify(pending).includes(offer.invitation_code));
  assert.equal((await f.get(f.household + '/access', f.guest.accessToken)).statusCode, 403);
  const wrongRecipient = await f.post('/invitations/accept', {
    invitation_code: offer.invitation_code, accept_ownership: true,
  });
  assert.equal(wrongRecipient.statusCode, 401);
  assert.equal(wrongRecipient.json<{error:{code:string}}>().error.code, 'invalid_invitation');
  assert.deepEqual(await f.access(), pending);
  assert.equal((await f.withdraw(offer, initial.review)).statusCode, 409);
  const other = await f.get('/households/' + f.guest.householdId + '/access', f.guest.accessToken);
  assert.equal((await f.withdraw(offer, other.json<Access>().review)).statusCode, 409);
  const revokeKey = randomUUID();
  const withdrawn = await f.withdraw(offer, pending.review, revokeKey);
  assert.equal(withdrawn.statusCode, 200, withdrawn.body);
  assert.deepEqual(withdrawn.json(), {withdrawn: true, household_id: f.owner.householdId, invitation_id: offer.invitation_id});
  const replay = await f.withdraw(offer, pending.review, revokeKey);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), withdrawn.json());
  assert.equal((await f.withdraw(offer, initial.review, revokeKey)).statusCode, 409);
  assert.equal((await f.accept(offer)).statusCode, 401);
  const retired = await f.post(f.household + '/invitations', {email: ' Guest@Example.test ', role: 'viewer'},
    f.owner.accessToken, key);
  assert.equal(retired.statusCode, 410);
  assert.ok(!retired.body.includes(offer.invitation_code));
  const restarted = await f.create();
  const late = await restarted.app.inject({
    method: 'POST', url: '/api/v2' + f.household + '/invitations',
    headers: authenticated(f.owner.accessToken, key), payload: {email: ' Guest@Example.test ', role: 'viewer'},
  });
  assert.equal(late.statusCode, 410);
  assert.equal(late.headers['idempotency-replayed'], 'true');
  assert.ok(!late.body.includes(offer.invitation_code));
  assert.deepEqual((await f.access()).invitations, []);
});

test('accepted and expired invitation retries never return a spent code, including after pruning', async t => {
  const f = await fixture(t);
  const key = randomUUID();
  const offered = await f.issue('manager', key);
  const replay = (token?: string) => f.post(f.household + '/invitations', {email: recipient, role: 'manager'}, token, key);
  assert.equal((await f.post(f.household + '/invitations', {email: recipient, role: 'viewer'}, undefined, key)).statusCode, 409);
  assert.deepEqual((await replay()).json(), offered);
  assert.equal((await f.accept(offered)).statusCode, 200);
  const used = await replay();
  assert.equal(used.statusCode, 410);
  assert.ok(!used.body.includes(offered.invitation_code));
  const second = randomUUID();
  const other = await f.issue('viewer', second);
  const deadline = Date.parse(other.expires_at);
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now);
  const login = await f.post('/auth/login', {email: 'owner@example.test', password: 'correct horse battery staple',
    totp_code: generateTotp(f.owner.totpSecret)});
  const token = login.json<{access_token: string}>().access_token;
  const delayed = () => f.post(f.household + '/invitations', {email: recipient, role: 'viewer'}, token, second);
  assert.deepEqual((await delayed()).json(), other);
  now++;
  const expired = await delayed();
  assert.equal(expired.statusCode, 410, expired.body);
  assert.equal(expired.headers['idempotency-replayed'], 'true');
  assert.equal(expired.json<{error: {code: string}}>().error.code, 'invitation_removed');
  assert.ok(!expired.body.includes(other.invitation_code));
  assert.deepEqual((await f.access(token)).invitations, []);
  await f.repository.mutateCommand(undefined, () => undefined);
  assert.equal(f.repository.read(s => s.invitations.some(i => i.id === other.invitation_id)), false);
  assert.equal((await delayed()).statusCode, 410);
  const next = await f.post(f.household + '/invitations', {email: recipient, role: 'viewer'}, token);
  assert.equal(next.statusCode, 201);
  assert.notEqual(next.json<Offer>().invitation_id, other.invitation_id);
});

test('removal cancels related offers and old accepts, while preserving independent households and current sessions', async t => {
  const f = await fixture(t);
  const house = await f.createHome();
  const personal = await f.createHome(f.guest.accessToken);
  const issue = await f.issue('manager');
  const joinKey = randomUUID();
  const joined = await f.accept(issue, joinKey);
  assert.deepEqual(joined.json(), {household_id: f.owner.householdId, role: 'manager'});
  assert.deepEqual((await f.accept(issue, joinKey)).json(), joined.json());
  assert.equal((await f.get(f.household + '/access', f.guest.accessToken)).statusCode, 403);
  const again = await f.issue('viewer');
  assert.deepEqual((await f.accept(again)).json(), joined.json());
  const original = await f.access();
  const target = f.member(original);
  assert.equal(target.role, 'manager');
  const promote = await f.issue('owner');
  const other = await f.issue('viewer');
  const unrelated = await f.issue('viewer', undefined, 'different@example.test');
  assert.equal((await f.remove(target.user_id, original.review)).statusCode, 409);
  const reviewed = await f.access();
  assert.equal((await f.post(f.household + '/members/' + target.user_id + '/remove',
    {review: reviewed.review}, f.guest.accessToken)).statusCode, 403);
  const key = randomUUID();
  const removed = await f.remove(target.user_id, reviewed.review, key);
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json(), {household_id: f.owner.householdId, user_id: target.user_id, removed: true});
  assert.deepEqual((await f.remove(target.user_id, reviewed.review, key)).json(), removed.json());
  for (const old of [promote, other]) assert.equal((await f.accept(old)).statusCode, 401);
  assert.equal((await f.accept(issue, joinKey)).statusCode, 410);
  assert.deepEqual((await f.access()).invitations.map(i => i.invitation_id), [unrelated.invitation_id]);
  assert.equal((await f.get('/homes/' + house + '/runtime', f.guest.accessToken)).statusCode, 403);
  assert.equal((await f.get('/homes/' + personal + '/runtime', f.guest.accessToken)).statusCode, 200);
  assert.equal((await f.get('/auth/account', f.guest.accessToken)).statusCode, 200);
  const rejoin = await f.issue('manager');
  assert.equal((await f.accept(rejoin)).statusCode, 200);
  assert.equal((await f.accept(issue, joinKey)).statusCode, 410);
  assert.equal((await f.remove(target.user_id, reviewed.review, key)).statusCode, 409);
  assert.equal(f.member(await f.access()).role, 'manager');
});

test('review binds the membership generation across an identical rejoin and does not permit removing another Owner', async t => {
  const f = await fixture(t);
  assert.equal((await f.accept(await f.issue('viewer'))).statusCode, 200);
  const before = await f.access();
  const id = f.member(before).user_id;
  assert.equal((await f.remove(id, before.review)).statusCode, 200);
  assert.equal((await f.accept(await f.issue('viewer'))).statusCode, 200);
  const current = await f.access();
  assert.deepEqual(current.members, before.members);
  assert.notEqual(current.review, before.review);
  assert.equal((await f.remove(id, before.review)).statusCode, 409);
  const handoff = await f.issue('owner');
  const review = await f.access();
  assert.equal((await f.accept(handoff)).statusCode, 200);
  assert.equal((await f.remove(id, review.review)).statusCode, 409);
  const promoted = await f.access();
  assert.equal(f.member(promoted).role, 'owner');
  assert.equal((await f.remove(id, promoted.review)).statusCode, 409);
  assert.equal((await f.remove(id, (await f.access(f.guest.accessToken)).review)).statusCode, 409);
});

test('acceptance and withdrawal cannot both succeed across cooperating workers', async t => {
  const f = await fixture(t);
  const other = await f.create();
  const offer = await f.issue('viewer');
  const {review} = await f.access();
  const [cancel, join] = await Promise.all([f.withdraw(offer, review), other.app.inject({
    method: 'POST', url: '/api/v2/invitations/accept', headers: authenticated(f.guest.accessToken, randomUUID()),
    payload: {invitation_code: offer.invitation_code, accept_ownership: true},
  })]);
  assert.ok(cancel.statusCode === 200 && join.statusCode === 401 || cancel.statusCode === 409 && join.statusCode === 200);
  const latest = await f.access();
  assert.equal(latest.members.some(m => m.email === recipient), join.statusCode === 200);
  assert.equal(latest.invitations.length, 0);
});

test('removal on a peer closes only affected idle subscriptions and stops an in-flight world read', {timeout: 15000}, async t => {
  const f = await fixture(t);
  const home = await f.createHome();
  const own = await f.createHome(f.guest.accessToken);
  assert.equal((await f.accept(await f.issue('manager'))).statusCode, 200);
  const review = await f.access();
  const {app} = await f.create();
  const base = (await app.listen({host: '127.0.0.1', port: 0})).replace('http:', 'ws:') + '/api/v2';
  const token = f.guest.accessToken;
  const stream = (id: string) => new WebSocket(base + '/homes/' + id + '/events', {headers: authenticated(token)});
  const room = stream(home), other = stream(own), events = new WebSocket(base + '/events');
  try {
    const ready = once(events, 'message');
    await Promise.all([once(room, 'open'), once(other, 'open'), once(events, 'open')]);
    events.send(JSON.stringify({type: 'authenticate', access_token: token, home_id: home}));
    await ready;
    const disconnected = Promise.all([once(room, 'close'), once(events, 'close')]);
    const reading = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    const get = f.snapshots.get.bind(f.snapshots);
    t.mock.method(f.snapshots, 'get', async (digest: string) => {
      reading.resolve();
      await proceed.promise;
      return get(digest);
    });
    const world = app.inject({url: '/api/v2/homes/' + home + '/world', headers: authenticated(token)}).then(result => result);
    await reading.promise;
    try {
      assert.equal((await f.remove(f.member(review).user_id, review.review)).statusCode, 200);
    } finally {
      proceed.resolve();
    }
    assert.equal((await world).statusCode, 403);
    for (const [code] of await disconnected) assert.equal(code, 4403);
    assert.equal(other.readyState, other.OPEN);
    const rejected = stream(home);
    const [code] = await once(rejected, 'close');
    assert.equal(code, 4403);
  } finally {
    room.terminate();
    other.terminate();
    events.terminate();
  }
});

test('grouping preserves ordering, property impact and the reviewed digest across incomplete and mixed directories', async t => {
  const f = await fixture(t);
  await f.createHome();
  const state = f.repository.read(s => s);
  const actor = state.users.find(u => u.email === 'owner@example.test');
  const other = state.users.find(u => u.email === recipient);
  const template = state.homes[0];
  assert.ok(actor && other && template);
  state.users.push({...other, id: 'disabled', disabled: true}, {...other, id: 'unfinished', totpVerified: false});
  const names = ['mine', 'shared', 'successor', 'viewer', 'other', 'paired', 'unfinished'];
  state.households = names.map(id => ({id, name: 'Same name', createdAt: actor.createdAt}));
  const owns = (householdId: string, userId = actor.id) => ({householdId, userId, role: 'owner' as const});
  state.memberships = [owns('paired'), owns('other', other.id), owns('successor', other.id), owns('shared', 'disabled'),
    owns('unfinished', 'unfinished'), {...owns('viewer'), role: 'viewer'}, owns('shared'), owns('mine'),
    owns('unfinished'), owns('successor')];
  const property = (id: string, householdId: string, edge: string | null) => ({
    ...template, summary: {...template.summary, householdId, id, name: id}, edge: {...template.edge, id: edge},
  });
  state.homes = [property('last', 'mine', null), property('foreign', 'other', null), property('active', 'paired', 'hub'),
    property('ignored', 'successor', 'other-hub'), property('first', 'mine', null)];
  const account = accountOverview(state, actor, 'session', Date.now());
  const expected = [
    {id:'paired', role:'owner', outcome:'release', properties:[{id:'active', name:'active', paired:true}]},
    {id:'viewer', role:'viewer', outcome:'leave', properties:[]},
    {id:'shared', role:'owner', outcome:'transfer', properties:[]},
    {id:'mine', role:'owner', outcome:'remove', properties:[
      {id:'last', name:'last', paired:false}, {id:'first', name:'first', paired:false}]},
    {id:'unfinished', role:'owner', outcome:'transfer', properties:[]},
    {id:'successor', role:'owner', outcome:'leave', properties:[{id:'ignored', name:'ignored', paired:true}]},
  ].map(({id, role, outcome, properties}) => ({id, name:'Same name', role, outcome, properties}));
  assert.deepEqual(account.households, expected);
  const revisions = ['last', 'first'].map(id => [id, template.summary.configRevision, template.summary.worldRevision,
    template.snapshotDigest]);
  assert.equal(account.review, sha256(JSON.stringify([actor.id, 'session', expected, revisions])));
  state.households = state.households.filter(h => h.id !== 'shared');
  assert.throws(() => accountOverview(state, actor, 'session', Date.now()), /incomplete/u);
});

test('shared clients validate household scope, effective roles, deadlines and the exact reviewed target', async t => {
  const f = await fixture(t);
  const id = f.owner.householdId;
  const raw = await f.issue('viewer');
  const receipt = parseIssuedInvitation(fromWire(raw), id, recipient, 'viewer');
  assert.equal(receipt.invitationId, raw.invitation_id);
  assert.equal(receipt.invitationCode, raw.invitation_code);
  assert.equal(receipt.expiresAt, raw.expires_at);
  for (const invalid of [{...receipt, householdId: 'wrong'}, {...receipt, role: 'manager'},
    {...receipt, email: 'other'}, {...receipt, expiresAt: '2026-12-01'}, {...receipt, expiresAt: null},
    {...receipt, invitationId: ''}, {...receipt, invitationCode: ' '}]) {
    assert.throws(() => parseIssuedInvitation(invalid, id, recipient, 'viewer'), /incomplete/u);
  }
  const current = await f.access();
  const access = parseHouseholdAccess(fromWire({...current, invitations:[raw]}), id);
  assert.ok(!JSON.stringify(access).includes(raw.invitation_code));
  assert.throws(() => parseHouseholdAccess(access, 'wrong'), /incomplete/u);
  assert.throws(() => parseHouseholdAccess({...access, members:[...access.members, ...access.members]}, id), /incomplete/u);
  assert.throws(() => parseHouseholdAccess({...access, invitations:[...access.invitations, ...access.invitations]}, id), /incomplete/u);
  const withdrawn = await f.withdraw(raw, access.review);
  parseInvitationWithdrawn(fromWire(withdrawn.json()), id, raw.invitation_id);
  assert.throws(() => parseInvitationWithdrawn(fromWire(withdrawn.json()), id, 'other'), /incomplete/u);
  const accepted = await f.accept(await f.issue('manager'));
  assert.deepEqual(parseAcceptedInvitation(fromWire(accepted.json())), {householdId:id, role:'manager'});
  assert.throws(() => parseAcceptedInvitation({householdId:id, role:'unknown'}), /incomplete/u);
  const members = await f.access();
  const member = f.member(members);
  const outcome = await f.remove(member.user_id, members.review);
  parseMemberRemoved(fromWire(outcome.json()), id, member.user_id);
  assert.throws(() => parseMemberRemoved(fromWire(outcome.json()), 'wrong', member.user_id), /incomplete/u);
});

test('removing a member cannot retire the same email or earlier success in another household', async t => {
  const f = await fixture(t);
  const second = await registerOwner(f.app, 'co-owner@example.test');
  const issueKey = randomUUID();
  const issue = () => f.post('/households/' + second.householdId + '/invitations',
    {email:recipient, role:'viewer'}, second.accessToken, issueKey);
  const pending = await issue();
  assert.equal(pending.statusCode, 201);
  assert.equal((await f.accept(await f.issue('manager'))).statusCode, 200);
  const additional = await f.issue('owner');
  const access = await f.access();
  assert.equal((await f.remove(f.member(access).user_id, access.review)).statusCode, 200);
  assert.equal((await f.accept(additional)).statusCode, 401);
  assert.deepEqual((await issue()).json(), pending.json());
  assert.deepEqual((await f.accept(pending.json<Offer>())).json(), {household_id:second.householdId, role:'viewer'});
});

test('a review belongs to the current Owner session and removal cannot race an Owner handoff', async t => {
  const f = await fixture(t);
  const join = await f.issue('manager'), key = randomUUID();
  assert.equal((await f.accept(join, key)).statusCode, 200);
  const offer = await f.issue('owner');
  const before = await f.access();
  const id = f.member(before).user_id;
  const alternate = await f.post('/auth/login', {email:'owner@example.test',password:'correct horse battery staple',
    totp_code:generateTotp(f.owner.totpSecret)});
  const token = alternate.json<{access_token:string}>().access_token;
  assert.notEqual((await f.access(token)).review, before.review);
  assert.equal((await f.post(f.household + '/members/' + id + '/remove', {review:before.review}, token)).statusCode, 409);
  const peer = await f.create();
  const [remove, promote] = await Promise.all([f.remove(id, before.review), peer.app.inject({
    method:'POST', url:'/api/v2/invitations/accept', headers:authenticated(f.guest.accessToken, randomUUID()),
    payload:{invitation_code:offer.invitation_code,accept_ownership:true},
  })]);
  assert.ok(remove.statusCode === 200 && promote.statusCode === 401 ||
    remove.statusCode === 409 && promote.statusCode === 200);
  const final = await f.access();
  assert.equal(final.members.find(m => m.user_id === id)?.role, promote.statusCode === 200 ? 'owner' : undefined);
  assert.equal(final.invitations.length, 0);
  assert.equal((await f.accept(join, key)).statusCode, 410);
});

test('a missed peer notification cannot carry an old room across removal and rejoin with the same role',
  {timeout: 15000}, async t => {
  const f = await fixture(t);
  const home = await f.createHome();
  assert.equal((await f.accept(await f.issue('viewer'))).statusCode, 200);
  const members = await f.access();
  const peer = await f.create();
  const base = (await peer.app.listen({host:'127.0.0.1',port:0})).replace('http:', 'ws:');
  const room = new WebSocket(base + '/api/v2/events');
  try {
    const ready = once(room, 'message');
    await once(room, 'open');
    room.send(JSON.stringify({type:'authenticate',access_token:f.guest.accessToken,home_id:home}));
    await ready;
    let delivered = 0;
    room.on('message', () => { ++delivered; });
    t.mock.method(f.eventBus,'publishAccessChange',async () => { throw new Error('Wake unavailable'); });
    assert.equal((await f.remove(f.member(members).user_id, members.review)).statusCode, 200);
    assert.equal((await f.accept(await f.issue('viewer'))).statusCode, 200);
    assert.equal(room.readyState, room.OPEN);
    const closed = once(room,'close');
    await f.eventBus.publish({homeId:home, sequence:1, kind:'snapshot', worldRevision:0, configRevision:1,
      occurredAt:new Date().toISOString(),payload:{}});
    assert.equal((await closed)[0],4403);
    assert.equal(delivered,0);
    assert.equal((await f.get('/homes/' + home + '/runtime',f.guest.accessToken)).statusCode,200);
  } finally {
    room.terminate();
  }
});
