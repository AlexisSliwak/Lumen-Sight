import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import type {RuntimeSnapshot} from '../../shared/contracts.js';
import {DesktopWorkspace} from '../desktop-workspace.js';
import {ControlPlaneError, HttpControlPlaneClient} from '../services/control-plane.js';
import {SessionStore} from '../services/session-store.js';

const endpoint = 'https://coordinator.test';
async function fixture(context: TestContext, fetchImplementation: typeof fetch, studioStream?: () => RuntimeSnapshot | undefined) {
  const root = await mkdtemp(join(tmpdir(), 'lumen-workspace-recovery-'));
  context.after(() => rm(root, {recursive: true, force: true}));
  let locked = false;
  const sessions = () => new SessionStore(join(root, 'session.json'), {
    protection: 'windows-dpapi-current-user',
    protect: async (_, data) => {
      if (locked) throw new Error('Locked');
      return Buffer.from(data).toString('base64');
    },
    unprotect: async (_, data) => Buffer.from(data ?? '', 'base64').toString(),
  });
  await sessions().save({endpoint, authGeneration: 'first-account', tokens: {
    accessToken: 'test-access', refreshToken: 'test-refresh',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
  }});
  const client = () => new HttpControlPlaneClient({endpoint, sessionStore: sessions(), fetchImplementation});
  const workspace = new DesktopWorkspace(endpoint, {
    connect: client, guide: async () => '', stopGuide: async () => {},
    ...(studioStream ? {studioStream} : {}),
    diagnostics: async () => ({description: '', healthy: true}), openModel: async () => {},
  });
  return {sessions, client, workspace, lock: () => { locked = true; }};
}

test('local browser approval either matches the trusted server or offers direct enrollment', async context => {
  const direct = 'http://127.0.0.1:8787';
  const hosted = 'https://studio.example.test/tenant';
  const opened: string[] = [];
  let verificationUri = '';
  const {sessions} = await fixture(context, async () => { throw Error('unexpected request'); });
  const app = (server: string) => new DesktopWorkspace(server, {
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: sessions(),
      fetchImplementation: async input => {
        assert.equal(String(input), server + '/api/v2/auth/device/start');
        return Response.json({device_code:'private-device', user_code:'DISPLAY-CODE',
          verification_uri: verificationUri, interval: 1, expires_in: 60});
      }}),
    browse: url => opened.push(url), guide: async () => '', stopGuide: async () => {},
    diagnostics: async () => ({description: '', healthy: true}), openModel: async () => {},
  });
  const workspace = app(direct);
  await sessions().clear(direct);
  const start = await workspace.request('start', '', '', {});
  assert.match(start.description ?? '', /private stack.*sign in/i);
  for (verificationUri of ['https://127.0.0.1:8789/device', 'http://localhost:8787/device']) {
    const page = await workspace.request('device', '', '', {});
    assert.ok(page.actions?.some(item => item.key === 'login'));
    assert.ok(page.actions?.some(item => item.key === 'register'));
    assert.ok(!page.actions?.some(item => item.key === 'device' || item.key === 'deviceComplete'));
    assert.doesNotMatch(JSON.stringify(page), /private-device|DISPLAY-CODE/);
    await assert.rejects(workspace.request('deviceComplete', '', '', {}), /fresh sign-in/);
  }
  for (verificationUri of ['https://another.test/device', direct + '/device?next=other', direct + '/private-device']) {
    await assert.rejects(workspace.request('device', '', '', {}), /another server/);
  }
  assert.deepEqual(opened, []);
  for (const server of [direct, hosted]) {
    await sessions().clear(server);
    verificationUri = server + '/device';
    const page = await app(server).request('device', '', '', {});
    assert.ok(page.actions?.some(item => item.key === 'deviceComplete'));
  }
  assert.deepEqual(opened, [direct + '/device', hosted + '/device']);
});

test('phone setup requires a trusted address shared with the phone before offering any code', async context => {
  const home = {id:'north', name:'Home', role:'owner', configRevision:3, worldRevision:0, eventSequence:1};
  const pairingRequests: string[] = [];
  let fingerprint = 'a'.repeat(64);
  const pending: {beforeReply?: () => Promise<void>} = {};
  const {workspace, sessions} = await fixture(context, async (input, init) => {
    const {origin, pathname} = new URL(String(input));
    if (pathname.endsWith('/homes')) return Response.json({homes:[home]});
    if (pathname.endsWith('/runtime')) return Response.json({homeId:home.id,home,
      edge:{id:'controller',homeId:home.id},cameras:[],lights:[],zones:[],occupancy:[]});
    if (origin === endpoint) return Response.json(home);
    assert.equal(pathname, '/api/v2/homes/north/mobile-pairings');
    assert.deepEqual(JSON.parse(String(init?.body)), {advertised_endpoint:origin});
    pairingRequests.push(origin);
    await pending.beforeReply?.();
    return Response.json({pairing_code:'GOOD-CODE', expires_at:'2099-01-01', edge_fingerprint:fingerprint});
  });
  await workspace.request('start', '', '', {});
  await workspace.request('select', '', home.id, {});
  const bind = (host: string) => sessions().update(endpoint, session => ({...session,
    localEdges:{north:{endpoint:'https://' + host + ':7341',token:'fake-local-binding'}}}));
  for (const host of ['localhost','localhost.','desk.localhost','127.0.0.1','127.12.7.1','[::1]','[::ffff:7f00:1]','0.0.0.0','[::]']) {
    await bind(host);
    const page = await workspace.request('phone', home.id, '', {});
    assert.match(page.description ?? '', /this computer.*HTTPS.*Bind local edge.*fresh code/is);
    assert.equal(page.pairingFor, undefined);
    assert.ok(page.actions?.some(a => a.key === 'edge'));
    assert.doesNotMatch(JSON.stringify(page), /GOOD-CODE|fake-local-binding/);
  }
  assert.deepEqual(pairingRequests, []);
  await bind('edge.lan');
  const offer = await workspace.request('phone', home.id, '', {});
  assert.equal(offer.pairingFor, 'phone');
  assert.match(offer.description ?? '', /GOOD-CODE.*https:\/\/edge\.lan:7341/s);
  assert.deepEqual(pairingRequests, ['https://edge.lan:7341']);
  fingerprint = '';
  await assert.rejects(workspace.request('phone', home.id, '', {}), /identity/);
  fingerprint = 'b'.repeat(64);
  pending.beforeReply = async () => { await bind('other.lan'); };
  await assert.rejects(workspace.request('phone', home.id, '', {}), /controller changed/);
  delete pending.beforeReply;
  const replacement = await workspace.request('phone', home.id, '', {});
  assert.match(replacement.description ?? '', /GOOD-CODE.*https:\/\/other\.lan:7341/s);
  assert.doesNotMatch(replacement.description ?? '', /edge\.lan/);
});

test('a lost or mismatched clear receipt can only confirm the same section, home, count and intent', async context => {
  const keys: string[] = [];
  let patch: Record<string, unknown> = {};
  const {client, sessions} = await fixture(context, async (input, init) => {
    const id = new Headers(init?.headers).get('idempotency-key');
    assert.ok(id);
    keys.push(id);
    const route = String(input).split('/');
    if (keys.length === 1) throw new TypeError('fetch failed');
    return Response.json({home_id: route.at(-4), section_id: route.at(-2), request_id: id,
      requested_count: 0, status: 'queued', ...patch});
  });
  const clear = (section = 'study', home = 'north') => client().clearOccupancy(section, home);
  await assert.rejects(clear());
  for (patch of [{request_id: 'wrong'}, {section_id: 'lobby'}, {home_id: 'south'}, {requested_count: 1}, {status: 'applied'}]) {
    await assert.rejects(clear(), /confirm.*correction/);
  }
  assert.equal(new Set(keys).size, 1);
  patch = {};
  await clear('lobby');
  await clear('study', 'south');
  assert.equal(new Set(keys).size, 3);
  assert.equal((await clear()).requestId, keys[0]);
  assert.notEqual((await clear()).requestId, keys[0], 'a later intentional correction needs a new receipt');
  assert.doesNotMatch(JSON.stringify(await sessions().load(endpoint)), /study|lobby/);
});

test('a lost correction receipt is retryable only for the same reviewed world and count', async context => {
  const keys: string[] = [];
  const {client} = await fixture(context, async (_url, init) => {
    const id = new Headers(init?.headers).get('idempotency-key');
    assert.ok(id);
    keys.push(id);
    if (keys.length < 4) throw new TypeError('fetch failed');
    return Response.json({home_id:'north', section_id:'study', request_id:id, requested_count:0, status:'queued'});
  });
  const clear = (worldRevision: number, count: number) => client().clearOccupancy('study', 'north', {worldRevision, count});
  await assert.rejects(clear(3, 2));
  await assert.rejects(clear(4, 2));
  await assert.rejects(clear(3, 3));
  assert.equal(new Set(keys).size, 3);
  assert.equal((await clear(3, 2)).requestId, keys[0]);
});

test('a full controller queue releases only the definitively refused retry key', async context => {
  const keys: string[] = [];
  const {client} = await fixture(context, async (_url, init) => {
    const id = new Headers(init?.headers).get('idempotency-key');
    assert.ok(id);
    keys.push(id);
    if (keys.length === 1) throw new TypeError('fetch failed');
    if (keys.length === 2) return Response.json({error: {code: 'corrections_pending', message: 'Queue is full.'}},
      {status: 409});
    return Response.json({home_id:'north', section_id:'study', request_id:id, requested_count:0, status:'queued'});
  });
  const clear = (count: number) => client().clearOccupancy('study', 'north', {worldRevision: 4, count});
  await assert.rejects(clear(1));
  await assert.rejects(clear(2), /Queue is full/);
  assert.equal((await clear(1)).requestId, keys[0]);
  assert.notEqual((await clear(2)).requestId, keys[1]);
});

test('reviewed clears and exact corrections share a section but only retry the same requested count', async context => {
  const keys: string[] = [];
  let reply: number | undefined;
  const {client, sessions} = await fixture(context, async (_url, init) => {
    const id = new Headers(init?.headers).get('idempotency-key');
    assert.ok(id);
    keys.push(id);
    if (reply === undefined) throw new TypeError('fetch failed');
    return Response.json({home_id:'north', section_id:'study', request_id:id, requested_count:reply, status:'queued'});
  });
  const review = {worldRevision: 3, count: 2};
  const change = (count: number) => client().reconcileOccupancy('study', count, 'north', review);
  for (const count of [-1, 1.5, NaN, Infinity, 10_001]) await assert.rejects(change(count), /whole number/);
  assert.deepEqual(keys, []);
  await assert.rejects(client().clearOccupancy('entry', 'north', review));
  await assert.rejects(client().clearOccupancy('study', 'north', review));
  await assert.rejects(change(0));
  assert.equal(keys[1], keys[2]);
  await assert.rejects(change(3));
  await assert.rejects(change(4));
  assert.equal(new Set(keys).size, 4);
  reply = 3;
  await assert.rejects(change(4), /confirm.*correction/);
  assert.equal(keys[5], keys[4]);
  reply = 4;
  assert.equal((await change(4)).requestId, keys[4]);
  assert.deepEqual(Object.values((await sessions().load(endpoint)).pendingCountReviews ?? {}), [keys[0]]);
  reply = 0;
  assert.notEqual((await change(0)).requestId, keys[1]);
});

test('a count reversal after two lost replies is a new decision, even after restarting', async context => {
  const keys: string[] = [];
  const {client, sessions} = await fixture(context, async (_url, init) => {
    const key = new Headers(init?.headers).get('idempotency-key');
    assert.ok(key);
    keys.push(key);
    if (keys.length < 4) throw new TypeError('reply lost');
    return Response.json({home_id:'north', section_id:'study', request_id:key, requested_count:3, status:'queued'});
  });
  const change = (count: number) => client().reconcileOccupancy('study', count, 'north',
    {worldRevision: 3, count: 2, edgeId:'writer'});
  await assert.rejects(change(3));
  await assert.rejects(change(0));
  await assert.rejects(change(0));
  const last = await change(3);
  assert.equal(keys[1], keys[2]);
  assert.notEqual(last.requestId, keys[0]);
  assert.equal(new Set(keys).size, 3);
  assert.deepEqual((await sessions().load(endpoint)).pendingCountReviews, {});
});

test('a new writer cannot replay a correction that belonged to the old controller', async context => {
  const keys: string[] = [];
  const {client, sessions} = await fixture(context, async (_url, init) => {
    const key = new Headers(init?.headers).get('idempotency-key');
    assert.ok(key);
    keys.push(key);
    throw new TypeError('reply lost');
  });
  for (const edgeId of ['first-writer','second-writer','second-writer']) {
    await assert.rejects(client().reconcileOccupancy('study', 3, 'north', {worldRevision: 3, count: 2, edgeId}));
  }
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[1], keys[2]);
  assert.doesNotMatch(JSON.stringify(await sessions().load(endpoint)), /north|study|writer/);
});

test('a queued correction from an earlier login cannot publish its receipt to a new session', async context => {
  for (const change of ['login', 'server', 'sign-out']) {
    const {client, sessions} = await fixture(context, async (_url, init) => {
      const key = new Headers(init?.headers).get('idempotency-key');
      assert.ok(key);
      const response = Response.json({home_id:'north', section_id:'study', request_id:key, requested_count:0, status:'queued'});
      if (change === 'sign-out') await sessions().clear(endpoint);
      else await sessions().update(endpoint, current => change === 'server'
        ? {...current, endpoint: 'https://replacement.test'} : {...current, authGeneration: 'second-account'});
      return response;
    });
    await assert.rejects(client().clearOccupancy('study', 'north', {worldRevision: 3, count: 2}), {
      code: 'session_changed', message: 'The session changed while the request was pending.',
    });
    const saved = await sessions().load(endpoint);
    if (change === 'sign-out') assert.equal(saved.tokens, undefined);
    else {
      assert.equal(saved.endpoint, change === 'server' ? 'https://replacement.test' : endpoint);
      assert.equal(saved.authGeneration, change === 'login' ? 'second-account' : 'first-account');
      assert.equal(Object.keys(saved.pendingCountReviews ?? {}).length, 1);
    }
  }
});

test('a late correction receipt preserves newer unresolved counts in the same section', async context => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const keys: string[] = [];
  const {client, sessions} = await fixture(context, async (_url, init) => {
    const id = new Headers(init?.headers).get('idempotency-key');
    assert.ok(id);
    keys.push(id);
    if (keys.length === 1) { started.resolve(); await resume.promise; }
    else if (keys.length === 2) throw new TypeError('fetch failed');
    return Response.json({home_id: 'north', section_id: 'study', request_id: id, requested_count: 0, status: 'queued'});
  });
  const clear = (count: number) => client().clearOccupancy('study', 'north', {worldRevision: 7, count});
  const first = clear(1);
  await started.promise;
  try { await assert.rejects(clear(2)); }
  finally { resume.resolve(); }
  assert.equal((await first).requestId, keys[0]);
  const pending = await sessions().load(endpoint);
  assert.equal(pending.pendingMutations, undefined, 'older clients must still be able to open the session');
  assert.deepEqual(Object.values(pending.pendingCountReviews ?? {}), [keys[1]]);
  assert.doesNotMatch(JSON.stringify(pending), /study|north/);
  assert.equal((await clear(2)).requestId, keys[1]);
});

test('desktop invitations select a role, validate the exact deadline and clear an expired retry', async t => {
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const requests: {key: string; role: string}[] = [];
  let expired = false;
  const {workspace, sessions} = await fixture(t, async (url, init) => {
    assert.equal(new URL(String(url)).pathname, '/api/v2/households/family/invitations');
    const key = new Headers(init?.headers).get('idempotency-key');
    assert.ok(key);
    const {role, email} = JSON.parse(String(init?.body));
    requests.push({key, role});
    return Response.json({household_id:'family', invitation_id:'offer', invitation_code:'private-offer',
      email, role, expires_at: expired ? new Date(0).toISOString() : until}, {status: 201});
  });
  for (const role of ['Viewer', 'Manager', 'Owner']) {
    const page = await workspace.request(role === 'Owner' ? 'inviteOwner' : 'inviteMember', '', 'family',
      {email:'person@test.invalid', role});
    assert.equal(page.expiresAtMs, Date.parse(until));
    assert.equal(page.invitationFor, 'family');
    assert.match(page.description ?? '', /private-offer/);
    assert.equal(requests.at(-1)?.role, role.toLowerCase());
  }
  await assert.rejects(workspace.request('inviteMember', '', 'family', {email:'other@test.invalid', role:'Owner'}), /role/i);
  expired = true;
  const invite = () => workspace.request('inviteMember', '', 'family', {email:'person@test.invalid', role:'Viewer'});
  const gone = await invite();
  assert.doesNotMatch(JSON.stringify(gone), /private-offer/);
  assert.match(gone.title, /expired/i);
  expired = false;
  await invite();
  assert.equal(new Set(requests.map(item => item.key)).size, 5);
  assert.doesNotMatch(JSON.stringify(await sessions().load(endpoint)), /private-offer|person@test/);
});

test('desktop rosters bind each withdrawal or member removal to a current review and household', async t => {
  const actions: string[] = [];
  let version = 0;
  const {workspace} = await fixture(t, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/access')) return Response.json({household_id:'family', name:'Same name',
      review:'review-' + ++version, members:[
        {user_id:'owner', email:'owner@test.invalid', role:'owner'},
        {user_id:'guest', email:'guest@test.invalid', role:'manager'},
      ], invitations:[{invitation_id:'pending', email:'guest@test.invalid', role:'owner',
        expires_at:new Date(Date.now() + 60_000).toISOString(), invitation_code:'never-show'}]});
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), {review:'review-' + version});
    assert.ok(new Headers(init?.headers).get('idempotency-key'));
    actions.push(path);
    return path.endsWith('/withdraw')
      ? Response.json({household_id:'family', invitation_id:'pending', withdrawn:true})
      : Response.json({household_id:'family', user_id:'guest', removed:true});
  });
  const directory = () => workspace.request('householdAccess', '', 'family', {});
  const first = await directory();
  assert.doesNotMatch(JSON.stringify(first), /never-show/);
  assert.equal(first.rows?.filter(row => row.actions?.some(a => a.key === 'removeMember')).length, 1);
  const stale = first.rows?.flatMap(row => row.actions ?? []).find(a => a.key === 'removeMember');
  assert.ok(stale?.target && stale.confirm);
  assert.match(stale.confirm, /guest@test\.invalid/);
  assert.match(stale.confirm, /owner invitation/i);
  assert.match(stale.confirm, /every property/i);
  assert.match(stale.confirm, /expires/i);
  assert.match(stale.confirm, /phone/i);
  const second = await directory();
  await assert.rejects(workspace.request('removeMember', '', stale.target, {}), /review/i);
  const cancel = second.rows?.flatMap(row => row.actions ?? []).find(a => a.key === 'withdrawInvitation');
  assert.ok(cancel?.target && cancel.confirm);
  assert.match(cancel.confirm, /expires/i);
  assert.match(cancel.confirm, /membership.*unchanged/i);
  const withdrawn = await workspace.request('withdrawInvitation', '', cancel.target, {});
  assert.match(withdrawn.title, /withdrawn/);
  const remove = (await directory()).rows?.flatMap(row => row.actions ?? []).find(a => a.key === 'removeMember');
  assert.ok(remove?.target);
  const removed = await workspace.request('removeMember', '', remove.target, {});
  assert.match(removed.title, /removed/);
  assert.match(removed.description ?? '', /phone/i);
  assert.deepEqual(actions, ['/api/v2/households/family/invitations/pending/withdraw',
    '/api/v2/households/family/members/guest/remove']);
});

for (const operation of ['invite', 'accept']) {
  test(operation + ' retries preserve a protected identity only for the same account and reviewed input', async context => {
    const keys: string[] = [];
    let lost = true;
    const {client, sessions} = await fixture(context, async (url, init) => {
      if (String(url).endsWith('/auth/device/token')) return Response.json({
        access_token: 'replacement', refresh_token: 'replacement-refresh',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z',
      });
      const id = new Headers(init?.headers).get('idempotency-key');
      assert.ok(id);
      keys.push(id);
      if (lost) throw new TypeError('fetch failed');
      return Response.json({household_id: 'household', invitation_code: 'one-time-token', role: 'owner',
        invitation_id: 'offer', expires_at: '2099-01-01T00:00:00Z',
        email: 'recipient@test.invalid'});
    });
    const submit = (recipient = 'recipient', household = 'household') => operation === 'invite'
      ? client().inviteMember(household, recipient + '@test.invalid', 'owner')
      : client().acceptInvitation(recipient + '-private-code');
    await assert.rejects(submit());
    await assert.rejects(submit('other'));
    if (operation === 'invite') await assert.rejects(submit('recipient', 'another-household'));
    assert.equal(new Set(keys).size, keys.length);
    assert.doesNotMatch(JSON.stringify(await sessions().load(endpoint)), /recipient|private-code|household/);
    lost = false;
    await submit();
    assert.equal(keys.at(-1), keys[0], 'retry after a restart');
    lost = true;
    await assert.rejects(submit());
    assert.notEqual(keys.at(-1), keys[0], 'new intentional request');
    await client().pollDeviceLogin({deviceCode: 'device', userCode: 'user', verificationUri: endpoint,
      interval: 1, expiresIn: 30});
    lost = false;
    await submit();
    assert.notEqual(keys.at(-1), keys.at(-2), 'replacement account cannot adopt the prior request');
  });
}

test('a replaced session cannot publish an earlier account’s delayed invitation receipt', async context => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const {client, sessions} = await fixture(context, async () => {
    started.resolve();
    await resume.promise;
    return Response.json({household_id: 'family', invitation_id: 'offer', expires_at: '2099-01-01T00:00:00Z',
      invitation_code: 'private', role: 'owner', email: 'owner@test.invalid'});
  });
  const result = assert.rejects(client().inviteMember('family', 'owner@test.invalid', 'owner'), /session changed/);
  await started.promise;
  await sessions().update(endpoint, current => ({...current, authGeneration: 'other-account'}));
  resume.resolve();
  await result;
});

async function openProperty(context: TestContext, zones: {id: string; name: string}[] = [], studioStream?: () => RuntimeSnapshot | undefined) {
  const home = {id: 'north', role: 'owner', configRevision: 7, worldRevision: 3, eventSequence: 9, name: 'Studio',
    appliedLifecycle: 'active', appliedConfigRevision: 7};
  const section = {homeId: home.id, sectionId:'patio-1', name:'Back patio', count:2, confidence:'uncertain', kind:'outdoor_property'};
  const history: unknown[] = [];
  const corrections: {path: string; body: unknown}[] = [];
  const activations: unknown[] = [];
  const readiness = {home_id: home.id, world_revision: 3, config_revision: 7, active_lease: true,
    can_activate: false, blockers: ['eye_calibration_required', 'authored_fixture_missing'], affected: [
      {code: 'eye_calibration_required', kind: 'camera', id: 'wall'},
      {code: 'eye_calibration_required', kind: 'camera', id: 'removed'},
      {code: 'authored_fixture_missing', kind: 'model_fixture', id: 'lamp'},
    ]};
  const light = {id: 'lamp', homeId: home.id, entityId:'light.desk', displayName: 'Desk lamp', overrideMode:'external_override', zoneIds: ['zone'], managed: true};
  const camera = {id: 'wall', homeId: home.id, name: 'Wall', cloudInferenceEnabled: false, calibrated:true, eyeCalibrated:null,
    healthIssue: '', state: 'online', cloudInferenceActive: false, lastHealthAt: '2026-12-10T10:00:00Z',
    sourceKind: 'onvif', profile: 'T', inferenceFps: 5};
  const lightCommands: {path: string; body: unknown}[] = [];
  const revisions: number[] = [];
  const calibrations: unknown[] = [];
  let offline = false;
  let denied = '';
  let pending: (() => Promise<void>) | undefined;
  let lockOnCorrection = false;
  const {workspace, lock, sessions} = await fixture(context, async (url, init) => {
    if (offline) throw new TypeError('fetch failed');
    if (denied) return Response.json({error: {code: denied}}, {status: denied === 'forbidden' ? 403 : 404});
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/homes')) return Response.json({homes: [home]});
    if (path.endsWith('/homes/north')) return Response.json(home);
    if (path.endsWith('/readiness')) {
      assert.equal(init?.method ?? 'GET', 'GET');
      return Response.json(readiness);
    }
    if (path.endsWith('/runtime') && pending) await pending();
    if (path.endsWith('/runtime')) return Response.json({homeId: home.id, home, configRevision: home.configRevision,
      worldRevision: home.worldRevision, eventSequence: home.eventSequence,
      edge: {id: 'controller', homeId: home.id, state: 'online'}, lights: [light], cameras: [camera], zones, occupancy: [section],
      occupancy_corrections: history});
    if (path.endsWith('/cameras')) return Response.json({cameras: [camera]});
    if (path.endsWith('/lights')) return Response.json({lights: [light]});
    if (path.endsWith('/occupancy')) return Response.json({sections: [section]});
    if (path.endsWith('/clear') || path.endsWith('/reconcile')) {
      const body: unknown = JSON.parse(String(init?.body));
      corrections.push({path, body});
      if (lockOnCorrection) lock();
      return Response.json({home_id: home.id, section_id: section.sectionId, requested_count: 0,
        ...(body && typeof body === 'object' && 'count' in body ? {requested_count: body.count, correction_id: 'e'.repeat(43)} : {}),
        request_id: new Headers(init?.headers).get('idempotency-key'), status: 'queued'});
    }
    const body: unknown = JSON.parse(String(init?.body));
    if (path.endsWith('/lifecycle')) {
      activations.push(body);
      return Response.json(home);
    }
    assert.ok(body && typeof body === 'object' &&
      'expected_config_revision' in body && typeof body.expected_config_revision === 'number');
    revisions.push(body.expected_config_revision);
    if (path.endsWith('/calibrate')) {
      calibrations.push(body);
      return Response.json({...camera, calibrationStatus:'queued'});
    }
    if (path.endsWith('/cloud-inference')) {
      assert.ok('enabled' in body && typeof body.enabled === 'boolean');
      camera.cloudInferenceEnabled = body.enabled;
      home.configRevision++;
      return Response.json(camera);
    }
    lightCommands.push({path, body});
    if (path.endsWith('/retire')) return Response.json({home_id:home.id, light_id:light.id, entity_id:light.entityId,
      retired:true, config_revision:home.configRevision + 1});
    if (path.endsWith('/lights/resume-all')) return Response.json({home_id:home.id, resumed:1});
    if (path.endsWith('/wall-switch')) {
      assert.ok('return_to_auto' in body);
      return Response.json({...light, wallSwitchReturn: body.return_to_auto});
    }
    assert.match(path, /\/lights\/lamp\/(set|resume-auto|hold)$/);
    assert.ok('expected_override_mode' in body && body.expected_override_mode === 'external_override');
    return Response.json({...light, overrideMode: 'mode' in body ? body.mode : 'auto',
      ...(path.endsWith('/hold') && {overrideId: 'accepted', overrideUntil: 1_800_000_000_000})});
  }, studioStream);
  await workspace.request('start', '', '', {});
  await workspace.request('select', '', home.id, {});
  const request = (key: string, target = '', fields = {}) => workspace.request(key, home.id, target, fields);
  return {home, section, camera, light, history, corrections, activations, readiness, workspace, request, revisions, calibrations, sessions, lightCommands,
    disconnect: () => { offline = true; },
    lockAfterCorrection: () => { lockOnCorrection = true; },
    rejectAccess: (code: string) => { denied = code; },
    delay: (pause: () => Promise<void>) => { pending = pause; }};
}

test('retiring a selection binds confirmed Shadow, ownership, controller and the reviewed entity', async t => {
  const {home, light, request, lightCommands, workspace} = await openProperty(t);
  const review = async () => (await request('fixture', 'lamp')).actions?.find(a => a.key === 'retireLight');
  const retire = (target: string) => request('retireLight', target, {reviewedRevision: '7'});
  assert.equal(await review(), undefined);
  Object.assign(home, {lifecycle: 'shadow', appliedLifecycle: 'shadow', lifecycleStatus: 'applied'});
  light.managed = false;
  light.zoneIds = [];
  assert.equal(await review(), undefined, 'a wall switch still has control');
  light.overrideMode = 'auto';
  home.role = 'manager';
  assert.equal(await review(), undefined);
  home.role = 'owner';
  const first = await review();
  assert.ok(first?.target);
  assert.match(first.confirm ?? '', /light\.desk.*Home Assistant/);
  light.entityId = 'light.other';
  await assert.rejects(retire(first.target), /review/i);
  light.entityId = 'light.desk';
  const second = await review();
  assert.ok(second?.target);
  home.worldRevision++;
  await assert.rejects(retire(second.target), /review/i);
  home.worldRevision--;
  const next = await review();
  assert.ok(next?.target);
  assert.equal(lightCommands.length, 0);
  await assert.rejects(retire(first.target), /review/i);
  const result = await retire(next.target);
  assert.match(result.title, /retired/i);
  assert.match(result.description ?? '', /sync/i);
  assert.deepEqual(lightCommands, [{path: '/api/v2/homes/north/lights/lamp/retire', body: {
    expected_config_revision: 7, expected_world_revision: 3, expected_edge_id: 'controller', expected_entity_id: 'light.desk',
  }}]);
  assert.equal(workspace.lastSnapshot?.configRevision, 7, 'receipt is not a new controller report');
  await assert.rejects(retire(next.target), /review/i);
});

test('a different retirement receipt leaves the original protected retry intact', async t => {
  const keys: string[] = [];
  const {client} = await fixture(t, async (url, init) => {
    assert.match(String(url), /\/north\/lights\/lamp\/retire$/);
    const key = new Headers(init?.headers).get('idempotency-key');
    assert.ok(key);
    keys.push(key);
    return Response.json({home_id:'north', light_id:'lamp', entity_id: keys.length > 1 ? 'light.desk' : 'light.other',
      retired:true, config_revision:8});
  });
  const send = () => client().retireLight('lamp', 'north', {expectedEdgeId:'controller', expectedEntityId:'light.desk',
    expectedConfigRevision:7, expectedWorldRevision:3});
  await assert.rejects(send(), /selection was retired/);
  await send();
  assert.equal(keys[0], keys[1]);
  await send();
  assert.notEqual(keys[2], keys[0]);
});

test('desktop occupancy shows the latest result for this section and layout without changing its count', async t => {
  const {request, history, workspace} = await openProperty(t);
  const correction = {section_id:'patio-1', requested_count:4, world_revision:3};
  history.push({...correction, correction_id:'a'.repeat(43), status:'applied'},
    {...correction, correction_id:'b'.repeat(43), status:'rejected'},
    {...correction, correction_id:'c'.repeat(43), status:'queued', world_revision:2},
    {...correction, correction_id:'d'.repeat(43), status:'queued', section_id:'patio-2'});
  const detail = (await request('occupancy')).rows?.[0]?.detail ?? '';
  assert.match(detail, /2 people/);
  assert.match(detail, /rejected.*4/);
  assert.doesNotMatch(detail, /applied|queued/);
  const receipt = await request('reconcile', 'patio-1',
    {reviewedRevision:'7', reviewedWorldRevision:'3', reviewedCount:'2', count:'5'});
  assert.equal(receipt.correction?.correctionId, 'e'.repeat(43));
  assert.equal(workspace.lastSnapshot?.occupancy[0]?.count, 2);
  history.push({...correction, correction_id:'bad', status:'applied'});
  await assert.rejects(request('occupancy'), /Invalid occupancy correction/);
});

test('live fixture links resolve by ID for both operators and viewers and never select a fallback', async context => {
  const {request, home} = await openProperty(context);
  for (const role of ['owner', 'viewer']) {
    home.role = role;
    await request('overview');
    const fixture = await request('lights', 'lamp');
    assert.deepEqual(fixture.rows?.map(row => [row.id, row.title]), [['lamp', 'Desk lamp']]);
    assert.equal(fixture.rows?.[0]?.overrideMode, 'external_override');
    assert.deepEqual(fixture.rows?.[0]?.actions?.map(action => action.key), role === 'owner' ? ['fixture'] : []);
    const removed = await request('lights', 'removed');
    assert.deepEqual(removed.rows, []);
    assert.match(removed.description ?? '', /no longer available/);
  }
});

test('Cameras explains the last controller report without guessing a backend or echoing untrusted diagnostics', async context => {
  const {request, home, camera} = await openProperty(context);
  home.role = 'viewer';
  camera.state = 'degraded';
  camera.healthIssue = 'inference_failed';
  const details = async () => (await request('cameras')).rows?.[0]?.detail ?? '';
  const failure = await details();
  assert.match(failure, /Local inference failed/);
  assert.match(failure, /Check the RTMO model/);
  assert.ok(failure.includes(new Date('2026-12-10T10:00:00Z').toLocaleString()));
  assert.doesNotMatch(failure, /Processing local/);
  camera.healthIssue = 'private source URL';
  assert.doesNotMatch(await details(), /private source|RTMO model/);
  camera.healthIssue = 'inference_failed';
  camera.state = 'online';
  assert.doesNotMatch(await details(), /Local inference failed/);
});

test('Cameras reads the current review revision and role after each cloud consent change', async context => {
  const {request, home, revisions} = await openProperty(context);
  for (const key of ['cloud-on', 'cloud-off']) {
    const page = await request('cameras');
    assert.equal(page.revision, home.configRevision);
    assert.match(page.rows?.[0]?.detail ?? '', /eye height unconfirmed/);
    const actions = page.rows?.[0]?.actions;
    assert.match(actions?.find(action => action.key === key)?.confirm ?? '', /Wall \(wall\)/);
    assert.match(actions?.find(action => action.key === 'remove')?.confirm ?? '', /Wall \(wall\)/);
    await request(key, 'wall', {reviewedRevision: String(page.revision)});
  }
  assert.deepEqual(revisions, [7, 8]);
  home.role = 'viewer';
  const viewer = await request('cameras');
  assert.equal(viewer.revision, 9);
  assert.deepEqual(viewer.rows?.[0]?.actions, []);
  assert.deepEqual(viewer.actions, []);
});

test('calibration rejects incomplete observations before submission and preserves the reviewed request', async context => {
  const {request, calibrations} = await openProperty(context);
  const points = '0 0 0 0\n640 0 1 0\n0 640 0 1\n640 640 1 1 2';
  const fields = {points, floor:'2', forward:'0, 0, 1', policy:'in_view', reviewedRevision:'7'};
  await assert.rejects(request('calibrate', 'wall', {...fields, points: points + '\n10 20'}), /Marker 5/);
  await assert.rejects(request('calibrate', 'wall', {...fields, forward:'0 0 0'}), /nonzero/);
  assert.deepEqual(calibrations, []);
  const reply = await request('calibrate', 'wall', fields);
  assert.match(reply.description ?? '', /queued/);
  assert.deepEqual(calibrations, [{
    correspondences: [
      {image_x:0, image_y:0, world_x:0, world_z:0}, {image_x:640, image_y:0, world_x:1, world_z:0},
      {image_x:0, image_y:640, world_x:0, world_z:1}, {image_x:640, image_y:640, world_x:1, world_z:1, world_y:2},
    ],
    floor_y:2, forward_world:[0, 0, 1], image_space:'rtmo_640', sight_policy:'in_view', expected_config_revision:7,
  }]);
});

test('occupancy corrections identify the selected section by name and ID', async context => {
  const {request} = await openProperty(context);
  const page = await request('occupancy', 'patio-1');
  assert.match(page.rows?.[0]?.actions?.find(a => a.key === 'clear')?.confirm ?? '', /from 2 to zero.*Back patio \(patio-1\)/);
});

test('reviewed corrections can set an exact count without claiming a new observation', async context => {
  const {request, home, section, corrections, workspace} = await openProperty(context);
  home.role = 'manager';
  const page = await request('occupancy', 'patio-1');
  const set = page.rows?.[0]?.actions?.find(a => a.key === 'reconcile');
  assert.ok(set?.target && set.countReview);
  assert.deepEqual(set.countReview, {worldRevision: 3, count: 2});
  assert.match(set.confirm ?? '', /Back patio \(patio-1\).*2/);
  assert.equal(set.fields?.[0]?.initial, '2');
  const review = {reviewedRevision: '7', reviewedWorldRevision: '3', reviewedCount: '2'};
  const change = (count: string) => request('reconcile', 'patio-1', {...review, count});
  await assert.rejects(request('reconcile', 'patio-1', {count: '4'}), /Refresh Occupancy/);
  for (const bad of ['', ' ', '-1', '1e2', '2.5', '+3', '10,000', '10001', 'Infinity']) {
    await assert.rejects(change(bad), /whole number/);
  }
  assert.equal(corrections.length, 0);
  const result = await change(' 10000 ');
  assert.match(result.description ?? '', /Queued for the controller/);
  assert.match(result.description ?? '', /10000.*Back patio/);
  assert.equal(section.count, 2);
  assert.equal(workspace.lastSnapshot?.occupancy[0]?.count, 2);
  assert.deepEqual(corrections, [{path:'/api/v2/homes/north/occupancy/patio-1/reconcile',
    body:{count:10000, expected_world_revision:3, expected_count:2, expected_edge_id:'controller'}}]);
  await change('0');
  assert.equal(corrections[1]?.path, '/api/v2/homes/north/occupancy/patio-1/clear');
  section.count = 5;
  await assert.rejects(change('3'), /Refresh Occupancy/);
  section.count = 2;
  home.role = 'viewer';
  await assert.rejects(change('3'), /Refresh Occupancy/);
  assert.equal(corrections.length, 2);
});

test('a section must support inference before reviewing or sending a count correction', async context => {
  const {request, section, corrections} = await openProperty(context);
  const review = {reviewedRevision:'7', reviewedWorldRevision:'3', reviewedCount:'2', count:'4'};
  for (const coverage of ['covered', 'partial', 'blind']) {
    Object.assign(section, {coverage:'blind', inferredOccupancyEnabled:true});
    const ready = await request('occupancy');
    assert.deepEqual(ready.rows?.[0]?.actions?.map(item => item.key), ['clear','reconcile']);
    Object.assign(section, {coverage, inferredOccupancyEnabled:false});
    await assert.rejects(request('reconcile', section.sectionId, review), /Refresh Occupancy/);
    const readOnly = await request('occupancy');
    assert.deepEqual(readOnly.rows?.[0]?.actions, []);
    assert.match(readOnly.rows?.[0]?.detail ?? '', coverage === 'blind' ? /portal inference/ : /Only blind/);
    await assert.rejects(request('clear', section.sectionId, review), /Refresh Occupancy/);
  }
  assert.deepEqual(corrections, []);
});

test('a replacement login cannot send a previous operator’s reviewed correction', async context => {
  for (const duringRefresh of [false, true]) {
    const {request, delay, sessions, corrections, workspace} = await openProperty(context);
    await request('occupancy');
    const switchLogin = async () => {
      await sessions().update(endpoint, current => ({...current, authGeneration:'another-account'}));
    };
    if (duringRefresh) delay(switchLogin);
    else await switchLogin();
    await assert.rejects(request('reconcile', 'patio-1', {
      reviewedRevision:'7', reviewedWorldRevision:'3', reviewedCount:'2', count:'5',
    }), {code:'session_changed'});
    assert.deepEqual(corrections, []);
    assert.equal((await sessions().load(endpoint)).pendingCountReviews, undefined);
    await request('homes');
    await workspace.request('select', '', 'north', {});
    await request('occupancy');
    await request('reconcile', 'patio-1', {
      reviewedRevision:'7', reviewedWorldRevision:'3', reviewedCount:'2', count:'5',
    });
    assert.equal(corrections.length, 1);
  }
});

test('a failed local cleanup keeps the queued correction and a separate warning in the workspace', async context => {
  const {request, lockAfterCorrection, corrections} = await openProperty(context);
  await request('occupancy');
  lockAfterCorrection();
  const reply = await request('clear', 'patio-1', {reviewedRevision: '7', reviewedWorldRevision: '3', reviewedCount: '2'});
  assert.match(reply.description ?? '', /Queued for the controller · [a-f0-9-]{36}/);
  assert.match(reply.description ?? '', /count changes when the controller reports it/);
  assert.match(reply.description ?? '', /\n.*retry key/i);
  assert.doesNotMatch(reply.description ?? '', /Locked/);
  assert.equal(reply.actions?.[0]?.key, 'occupancy');
  assert.equal(corrections.length, 1);
});

test('an occupancy correction requires the reviewed count, property, world and permission through submission', async context => {
  const {request, section, home, corrections} = await openProperty(context);
  const review = async () => {
    const page = await request('occupancy');
    const action = page.rows?.[0]?.actions?.[0];
    assert.ok(action?.countReview && action.target);
    const fields = {reviewedRevision:String(page.revision), reviewedWorldRevision:String(action.countReview.worldRevision),
      reviewedCount:String(action.countReview.count)};
    return () => request('clear', action.target, fields);
  };
  let clear = await review();
  section.count++;
  await assert.rejects(clear(), /refresh occupancy/i);
  await assert.rejects(clear(), /refresh occupancy/i);
  clear = await review();
  home.worldRevision++;
  await assert.rejects(clear(), /refresh occupancy/i);
  clear = await review();
  section.sectionId = 'patio-2';
  await assert.rejects(clear(), /refresh occupancy/i);
  section.sectionId = 'patio-1';
  clear = await review();
  section.homeId = 'south';
  await assert.rejects(clear(), /refresh occupancy/i);
  section.homeId = home.id;
  clear = await review();
  home.role = 'viewer';
  await assert.rejects(clear(), /refresh occupancy/i);
  assert.deepEqual((await request('occupancy')).rows?.[0]?.actions, []);
  assert.equal(corrections.length, 0);
  home.role = 'manager';
  clear = await review();
  home.eventSequence++;
  assert.match((await clear()).description ?? '', /Queued for the controller/);
  assert.deepEqual(corrections, [{path:'/api/v2/homes/north/occupancy/patio-1/clear',
    body:{expected_world_revision:4, expected_count:3, expected_edge_id:'controller'}}]);
});

test('Studio checks the latest event even before a batched redraw reaches the activation or count dialog', async context => {
  let live: RuntimeSnapshot | undefined;
  const {request, workspace, corrections, activations, home} = await openProperty(context, [], () => live);
  home.appliedLifecycle = 'shadow';
  await request('occupancy');
  const initial = workspace.lastSnapshot;
  assert.ok(initial);
  const activate = () => request('active', '', {reviewedRevision:'7', reviewedWorldRevision:'3', reviewedEdgeId:'controller'});
  live = {...initial, worldRevision:4, eventSequence:10};
  await assert.rejects(activate(), /review/i);
  live = {...initial, home:{...initial.home, role:'manager'}};
  await assert.rejects(activate(), /review/i);
  live = {...initial, edge:{...initial.edge, id:'other'}};
  await assert.rejects(activate(), /review/i);
  live = {...initial, eventSequence:10, occupancy:initial.occupancy.map(s => ({...s, count:5}))};
  const counts = {reviewedRevision:'7', reviewedWorldRevision:'3', reviewedCount:'2'};
  await assert.rejects(request('clear', 'patio-1', counts), /refresh occupancy/i);
  assert.equal(corrections.length, 0);
  assert.equal(activations.length, 0);
  await activate();
  assert.deepEqual(activations, [{lifecycle:'active', expected_config_revision:7, expected_world_revision:3}]);
  live = initial;
  for (const invalid of [{}, {...counts, reviewedCount:'5'}, {...counts, reviewedWorldRevision:'4'}]) {
    await assert.rejects(request('clear', 'patio-1', invalid), /refresh occupancy/i);
  }
  assert.equal(corrections.length, 0);
  await request('clear', 'patio-1', counts);
  assert.deepEqual(corrections[0]?.body, {expected_world_revision:3, expected_count:2, expected_edge_id:'controller'});
});

test('editor Overview binds confirmation to the controller and revisions shown to the Owner', async context => {
  const {request, activations, home} = await openProperty(context);
  const page = await request('overview');
  const activate = page.actions?.find(item => item.key === 'active');
  assert.ok(activate?.activationReview);
  assert.match(activate.confirm ?? '', /Studio.*world 3.*configuration 7/i);
  const fields = {reviewedRevision: String(page.revision), reviewedEdgeId: activate.activationReview.edgeId,
    reviewedWorldRevision: String(activate.activationReview.worldRevision)};
  await request('active', '', fields);
  assert.deepEqual(activations, [{lifecycle: 'active', expected_config_revision: 7, expected_world_revision: 3}]);
  home.worldRevision++;
  await request('overview');
  await assert.rejects(request('active', '', fields), /review activation/i);
  assert.equal(activations.length, 1);
});

test('editor readiness opens named current devices only and never sends an activation', async context => {
  const {request, home, readiness, activations} = await openProperty(context);
  home.role = 'manager';
  const overview = await request('overview');
  assert.ok(overview.actions?.some(item => item.key === 'readiness'));
  assert.ok(!overview.actions?.some(item => item.key === 'active'));
  const report = await request('readiness');
  assert.match(report.description ?? '', /world 3.*configuration 7/i);
  assert.match(report.rows?.[0]?.title ?? '', /eye height/i);
  assert.match(report.rows?.[0]?.detail ?? '', /Wall/);
  const actions = report.rows?.flatMap(row => row.actions ?? []);
  assert.deepEqual(actions?.map(item => [item.key, item.target]), [['cameras', 'wall']]);
  assert.match(report.rows?.[1]?.detail ?? '', /lamp/);
  assert.deepEqual((await request('cameras', actions?.[0]?.target)).rows?.map(row => row.id), ['wall']);
  readiness.world_revision++;
  await assert.rejects(request('readiness'), /changed/i);
  readiness.world_revision--;
  readiness.blockers = [];
  readiness.can_activate = true;
  assert.match((await request('readiness')).description ?? '', /No blockers.*controller/i);
  readiness.active_lease = false;
  assert.match((await request('readiness')).rows?.[0]?.title ?? '', /connect.*controller/i);
  home.role = 'viewer';
  assert.ok(!(await request('overview')).actions?.some(item => item.key === 'readiness'));
  await assert.rejects(request('readiness'), /Owner or Manager/i);
  assert.equal(activations.length, 0);
});

test('clients with no review keep the original lifecycle and correction requests', async context => {
  const {request, activations, corrections} = await openProperty(context);
  await request('active');
  await request('shadow');
  await request('clear', 'patio-1');
  assert.deepEqual(activations, [{lifecycle:'active', expected_config_revision:7},
    {lifecycle:'shadow', expected_config_revision:7}]);
  assert.deepEqual(corrections[0]?.body, {});
});

test('a delayed count check cannot send a correction after access is revoked', async context => {
  const {request, workspace, corrections, delay} = await openProperty(context);
  await request('occupancy');
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  delay(() => { started.resolve(); return resume.promise; });
  const result = assert.rejects(request('clear', 'patio-1', {
    reviewedRevision:'7', reviewedWorldRevision:'3', reviewedCount:'2',
  }), /no access/);
  await started.promise;
  workspace.accessLost(new ControlPlaneError(403, 'home_access_lost', 'You have no access.'));
  resume.resolve();
  await result;
  assert.equal(workspace.lastSnapshot, undefined);
  assert.deepEqual(corrections, []);
});

test('Bind authored camera retains the configuration reviewed on the Cameras page', async context => {
  const {request, home} = await openProperty(context);
  const page = await request('cameras');
  assert.ok(page.actions?.some(action => action.key === 'connect'));
  home.configRevision++;
  await assert.rejects(request('connect', '', {camera: 'wall', source: 'rtsp://camera.invalid/live',
    profile: 'manual', reviewedRevision: String(page.revision)}), {statusCode: 409, code: 'revision_conflict'});
});

test('fixture assignments show each zone in catalog order and preselect only linked IDs', async context => {
  const {request, home} = await openProperty(context, [
    {id: 'west', name: 'Hall'}, {id: 'zone', name: 'Hall'}, {id: 'east', name: 'Hall'},
  ]);
  const actions = (await request('fixture', 'lamp')).actions;
  assert.match(actions?.find(a => a.key === 'assign')?.confirm ?? '', /Desk lamp \(lamp\).*any selected zone/);
  assert.deepEqual(actions?.find(a => a.key === 'assign')?.fields?.map(f => [f.key, f.initial]), [
    ['zone/west', 'No'], ['zone/zone', 'Yes'], ['zone/east', 'No'], ['managed', 'Yes'],
  ]);
  home.role = 'viewer';
  assert.ok(!(await request('fixture', 'lamp')).actions?.some(a => a.key === 'assign'));
});

test('Studio and editor keep a linked zone selected while its reading is missing', async context => {
  for (const studioStream of [undefined, () => undefined]) {
    const zones = [{id:'east', name:'Office'}];
    const {request} = await openProperty(context, zones, studioStream);
    const review = async () => (await request('fixture', 'lamp')).actions?.find(a => a.key === 'assign');
    const missing = await review();
    assert.deepEqual(missing?.fields?.map(f => [f.key, f.label, f.initial]), [
      ['zone/east', 'Office · east', 'No'], ['zone/zone', 'No reading · zone', 'Yes'],
      ['managed', 'Enable management', 'Yes'],
    ]);
    assert.match(missing?.confirm ?? '', /published model/);
    zones.length = 0;
    assert.equal((await review())?.fields?.find(f => f.key === 'zone/zone')?.initial, 'Yes');
    zones.push({id:'zone', name:'Desk'});
    const restored = await review();
    assert.deepEqual(restored?.fields?.filter(f => f.kind === 'toggle').map(f => [f.label, f.initial]), [['Desk · zone', 'Yes']]);
    assert.doesNotMatch(restored?.confirm ?? '', /no reading/i);
  }
});

for (const recent of ['missing', 'unreachable']) {
  test('Studio keeps the property picker usable when the previous property is ' + recent, async context => {
    const calls: string[] = [];
    const north = {id:'north', name:'North', role:'owner', lifecycle:'shadow', configRevision:2};
    const {workspace, sessions} = await fixture(context, async url => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path.endsWith('/homes')) return Response.json({homes:[north,{...north,id:'other',name:'Other'}]});
      if (path.endsWith('/homes/north')) return Response.json(north);
      throw new TypeError('offline');
    }, () => undefined);
    await sessions().update(endpoint, current => ({...current, selectedHomeId:recent === 'missing' ? 'removed' : 'north'}));
    const page = await workspace.request('start', '', '', {});
    assert.equal(page.home, '');
    assert.equal(page.signedIn, true);
    assert.equal(page.title, 'Properties');
    assert.equal(workspace.lastSnapshot, undefined);
    assert.equal(page.rows?.find(row => row.title === 'Other')?.actions?.[0]?.target, 'other');
    if (recent === 'missing') assert.deepEqual(calls, ['/api/v2/homes']);
    else assert.match(page.description ?? '', /could not reopen/i);
  });
}

test('a light receipt must confirm the correct home, fixture, mode and type of hold', async context => {
  let reply: unknown;
  const {client} = await fixture(context, async () => Response.json(reply));
  const hold = {home_id:'north', id:'lamp', override_mode:'forced_on', override_id:'new', override_until:1_800_000_000_000};
  const force = () => client().setLight('lamp', 'forced_on', 'north', 7, 'auto', {returnToAuto:'15m'});
  for (const change of [{home_id:'other'}, {id:'other'}, {override_mode:'forced_off'}, {override_id:''},
      {override_until:undefined}, {override_until:'when_empty'}, {override_until:0}]) {
    reply = {...hold, ...change};
    await assert.rejects(force(), /verify.*light/i);
  }
  reply = hold;
  assert.equal((await force()).overrideId, 'new');
  await assert.rejects(client().setLight('lamp','forced_on','north',7), /verify.*light/i);
  await assert.rejects(client().setLight('lamp','forced_on','north',7,'auto',{returnToAuto:'when_empty'}), /verify.*light/i);
  await assert.rejects(client().resumeAuto('lamp','north',7), /verify.*light/i);
  await assert.rejects(client().setWallSwitchReturn('lamp','1h','north',7), /verify.*light/i);
  reply = {...hold, override_mode:'auto'};
  await assert.rejects(client().resumeAuto('lamp','north',7), /verify.*light/i);
  reply = {...hold, override_until:'when_empty'};
  assert.equal((await client().setLight('lamp','forced_on','north',7,'auto',{returnToAuto:'when_empty'})).overrideUntil, 'when_empty');
});

test('Studio only sends reviewed holds, future switch settings and the exact acknowledged bulk set', async context => {
  let live: RuntimeSnapshot | undefined;
  const {workspace, request, lightCommands} = await openProperty(context, [], () => live);
  const initial = workspace.lastSnapshot;
  const light = initial?.lights[0];
  assert.ok(initial && light);
  const lamp = {...light, overrideId:'first'};
  const review = {reviewedRevision:'7', reviewedEntityId:'light.desk', reviewedMode:'external_override',
    reviewedOverrideId:'first', reviewedManaged:'true', reviewedRole:'owner'};
  const overrides = [{id:lamp.id, mode:lamp.overrideMode, overrideId:'first'}];
  const bulk = {reviewedOverrides:JSON.stringify(overrides), reviewedRevision:'7', reviewedRole:'owner', reviewedEdgeId:'controller'};
  live = {...initial, lights:[{...lamp, overrideId:'replacement'}]};
  await assert.rejects(request('auto', lamp.id, review), /review the light/i);
  await assert.rejects(request('resumeAll', '', bulk), /review this property/i);
  live = {...initial, lights:[lamp]};
  await assert.rejects(request('resumeAll', '', {...bulk, reviewedOverrides:'broken'}), /review this property/i);
  await assert.rejects(request('on', lamp.id, {...review, returnToAuto:'forever'}), /choose when/i);
  assert.equal(lightCommands.length, 0);
  await request('on', lamp.id, {...review, returnToAuto:'1h'});
  await request('wallSwitch', lamp.id, {...review, returnToAuto:'Until rooms are empty'});
  await request('resumeAll', '', bulk);
  assert.deepEqual(lightCommands.map(c => [c.path.split('/').at(-1), c.body]), [
    ['hold', {mode:'forced_on', expected_config_revision:7, expected_override_mode:'external_override',
      expected_override_id:'first', return_to_auto:'1h'}],
    ['wall-switch', {expected_config_revision:7, return_to_auto:'when_empty'}],
    ['resume-all', {expected_config_revision:7, expected_edge_id:'controller',
      expected_overrides:[{id:lamp.id, mode:'external_override', override_id:'first'}]}],
  ]);
});

test('Studio checks the latest fixture before a batched redraw reaches an override review', async context => {
  let live: RuntimeSnapshot | undefined;
  const {workspace, request, revisions, home} = await openProperty(context, [], () => live);
  const initial = workspace.lastSnapshot;
  const fixture = initial?.lights[0];
  assert.ok(initial && fixture);
  const lamp = {...fixture, entityId:'light.desk'};
  const current = {...initial, lights:[lamp], eventSequence:initial.eventSequence + 1};
  const review = {reviewedRevision:'7', reviewedEntityId:'light.desk', reviewedMode:'external_override',
    reviewedManaged:'true', reviewedRole:'owner'};
  for (const command of ['on', 'off', 'auto']) {
    live = {...current, lights:[{...lamp, overrideMode:'forced_off'}]};
    await assert.rejects(request(command, 'lamp', review), /review the light/i);
  }
  const stale: (RuntimeSnapshot | undefined)[] = [undefined, {...current, homeId:'elsewhere'}, {...current, configRevision:8},
    {...current, home:{...current.home, role:'manager'}}, {...current, lights:[]},
    {...current, lights:[{...lamp, homeId:'elsewhere'}]}, {...current, lights:[{...lamp, id:'other'}]},
    {...current, lights:[{...lamp, entityId:'light.replacement'}]}, {...current, lights:[{...lamp, managed:false}]}];
  for (const changed of stale) {
    live = changed;
    await assert.rejects(request('on', 'lamp', review), /review the light/i);
  }
  live = current;
  await assert.rejects(request('off', 'lamp', {reviewedRevision:'7'}), /review the light/i);
  await assert.rejects(request('off', 'lamp', {...review, reviewedRole:'manager'}), /review the light/i);
  assert.deepEqual(revisions, []);
  // New feedback or an unrelated event can arrive without changing the reviewed controls.
  live = {...current, lights:[{...lamp, reportedState:'on'}]};
  for (const command of ['on', 'off', 'auto']) await request(command, 'lamp', review);
  assert.deepEqual(revisions, [7, 7, 7]);
  home.role = 'manager';
  await request('overview');
  live = {...current, home:{...current.home, role:'manager'}};
  await request('auto', 'lamp', {...review, reviewedRole:'manager'});
  assert.deepEqual(revisions, [7, 7, 7, 7]);
});

test('fixture controls require review, stay blocked through Local Shadow and return after sync', async context => {
  const {workspace, request, home, revisions} = await openProperty(context);
  const commands = ['on', 'off', 'auto'];
  const fixture = async () => (await request('fixture', 'lamp')).actions ?? [];
  const controls = await fixture();
  for (const key of commands) assert.match(controls.find(action => action.key === key)?.confirm ?? '', /Desk lamp/);
  assert.match(controls.find(action => action.key === 'on')?.confirm ?? '', /light\.desk · Currently external override.*until you resume Auto/s);
  assert.match(controls.find(action => action.key === 'auto')?.confirm ?? '', /releases the override/);
  workspace.recordLocalPause('north', 'controller', 8);
  home.configRevision = 8;
  assert.ok(!(await fixture()).some(action => commands.includes(action.key)));
  for (const key of commands) await assert.rejects(request(key, 'lamp'), /Shadow/);
  assert.deepEqual(revisions, []);
  home.appliedLifecycle = 'shadow';
  home.appliedConfigRevision = 8;
  const resumed = await fixture();
  for (const key of commands) {
    assert.ok(resumed.some(action => action.key === key));
    await request(key, 'lamp', {reviewedRevision: '8'});
  }
  assert.deepEqual(revisions, [8, 8, 8]);
  home.role = 'viewer';
  assert.deepEqual(await fixture(), []);
});

test('release review separates writer handoff from stopping local camera capture', async context => {
  const {request} = await openProperty(context);
  const review = (await request('edge')).actions?.find(item => item.key === 'release');
  assert.match(review?.confirm ?? '', /local camera capture.*stop the old controller service/is);
});

test('offline reads keep the last property available and sign-out explains the unconfirmed remote session', async context => {
  const {workspace, request, disconnect} = await openProperty(context);
  disconnect();
  await assert.rejects(request('homes'), /connection/);
  const attempt = {key: 'homes', home: 'north', target: ''};
  const read = workspace.failure('Offline', attempt);
  assert.equal(read.retry?.key, 'homes');
  assert.ok(!read.actions?.some(action => action.key === 'logout'));
  for (const key of ['off', 'clear', 'acceptInvite', 'revokePhone', 'logout']) {
    assert.equal(workspace.failure('Offline', {...attempt, key}).retry, undefined);
  }
  assert.equal(workspace.lastSnapshot?.homeId, 'north');
  await assert.rejects(request('logout'), /local.*server.*session/i);
  assert.equal(workspace.lastSnapshot, undefined);
  assert.equal(workspace.selected, undefined);
  assert.equal((await workspace.request('account', '', '', {})).signedIn, false);
});

test('a new device login cannot reuse the prior account’s local controller or selected property', async context => {
  const {client, sessions} = await fixture(context, async () => Response.json({
    access_token: 'replacement', refresh_token: 'replacement-refresh',
    access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z',
  }));
  await sessions().update(endpoint, current => ({...current, selectedHomeId: 'north',
    localEdges: {north: {endpoint: 'https://edge.test', token: 'first-account-secret'}}}));
  await client().pollDeviceLogin({deviceCode: 'device', userCode: 'user', verificationUri: endpoint,
    interval: 1, expiresIn: 30});
  const next = await sessions().load(endpoint);
  assert.equal(next.tokens?.accessToken, 'replacement');
  assert.equal(next.localEdges, undefined);
  assert.equal(next.selectedHomeId, undefined);
});

test('only a failed session refresh clears local sign-in, preserving a concurrent rotation', async context => {
  let rotate = true;
  const {client, sessions} = await fixture(context, async url => {
    if (!String(url).endsWith('/auth/refresh')) {
      return Response.json({error: {code: 'session_revoked'}}, {status: 401});
    }
    if (rotate) {
      await sessions().update(endpoint, session => {
        assert.ok(session.tokens);
        return {...session, tokens: {...session.tokens, refreshToken: 'rotated'}};
      });
    }
    return Response.json({error: {code: 'invalid_refresh_token'}}, {status: 401});
  });
  await assert.rejects(client().listHomes());
  assert.equal((await sessions().load(endpoint)).tokens?.refreshToken, 'rotated');
  rotate = false;
  await assert.rejects(client().listHomes(), /sign in again/i);
  assert.equal(await client().authenticated(), false);
});

for (const code of ['forbidden', 'home_not_found']) {
  test('a conclusive runtime denial closes only the active property for ' + code, async context => {
    const {workspace, request, rejectAccess} = await openProperty(context);
    rejectAccess(code);
    let failure;
    try {
      await request('overview');
    } catch (error) {
      failure = workspace.failure(error, {key: 'overview', home: 'north', target: ''});
    }
    assert.ok(failure);
    assert.equal(failure.home, '');
    assert.equal(failure.signedIn, true);
    assert.equal(workspace.lastSnapshot, undefined);
    assert.ok(failure.actions?.some(a => a.key === 'homes'));
    await assert.rejects(request('on', 'lamp'), /property changed/);
  });
}

test('household actions keep same-named properties and the reviewed creation target distinct', async context => {
  const dates = {created_at:'2026-01-02T00:00:00Z', expires_at:'2099-01-02T00:00:00Z'};
  const ids = ['family-a', 'family-b', 'family-c'];
  const households = ids.map((id, i) => ({
    id, name:'Family', role:i === 2 ? 'manager' : 'owner', outcome:i === 0 ? 'remove' : 'leave',
    properties:[{id:'north-' + i, name:'North', paired:i === 1}],
  }));
  const attempts: string[] = [];
  const {workspace} = await fixture(context, async (url, init) => {
    if (!String(url).endsWith('/homes')) return Response.json({
      id:'owner', email:'owner@example.test', ...dates, households, review:'summary',
      sessions:[{id:'current', client:'desktop', current:true, ...dates}],
    });
    if (init?.method !== 'POST') return Response.json({homes:[]});
    assert.deepEqual(JSON.parse(String(init.body)), {name:'Studio', household_id:'family-b'});
    const id = new Headers(init.headers).get('idempotency-key');
    assert.ok(id);
    attempts.push(id);
    if (attempts.length === 1) throw new TypeError('fetch failed');
    return Response.json({home_id:'studio', home:{id:'studio', name:'Studio', household_id:'family-b', role:'owner'}});
  });
  const start = await workspace.request('start', '', '', {});
  assert.ok(start.actions?.some(item => item.key === 'identity'));
  const identity = await workspace.request('identity', '', '', {});
  assert.deepEqual(identity.rows?.map(row => row.actions?.find(a => a.key === 'create')?.target),
    ['family-a','family-b',undefined]);
  assert.match(identity.rows?.[0]?.detail ?? '', /North.*north-0.*unpaired/);
  assert.match(identity.rows?.[1]?.detail ?? '', /North.*north-1.*paired/);
  assert.deepEqual(identity.rows?.[2]?.actions, []);
  const owner = identity.rows?.[1];
  const create = owner?.actions?.find(a => a.key === 'create');
  assert.ok(create?.target && create.confirm?.includes('family-b'));
  const ownerInvite = owner?.actions?.find(a => a.key === 'inviteOwner')?.confirm ?? '';
  assert.match(ownerInvite, /family-b/);
  assert.match(ownerInvite, /current and future properties/i);
  const memberInvite = owner?.actions?.find(a => a.key === 'inviteMember')?.confirm ?? '';
  assert.match(memberInvite, /family-b/);
  assert.match(memberInvite, /current and future properties/i);
  assert.match(memberInvite, /Viewer.*read/i);
  assert.match(memberInvite, /Manager.*control lights/i);
  assert.match(memberInvite, /existing members keep/i);
  assert.match(identity.actions?.find(a => a.key === 'acceptInvite')?.confirm ?? '', /current and future properties/i);
  assert.deepEqual(create.fields?.map(f => f.key), ['name']);
  const deletion = await workspace.request('reviewDeletion', '', '', {});
  const warning = deletion.actions?.find(a => a.key === 'deleteAccount')?.confirm ?? '';
  assert.match(warning, /family-a.*north-0/);
  assert.doesNotMatch(warning, /family-b|north-1/);
  await assert.rejects(workspace.request('create', '', create.target, {name:'Studio', household:'family-a'}), /household/i);
  assert.equal(attempts.length, 0);
  await assert.rejects(workspace.request('create', '', create.target, {name:'Studio'}));
  const created = await workspace.request('create', '', create.target, {name:'Studio'});
  assert.equal(created.home, 'studio');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1], 'a lost acknowledgement retries the original creation');
});

test('session review pins this sign-in, orders other sessions and distinguishes same-time sign-ins', async context => {
  const dates = {created_at:'2026-01-02T00:00:00Z', expires_at:'2099-01-02T00:00:00Z'};
  const sessions = [
    {id:'private-b', client:'mobile', current:false, ...dates},
    {id:'private-a', client:'mobile', current:false, ...dates},
    {id:'private-c', client:'desktop', current:true, ...dates},
    {id:'private-d', client:'browser', current:false, ...dates, created_at:'2026-02-03T00:00:00Z'},
  ];
  const {workspace} = await fixture(context, async url => Response.json(String(url).endsWith('/homes') ? {homes:[]} : {
    id:'owner', email:'owner@example.test', ...dates, households:[], sessions, review:'summary',
  }));
  await workspace.request('start', '', '', {});
  for (let i = 0; i < 2; i++) {
    const page = await workspace.request('sessions', '', '', {});
    assert.match(page.description ?? '', /3 other sessions/);
    assert.deepEqual(page.rows?.map(row => row.title),
      ['This device · desktop', 'browser', 'mobile · 1 of 2', 'mobile · 2 of 2']);
    assert.deepEqual(page.rows?.map(row => row.actions?.[0]?.target), [undefined,'private-d','private-a','private-b']);
    for (const row of page.rows ?? []) {
      if (row.actions?.[0]) assert.ok(row.actions[0].confirm?.includes(row.title));
      assert.doesNotMatch(row.title + row.detail + row.actions?.[0]?.confirm, /private-/);
    }
    sessions.reverse();
  }
});

test('pairing codes have a private local deadline and adding a light offers a separate next choice', async context => {
  const home = {id:'north', name:'Studio', role:'owner', configRevision:7, worldRevision:3, eventSequence:9};
  const edge = {homeId:home.id, id:'controller', state:'online'};
  const light = {id:'lamp', homeId:home.id, entityId:'light.desk', displayName:'New desk', managed:false,
    overrideMode:'auto', connected:false, reportedState:'unknown', desiredOn:false, zoneIds:[]};
  let until = '2099-01-02T00:00:00Z';
  let additions = 0;
  let candidateReads = 0;
  let generated = 0;
  const {workspace, sessions} = await fixture(context, async (input, init) => {
    const {origin,pathname} = new URL(String(input));
    if (pathname.endsWith('/homes')) return Response.json({homes:[home]});
    if (pathname.endsWith('/runtime')) return Response.json({homeId:home.id,home,edge,configRevision:home.configRevision,
      cameras:[],occupancy:[],lights:additions ? [light] : [],zones:[]});
    if (pathname.endsWith('/edge/pair') || pathname.endsWith('/mobile-pairings')) {
      ++generated;
      return Response.json({home,pairing_code:'ABCD-EFGH',expires_at:until,
        ...(origin === endpoint ? {} : {edge_fingerprint:'f'.repeat(64)})});
    }
    if (pathname.endsWith('/lights/candidates')) {
      ++candidateReads;
      return Response.json({lights:[{entityId:'light.desk',name:'Desk',reportedState:'unknown',
        selectionAttestation:{payload:'private-proof-' + candidateReads, signature:'private-signature'}}]});
    }
    if (pathname.endsWith('/lights') && init?.method === 'POST') {
      additions++;
      assert.deepEqual(JSON.parse(String(init.body)), {
        entity_id:'light.desk', display_name:'New desk', expected_config_revision:7, expected_edge_id:'controller',
        candidate_attestation:{payload:'private-proof-1', signature:'private-signature'},
      });
      return Response.json(light);
    }
    return Response.json(pathname.endsWith('/edge') ? edge : home);
  });
  await sessions().update(endpoint, session => ({...session,
    localEdges:{north:{endpoint:'https://edge.test',token:'local-administrator'}}}));
  await workspace.request('start', '', '', {});
  await workspace.request('select', '', home.id, {});
  const request = (key:string, target = '', fields = {}) => workspace.request(key, home.id, target, fields);
  for (const key of ['pair','phone']) {
    until = '2099-01-02T00:00:00Z';
    const open = await request(key);
    assert.equal(open.expiresAtMs, Date.parse(until));
    assert.match(open.description ?? '', /^ABCD-EFGH\n/);
    assert.equal(open.description?.includes('https://edge.test'), key === 'phone');
    for (until of ['invalid', '2000-01-01T00:00:00Z']) {
      const closed = await request(key);
      assert.doesNotMatch(JSON.stringify(closed), /ABCD-EFGH|Invalid Date/);
      assert.deepEqual(closed.actions?.map(item => item.key), ['edge']);
    }
  }
  assert.equal(generated, 6);
  const listing = await request('candidates');
  const add = listing.rows?.[0]?.actions?.[0];
  assert.ok(add);
  assert.match(add.confirm ?? '', /light\.desk/);
  assert.doesNotMatch(JSON.stringify(listing), /private-proof|private-signature|local-administrator/);
  const submit = (id = add.target) => request('add', id, {name:'New desk'});
  await assert.rejects(submit('light.other'), /review/i);
  edge.id = 'replacement';
  await assert.rejects(submit(), /review/i);
  edge.id = 'controller';
  ++home.configRevision;
  await assert.rejects(submit(), /review/i);
  --home.configRevision;
  home.role = 'manager';
  await assert.rejects(submit(), /review/i);
  home.role = 'owner';
  assert.equal(additions, 0);
  const result = await request('add', add.target, {name:'New desk'});
  assert.equal(additions, 1);
  assert.equal(candidateReads, 1);
  assert.match(result.description ?? '', /light\.desk/);
  assert.doesNotMatch(JSON.stringify(result), /private-proof|local-administrator/);
  assert.deepEqual(result.actions?.map(item => [item.key, item.target]), [
    ['fixture','lamp'], ['candidates',undefined], ['lights',undefined],
  ]);
  await assert.rejects(submit(), /review/i);
  const enrolled = (await request('candidates')).rows?.[0];
  assert.match(enrolled?.detail ?? '', /Already added.*New desk/i);
  assert.deepEqual(enrolled?.actions?.map(item => [item.key, item.target]), [['fixture','lamp']]);
  await assert.rejects(submit(), /review/i);
  assert.equal(additions, 1);
});

test('an Owner can inspect and revoke a paired phone only for the selected local controller', async context => {
  const active = {session_id: 'phone-a', device_fingerprint: '1'.repeat(64), active: true,
    created_at: '2026-01-01T00:00:00Z', expires_at: '2099-01-02T00:00:00Z'};
  const revoked = {...active, active: false, revoked_at: '2026-01-02T00:00:00Z'};
  const old = {...active, session_id: 'phone-b', expires_at: '2026-01-01T10:00:00Z', active: false};
  let home = {id: 'north', name: 'Studio', role: 'owner', configRevision: 7};
  const edge = {homeId: 'north', id: 'controller', state: 'online'};
  let localHome = home.id;
  let requests = 0;
  let removed = false;
  let mismatch = true;
  let showRelated = false;
  const {workspace, sessions} = await fixture(context, async (input, init) => {
    const {origin, pathname} = new URL(String(input));
    const authorization = new Headers(init?.headers).get('authorization');
    if (origin === endpoint) {
      assert.equal(authorization, 'Bearer test-access');
      if (pathname.endsWith('/homes')) return Response.json({homes: [home]});
      if (pathname.endsWith('/runtime')) return Response.json({homeId: home.id, home, edge,
        cameras: [], occupancy: [], lights: [], zones: []});
      return Response.json(pathname.endsWith('/edge') ? edge : home);
    }
    assert.equal(origin, 'https://edge.test');
    assert.equal(authorization, 'Bearer local-administrator');
    if (pathname.endsWith('/homes')) return Response.json({homes: [{id: localHome}]});
    requests++;
    if (init?.method === 'DELETE') {
      assert.equal(pathname, '/api/v2/homes/north/mobile-sessions/phone-a');
      removed = true;
      return Response.json(mismatch ? {...revoked, session_id: 'wrong'} : revoked);
    }
    assert.equal(pathname, '/api/v2/homes/north/mobile-sessions');
    return Response.json({sessions: showRelated ? [old, active, {...active, session_id:'phone-c'},
      {...active, session_id:'phone-d', device_fingerprint:'1'.repeat(12) + '2'.repeat(52)}] : [removed ? revoked : active, old]});
  });
  await sessions().update(endpoint, current => ({...current,
    localEdges: {north: {endpoint: 'https://edge.test', token: 'local-administrator'}}}));
  await workspace.request('start', '', '', {});
  await workspace.request('select', '', home.id, {});
  const request = (key: string, target = '') => workspace.request(key, home.id, target, {});
  assert.ok((await request('edge')).actions?.some(a => a.key === 'phones'));
  const page = await request('phones');
  assert.doesNotMatch(JSON.stringify(page), /local-administrator|test-access/);
  const revoke = page.rows?.[0]?.actions?.[0];
  assert.ok(revoke && revoke.confirm?.includes(active.device_fingerprint.slice(0, 12)));
  assert.equal(revoke.target, 'phone-a');
  assert.deepEqual(page.rows?.[1]?.actions, []);
  home = {...home, role: 'manager'};
  assert.ok(!(await request('edge')).actions?.some(a => a.key === 'phones'));
  await assert.rejects(request(revoke.key, revoke.target), /Owner/i);
  assert.equal(requests, 1);
  home = {...home, role: 'owner'};
  localHome = 'another-property';
  await assert.rejects(request(revoke.key, revoke.target), /assigned/);
  assert.equal(requests, 1);
  localHome = 'north';
  await assert.rejects(request(revoke.key, revoke.target), /confirm/);
  mismatch = false;
  const receipt = await request(revoke.key, revoke.target);
  assert.match(receipt.title, /revoked/i);
  const updated = await request('phones');
  assert.deepEqual(updated.rows?.[0]?.actions, []);
  assert.match(updated.rows?.[0]?.title ?? '', /Revoked/);
  assert.equal(requests, 4);
  showRelated = true;
  const several = await request('phones');
  assert.match(several.description ?? '', /3 active sessions · 2 device fingerprints/);
  assert.match(several.rows?.[0]?.detail ?? '', /2 active sessions for this fingerprint/);
  assert.match(several.rows?.[1]?.actions?.[0]?.confirm ?? '', /another active session/i);
  assert.match(several.rows?.[2]?.actions?.[0]?.confirm ?? '', /22222222/);
  assert.equal(several.rows?.[3]?.actions?.length, 0);
  assert.equal(requests, 5);
});

test('a late runtime reply cannot restore a revoked property or its Owner controls', async context => {
  const {workspace, request, delay} = await openProperty(context);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  delay(() => { started.resolve(); return resume.promise; });
  const result = assert.rejects(request('fixture', 'lamp'), /no access/);
  await started.promise;
  const page = workspace.accessLost(new ControlPlaneError(403, 'home_access_lost', 'You have no access.'));
  assert.equal(page?.home, '');
  resume.resolve();
  await result;
  assert.equal(workspace.selected, undefined);
  assert.equal(workspace.lastSnapshot, undefined);
  assert.equal(workspace.signedIn, true);
});

test('definite rejections release reservations and never persist invitation codes in session metadata', async context => {
  let calls = 0;
  const {client, sessions} = await fixture(context, async () => {
    calls++;
    return Response.json({error: {code: 'invalid_invitation', message: 'Invitation expired.'}}, {status: 401});
  });
  await assert.rejects(client().acceptInvitation('rejected-invitation'), /expired/);
  assert.equal(calls, 1);
  const saved = await sessions().load(endpoint);
  assert.deepEqual(saved.pendingMutations, {});
  assert.ok(saved.tokens);
  await assert.rejects(sessions().save({...saved,
    pendingMutations: {'rejected-invitation': 'malformed'}}), /invalid desktop session/);
  assert.deepEqual(await sessions().load(endpoint), saved);
});

test('a locked credential store cannot look like a successful local sign-out', async context => {
  let remote = 0;
  const {workspace, lock, sessions} = await fixture(context, async () => {
    remote++;
    return Response.json({logged_out: true});
  });
  await workspace.request('account', '', '', {});
  lock();
  await assert.rejects(workspace.request('logout', '', '', {}), /could not clear the saved sign-in/i);
  assert.equal(remote, 0);
  assert.ok((await sessions().load(endpoint)).tokens);
});

test('a rejected remote sign-out reports successful local cleanup without offering another reset', async context => {
  const {workspace, sessions} = await fixture(context, async () => new Response(null, {status: 503}));
  await workspace.request('account', '', '', {});
  let page;
  try { await workspace.request('logout', '', '', {}); }
  catch (error) { page = workspace.failure(error, {key: 'logout', home: '', target: ''}); }
  assert.ok(page);
  assert.equal(page.signedIn, false);
  assert.match(page.description ?? '', /Active sessions/);
  assert.deepEqual(page.actions?.map(action => action.key), ['account']);
  assert.equal((await sessions().load(endpoint)).tokens, undefined);
});

test('only a new review after a removed invitation can issue a replacement', async context => {
  const keys: (string | null)[] = [];
  const {client} = await fixture(context, async (_url, init) => {
    const key = new Headers(init?.headers).get('idempotency-key');
    keys.push(key);
    if (keys.length === 1) throw new TypeError('lost response');
    if (key === keys[0]) return Response.json({error: {code: 'invitation_removed'}}, {status: 410});
    return Response.json({household_id: 'household', invitation_id: 'offer', expires_at: '2099-01-01T00:00:00Z',
      invitation_code: 'replacement', role: 'owner', email: 'owner@test.invalid'});
  });
  const invite = () => client().inviteMember('household', 'owner@test.invalid', 'owner');
  await assert.rejects(invite(), /unconfirmed/);
  await assert.rejects(invite(), {code: 'invitation_removed'});
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal((await invite()).invitationCode, 'replacement');
  assert.notEqual(keys[2], keys[0]);
});

test('sign-out renews only the removed access after expiry and never republishes it', async context => {
  const requests: string[] = [];
  const {client, sessions} = await fixture(context, async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    const auth = new Headers(init?.headers).get('authorization');
    if (requests.length === 1) {
      assert.equal(auth, 'Bearer test-access');
      return Response.json({error: {code: 'unauthorized'}}, {status: 401});
    }
    if (path.endsWith('/auth/refresh')) {
      assert.equal(auth, null);
      assert.equal(init?.body, JSON.stringify({refresh_token: 'test-refresh'}));
      assert.equal((await sessions().load(endpoint)).tokens, undefined);
      // A different desktop process signs in before the old refresh completes.
      await sessions().save({endpoint, authGeneration: 'other', tokens: {
        accessToken: 'replacement', refreshToken: 'other-refresh',
        accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
      }});
      return Response.json({access_token: 'temporary', refresh_token: 'unused',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z'});
    }
    assert.equal(auth, 'Bearer temporary');
    return Response.json({logged_out: true});
  });
  await client().logout();
  assert.deepEqual(requests, ['/api/v2/auth/logout', '/api/v2/auth/refresh', '/api/v2/auth/logout']);
  assert.equal((await sessions().load(endpoint)).tokens?.accessToken, 'replacement');
});

for (const outcome of ['missing receipt', 'invalid receipt', 'denied refresh', 'expired again'] as const) {
  test('desktop logout keeps local sign-out after ' + outcome, async context => {
    let count = 0;
    const {client, sessions} = await fixture(context, async url => {
      count++;
      if (outcome === 'missing receipt') return Response.json({});
      if (outcome === 'invalid receipt') return Response.json({logged_out: 'true'});
      if (String(url).endsWith('/auth/refresh')) return outcome === 'denied refresh'
        ? Response.json({error: {code: 'invalid_refresh_token'}}, {status: 401})
        : Response.json({access_token: 'temporary'});
      return Response.json({error: {code: 'unauthorized'}}, {status: 401});
    });
    await assert.rejects(client().logout(), {code: 'logout_failed'});
    assert.equal(count, outcome === 'expired again' ? 3 : outcome === 'denied refresh' ? 2 : 1);
    assert.equal((await sessions().load(endpoint)).tokens, undefined);
  });
}

test('incomplete enrollment never displays a broken setup key or partial recovery codes', async context => {
  const {client} = await fixture(context, async () => Response.json({
    totp_secret: 'not-a-key', recovery_codes: ['short'],
  }));
  await assert.rejects(client().registerOwner('owner@test.invalid', 'test-password', 'House'), /Restart authenticator/);
  await assert.rejects(client().restartOwnerEnrollment('owner@test.invalid', 'test-password'), /Restart authenticator/);
});

const privateSetup = {
  replacement_id: '78df76a4-7cc9-4ba1-a438-809a1ea9bee1', totp_secret: 'A'.repeat(32),
  recovery_codes: Array.from({length: 8}, (_, i) => 'ABCDE-12345-ABCDE-1234' + i),
  expires_at: '2099-01-01T00:00:00Z',
};
const replacementProof = {password: 'fixture-password', code: 'unused-recovery-code', newCode: '123456'};

for (const outcome of ['confirmed', 'lost', 'gateway', 'timeout', 'malformed', 'pending', 'unavailable', 'offline', 'denied', 'expired', 'bad status']) {
  test('desktop replacement handles ' + outcome + ' without replaying a change or exposing setup material', async context => {
    let writes = 0;
    let checks = 0;
    const {workspace, sessions} = await fixture(context, async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/homes')) return Response.json({homes: []});
      assert.equal(init?.method, 'POST');
      if (path.endsWith('/auth/totp/replacement')) return Response.json(privateSetup);
      if (path.endsWith('/auth/totp/replacement/status')) {
        assert.equal(init?.body, JSON.stringify({replacement_id: privateSetup.replacement_id}));
        checks++;
        if (outcome === 'offline') throw new TypeError('fetch failed');
        if (outcome === 'bad status') return Response.json({status: true});
        return Response.json({status: checks === 1 && ['pending', 'unavailable'].includes(outcome) ? outcome : 'replaced'});
      }
      assert.ok(path.endsWith('/auth/totp/replace'));
      writes++;
      const proof: unknown = JSON.parse(String(init?.body));
      assert.deepEqual(proof, {replacement_id: privateSetup.replacement_id, password: replacementProof.password,
        code: replacementProof.code, new_code: replacementProof.newCode});
      if (outcome === 'confirmed') return Response.json({replaced: true});
      if (outcome === 'gateway' || outcome === 'timeout') {
        return Response.json({error: {code: 'request_failed'}}, {status: outcome === 'gateway' ? 502 : 408});
      }
      if (outcome === 'malformed') return Response.json({replaced: 'false'});
      if (outcome === 'denied') return Response.json({error: {message: replacementProof.password,
        code: 'invalid_new_totp'}}, {status: 403});
      if (outcome === 'expired') return Response.json({error: {code: 'replacement_changed'}}, {status: 409});
      throw new TypeError('fetch failed');
    });
    await workspace.request('start', '', '', {});
    const prepare = await workspace.request('prepareReplacement', '', '', {});
    assert.equal(prepare.expiresAtMs, Date.parse(privateSetup.expires_at));
    assert.ok(prepare.description?.includes(privateSetup.totp_secret));
    assert.ok(privateSetup.recovery_codes.every(code => prepare.description?.includes(code)));
    const commit = prepare.actions?.find(a => a.key === 'confirmReplacement');
    assert.equal(commit?.target, privateSetup.replacement_id);
    assert.deepEqual(commit.fields?.map(field => field.kind), ['secret', 'secret', 'secret']);
    assert.match(commit.confirm ?? '', /other coordinator sessions/iu);
    const result = workspace.request('confirmReplacement', '', commit.target, replacementProof);
    if (outcome === 'denied') {
      await assert.rejects(result, /new authenticator/iu);
    } else {
      const receipt = await result;
      assert.equal(receipt.signedIn, true);
      for (const secret of [privateSetup.totp_secret, ...privateSetup.recovery_codes, ...Object.values(replacementProof)]) {
        assert.ok(!JSON.stringify(receipt).includes(secret));
        assert.ok(!JSON.stringify(await sessions().load(endpoint)).includes(secret));
      }
      if (outcome === 'expired') {
        assert.match(receipt.title, /setup expired or changed/iu);
      } else if (['pending', 'unavailable', 'offline', 'bad status'].includes(outcome)) {
        assert.match(receipt.description ?? '', /keep both sets/iu);
        assert.ok(!receipt.actions?.some(a => a.key === 'confirmReplacement'));
        const check = receipt.actions?.find(a => a.key === 'checkReplacement');
        assert.ok(check);
        assert.equal(check.target, commit.target);
        assert.equal(checks, 1);
        if (outcome === 'pending') {
          const updated = await workspace.request(check.key, '', check.target, {});
          assert.equal(updated.title, 'Authenticator replaced');
        }
      } else {
        assert.equal(receipt.title, 'Authenticator replaced');
        assert.match(receipt.description ?? '', /paired phones/iu);
      }
    }
    assert.equal(writes, 1);
    assert.equal(checks, ['confirmed', 'denied', 'expired'].includes(outcome) ? 0 : outcome === 'pending' ? 2 : 1);
  });
}

test('malformed key, codes, expiry or ID cannot open a replacement form', async context => {
  let patch: Record<string, unknown> = {};
  const {workspace} = await fixture(context, async () => Response.json({...privateSetup, ...patch}));
  for (patch of [{totp_secret: 'broken'}, {recovery_codes: privateSetup.recovery_codes.slice(1)},
    {recovery_codes: Array(8).fill(privateSetup.recovery_codes[0])}, {expires_at: 'unknown'},
    {replacement_id: 'invalid'}, {expires_at: '2020-01-01T00:00:00Z'}]) {
    await assert.rejects(workspace.request('prepareReplacement', '', '', {}), /setup/iu);
  }
});

for (const changed of ['before confirmation', 'during preparation', 'during confirmation', 'during reconciliation']) {
  test('a session switch ' + changed + ' cannot publish old setup or send proof in the new sign-in', async context => {
    let sent = 0;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const {sessions, workspace} = await fixture(context, async (url, init) => {
      const path = new URL(String(url)).pathname;
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-access');
      sent++;
      if (path.endsWith('/auth/totp/replacement') && changed !== 'during preparation') return Response.json(privateSetup);
      if (path.endsWith('/auth/totp/replace') && changed === 'during reconciliation') throw new TypeError('fetch failed');
      started.resolve();
      await resume.promise;
      return Response.json(path.endsWith('/auth/totp/replacement') ? privateSetup :
        path.endsWith('/status') ? {status: 'replaced'} : {replaced: true});
    });
    const change = () => sessions().update(endpoint, current => ({...current, authGeneration: 'another'}));
    const work = workspace.request('prepareReplacement', '', '', {});
    const confirm = () => workspace.request('confirmReplacement', '', privateSetup.replacement_id, replacementProof);
    if (changed === 'before confirmation') {
      await work;
      await change();
      await assert.rejects(confirm(), /session changed/iu);
      assert.equal(sent, 1);
    } else {
      const pending = changed === 'during preparation' ? work : work.then(confirm);
      const result = assert.rejects(pending, /session changed/iu);
      await started.promise;
      await change();
      resume.resolve();
      await result;
    }
    assert.equal((await sessions().load(endpoint)).authGeneration, 'another');
  });
}

test('a refused write can refresh the session without replaying the confirmation', async context => {
  const routes: string[] = [];
  const {workspace, sessions} = await fixture(context, async url => {
    const path = new URL(String(url)).pathname;
    routes.push(path);
    if (path.endsWith('/auth/totp/replacement')) return Response.json(privateSetup);
    if (path.endsWith('/auth/refresh')) return Response.json({
      access_token: 'updated', refresh_token: 'updated-refresh',
      access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-01-01T00:00:00Z',
    });
    return Response.json({error: {code: 'unauthorized'}}, {status: 401});
  });
  await workspace.request('prepareReplacement', '', '', {});
  await assert.rejects(workspace.request('confirmReplacement', '', privateSetup.replacement_id, replacementProof),
    /confirmation was refused|session was renewed/iu);
  assert.deepEqual(routes, ['/api/v2/auth/totp/replacement', '/api/v2/auth/totp/replace', '/api/v2/auth/refresh']);
  assert.equal((await sessions().load(endpoint)).tokens?.accessToken, 'updated');
});

for (const outcome of ['cancelled', 'offline', 'malformed']) {
  test('cancelling a replacement clears the form even when confirmation is ' + outcome, async context => {
    let cancels = 0;
    const {workspace} = await fixture(context, async (url, init) => {
      assert.ok(String(url).endsWith('/auth/totp/replacement'));
      if (init?.method === 'POST') return Response.json(privateSetup);
      assert.equal(init?.method, 'DELETE');
      assert.equal(init.body, JSON.stringify({replacement_id: privateSetup.replacement_id}));
      cancels++;
      if (outcome === 'offline') throw new TypeError('fetch failed');
      return Response.json({cancelled: outcome === 'cancelled' ? true : 'yes'});
    });
    const setup = await workspace.request('prepareReplacement', '', '', {});
    const action = setup.actions?.find(button => button.key === 'cancelReplacement');
    assert.ok(action?.target);
    const result = await workspace.request(action.key, '', action.target, {});
    assert.equal(cancels, 1);
    assert.equal(result.title, outcome === 'cancelled' ? 'Replacement cancelled' : 'Cancellation unconfirmed');
    assert.ok(!JSON.stringify(result).includes(privateSetup.totp_secret));
    assert.ok(!result.actions?.some(a => a.key === 'confirmReplacement'));
  });
}
