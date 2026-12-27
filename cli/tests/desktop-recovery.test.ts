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
        email: 'recipient@test.invalid'});
    });
    const submit = (recipient = 'recipient', household = 'household') => operation === 'invite'
      ? client().inviteOwner(household, recipient + '@test.invalid')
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
    return Response.json({invitation_code: 'private', role: 'owner', email: 'owner@test.invalid'});
  });
  const result = assert.rejects(client().inviteOwner('family', 'owner@test.invalid'), /session changed/);
  await started.promise;
  await sessions().update(endpoint, current => ({...current, authGeneration: 'other-account'}));
  resume.resolve();
  await result;
});

async function openProperty(context: TestContext, zones: {id: string; name: string}[] = [], studioStream?: () => RuntimeSnapshot | undefined) {
  const home = {id: 'north', role: 'owner', configRevision: 7, worldRevision: 3, eventSequence: 9, name: 'Studio',
    appliedLifecycle: 'active', appliedConfigRevision: 7};
  const section = {homeId: home.id, sectionId:'patio-1', name:'Back patio', count:2, confidence:'uncertain', kind:'outdoor_property'};
  const corrections: {path: string; body: unknown}[] = [];
  const activations: unknown[] = [];
  const readiness = {home_id: home.id, world_revision: 3, config_revision: 7, active_lease: true,
    can_activate: false, blockers: ['eye_calibration_required', 'authored_fixture_missing'], affected: [
      {code: 'eye_calibration_required', kind: 'camera', id: 'wall'},
      {code: 'eye_calibration_required', kind: 'camera', id: 'removed'},
      {code: 'authored_fixture_missing', kind: 'model_fixture', id: 'lamp'},
    ]};
  const light = {id: 'lamp', homeId: home.id, displayName: 'Desk lamp', overrideMode:'external_override', zoneIds: ['zone'], managed: true};
  const camera = {id: 'wall', homeId: home.id, name: 'Wall', cloudInferenceEnabled: false, calibrated:true, eyeCalibrated:null};
  const revisions: number[] = [];
  const calibrations: unknown[] = [];
  let offline = false;
  let denied = '';
  let pending: (() => Promise<void>) | undefined;
  let lockOnCorrection = false;
  const {workspace, lock} = await fixture(context, async (url, init) => {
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
      edge: {id: 'controller', homeId: home.id, state: 'online'}, lights: [light], cameras: [camera], zones, occupancy: [section]});
    if (path.endsWith('/cameras')) return Response.json({cameras: [camera]});
    if (path.endsWith('/lights')) return Response.json({lights: [light]});
    if (path.endsWith('/occupancy')) return Response.json({sections: [section]});
    if (path.endsWith('/clear')) {
      corrections.push({path, body: JSON.parse(String(init?.body))});
      if (lockOnCorrection) lock();
      return Response.json({home_id: home.id, section_id: section.sectionId, requested_count: 0,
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
    assert.match(path, /\/lights\/lamp\/(set|resume-auto)$/);
    return Response.json(light);
  }, studioStream);
  await workspace.request('start', '', '', {});
  await workspace.request('select', '', home.id, {});
  const request = (key: string, target = '', fields = {}) => workspace.request(key, home.id, target, fields);
  return {home, section, corrections, activations, readiness, workspace, request, revisions, calibrations, disconnect: () => { offline = true; },
    lockAfterCorrection: () => { lockOnCorrection = true; },
    rejectAccess: (code: string) => { denied = code; },
    delay: (pause: () => Promise<void>) => { pending = pause; }};
}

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
    body:{expected_world_revision:4, expected_count:3}}]);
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
  assert.deepEqual(corrections[0]?.body, {expected_world_revision:3, expected_count:2});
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

test('fixture controls require review, stay blocked through Local Shadow and return after sync', async context => {
  const {workspace, request, home, revisions} = await openProperty(context);
  const commands = ['on', 'off', 'auto'];
  const fixture = async () => (await request('fixture', 'lamp')).actions ?? [];
  const controls = await fixture();
  for (const key of commands) assert.match(controls.find(action => action.key === key)?.confirm ?? '', /Desk lamp/);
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
    return Response.json({sessions: [removed ? revoked : active, old]});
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
    return Response.json({invitation_code: 'replacement', role: 'owner', email: 'owner@test.invalid'});
  });
  const invite = () => client().inviteOwner('household', 'owner@test.invalid');
  await assert.rejects(invite(), /unconfirmed/);
  await assert.rejects(invite(), {code: 'invitation_removed'});
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(await invite(), 'replacement');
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
