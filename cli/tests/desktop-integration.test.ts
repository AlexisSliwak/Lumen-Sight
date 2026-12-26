import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {authenticated, registerOwner} from '../../server/tests/control-fixtures.js';
import {createControlPlane} from '../../server/app.js';
import {generateTotp} from '../../server/security.js';
import {ControlRepository, MemoryEventBus, MemoryStatePersistence} from '../../server/store.js';
import {DesktopWorkspace} from '../desktop-workspace.js';
import type {HomeLiveStreamHandlers} from '../services/home-live-stream.js';
import {ControlPlaneError, HttpControlPlaneClient} from '../services/control-plane.js';
import {SessionStore, UnreadableSessionError} from '../services/session-store.js';

async function workspaceFixture(context: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-desktop-'));
  context.after(() => rm(dir, {force: true, recursive: true}));
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({
    repository, eventBus: new MemoryEventBus(),
    config: {host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
      signingSecret: 'local-test-signing-key-for-desktop-workspace', allowInMemoryDependencies: true, inferenceWorkerSecret: 'test-worker'},
  });
  context.after(() => app.close());
  const endpoint = await app.listen({host: '127.0.0.1', port: 0});
  const local = {storageUnavailable: false, archive: ''};
  const session = new SessionStore(join(dir, 'session.json'), {
    protection: 'windows-dpapi-current-user',
    protect: async (_ref, data) => {
      if (local.storageUnavailable) throw new Error('Key store is unavailable');
      return Buffer.from(data).toString('base64');
    },
    unprotect: async (_ref, data) => Buffer.from(data ?? '', 'base64').toString(),
  });
  const opened: string[][] = [];
  const links: string[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: session});
  const workspace = new DesktopWorkspace(endpoint, {
    saveAccount: async value => { local.archive = value; return 'private.json'; },
    saveDiagnostics: async () => 'diagnostics.json',
    connect: address => address === endpoint ? client : new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    browse: url => links.push(url), saveSnapshot: async () => 'status.json',
    alerts: () => ({connectionNotifications: true, automationNotifications: true}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    settings: async () => ({title: 'Settings'}), openModel: async (id, address) => { opened.push([id, address]); },
  });
  context.after(() => workspace.close());
  return {app, dir, endpoint, repository, session, workspace, local, opened, links, client};
}

test('refresh preserves a newer live event and cannot reopen a revoked subscription', async t => {
  const {app, workspace, client} = await workspaceFixture(t);
  const owner = await registerOwner(app);
  await workspace.request('login', '', '', {email: 'owner@example.test', password: 'correct horse battery staple',
    code: generateTotp(owner.totpSecret)});
  const {home} = await workspace.request('create', '', '', {name: 'North'});
  const snapshot = await client.homeStatus(home);
  const eventSequence = snapshot.eventSequence + 1;
  const configRevision = snapshot.configRevision + 1;
  const changed = {...snapshot, eventSequence, configRevision,
    home: {...snapshot.home, eventSequence, configRevision}};
  let subscription: HomeLiveStreamHandlers | undefined;
  let subscriptions = 0;
  client.streamHome = (_id, _initial, handlers) => {
    ++subscriptions;
    subscription = handlers;
    return {stop() {}};
  };
  await workspace.request('live', home, '', {});
  client.homeStatus = async () => {
    assert.ok(subscription);
    subscription.onSnapshot(changed);
    return snapshot;
  };
  const page = await workspace.request('live', home, '', {});
  assert.equal(page.revision, configRevision);
  assert.equal(workspace.lastSnapshot?.eventSequence, eventSequence);
  assert.ok(page.telemetry?.revisions.endsWith('Event ' + eventSequence));

  const active = subscriptions;
  const denied = new ControlPlaneError(403, 'home_access_lost', 'Access revoked.');
  client.homeStatus = async () => {
    assert.ok(subscription?.onError);
    subscription.onError(denied);
    return changed;
  };
  await assert.rejects(workspace.request('live', home, '', {}), error => error === denied);
  assert.equal(subscriptions, active);
  assert.equal(workspace.lastSnapshot, undefined);
  assert.equal(workspace.livePage(), undefined);
  assert.equal(workspace.selected, undefined);
  assert.equal(workspace.signedIn, true);
});

test('camera and edge pages review the current configuration and reject changes made after review', async t => {
  const {app, workspace, repository} = await workspaceFixture(t);
  const owner = await registerOwner(app);
  await workspace.request('login', '', '', {email: 'owner@example.test', password: 'correct horse battery staple',
    code: generateTotp(owner.totpSecret)});
  const {home, revision} = await workspace.request('create', '', '', {name: 'North'});
  assert.ok(home && revision !== undefined);
  const cameras = ['entry', 'stairs'];
  const addCamera = async (id: string, expected: number) => {
    const response = await app.inject({method: 'POST', url: '/api/v2/homes/' + home + '/cameras',
      headers: authenticated(owner.accessToken, 'register-camera-' + id),
      payload: {camera_id: id, name: id, source_kind: 'rtsp', profile: 'manual', expected_config_revision: expected}});
    assert.equal(response.statusCode, 201, response.body);
  };
  for (const [i, id] of cameras.entries()) await addCamera(id, revision + i);
  const catalog = await workspace.request('cameras', home, '', {});
  assert.deepEqual(catalog.rows?.map(c => c.id), cameras);
  await workspace.request('cloud-on', home, 'entry', {});
  const edge = await workspace.request('edge', home, '', {});
  assert.equal(edge.revision, revision + 3);
  await workspace.request('pair', home, '', {});
  // An attached edge is required to queue calibration commands.
  await repository.mutate(state => {
    const property = state.homes[0];
    assert.ok(property);
    state.homes[0] = {...property, edge: {...property.edge, id: 'test-edge'}};
  });
  for (const id of cameras) {
    await workspace.request('cameras', home, '', {});
    await workspace.request('calibrate', home, id,
      {points: '1 1 0 0\n2 1 1 0\n2 2 1 1\n1 2 0 1', floor: '0', forward: '0 0 1'});
  }
  const reviewed = await workspace.request('cameras', home, '', {});
  assert.equal(reviewed.revision, revision + 6);
  const changed = await app.inject({method: 'POST', url: '/api/v2/homes/' + home + '/cameras/entry/cloud-inference',
    headers: authenticated(owner.accessToken, 'external-change'),
    payload: {enabled: false, expected_config_revision: reviewed.revision}});
  assert.equal(changed.statusCode, 200, changed.body);
  await assert.rejects(workspace.request('connect', home, '', {
    camera: 'stairs', profile: 'manual', source: 'rtsp://camera.test/preview',
  }), error => error instanceof ControlPlaneError && error.code === 'revision_conflict');
  await assert.rejects(workspace.request('remove', home, 'stairs', {}),
    error => error instanceof ControlPlaneError && error.code === 'revision_conflict');
  await workspace.request('cameras', home, '', {});
  await workspace.request('remove', home, 'stairs', {});
  assert.deepEqual((await workspace.request('cameras', home, '', {})).rows?.map(c => c.id), ['entry']);
});

test('signing out after idle expiry or a rejected bearer revokes the original remote session', async t => {
  const {app, endpoint, session, repository, workspace} = await workspaceFixture(t);
  const owner = await registerOwner(app);
  for (const expired of [true, false]) {
    await workspace.request('login', '', '', {email: 'owner@example.test', password: 'correct horse battery staple',
      code: generateTotp(owner.totpSecret)});
    await session.update(endpoint, current => {
      assert.ok(current.tokens);
      return {...current, tokens: {...current.tokens, accessToken: 'expired-token',
        accessTokenExpiresAt: expired ? new Date(0).toISOString() : current.tokens.accessTokenExpiresAt}};
    });
    await workspace.request('logout', '', '', {});
    assert.equal((await session.load(endpoint)).tokens, undefined);
    // Only the original enrollment session should remain active.
    assert.equal(await repository.read(state => state.refreshSessions.filter(s => !s.revokedAt).length), 1);
  }
});

test('unreadable protected data offers confirmed local recovery and a server session warning', async t => {
  const {workspace, dir} = await workspaceFixture(t);
  assert.ok(!workspace.failure('Offline').actions?.some(a => a.key === 'resetSession'));
  for (const contents of ['{', JSON.stringify({version: 2, protection: 'windows-dpapi-current-user',
    reference: '00000000-0000-0000-0000-000000000000', protected_payload: 'YWJj'})]) {
    await writeFile(join(dir, 'session.json'), contents);
    const error = await workspace.request('start', '', '', {}).catch((cause: unknown) => cause);
    assert.ok(error instanceof UnreadableSessionError);
    const page = workspace.failure(error);
    assert.ok(!('failed' in page), 'native inline errors hide recovery controls');
    const recovery = page.actions?.find(a => a.key === 'resetSession');
    assert.ok(recovery && recovery.confirm?.includes('cannot sign out'));
    const result = await workspace.request(recovery.key, '', '', {});
    assert.match(result.description ?? '', /Active sessions/);
    assert.equal((await workspace.request('account', '', '', {})).signedIn, false);
  }
});

test('browser approval keeps one live request through early polls and outages, but retires it on denial or expiry', async t => {
  const {client, endpoint, workspace, links} = await workspaceFixture(t);
  const authorization = {userCode: 'TEST-CODE', deviceCode: 'private-device-token',
    verificationUri: endpoint + '/device', expiresIn: 60, interval: 5};
  client.beginDesktopLogin = async () => authorization;
  const request = {key: 'deviceComplete', home: '', target: ''};
  const finish = () => workspace.request(request.key, '', '', {});
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  let polls = 0;
  let failure: Error | undefined;
  client.pollDeviceLogin = async (active, seconds) => {
    assert.equal(active, authorization);
    assert.equal(seconds, polls < 2 ? 10 : 2);
    ++polls;
    if (failure) throw failure;
  };
  const start = await workspace.request('device', '', '', {});
  assert.match(start.description ?? '', /TEST-CODE/);
  for (failure of [new ControlPlaneError(408, 'device_login_timeout', 'Pending'), new Error('Offline')]) {
    const error = await finish().catch((cause: unknown) => cause);
    assert.equal(error, failure);
    const page = workspace.failure(error, request);
    assert.ok('failed' in page && page.failed);
    assert.equal(page.retry?.key, 'deviceComplete');
    assert.doesNotMatch(JSON.stringify(page), /private-device-token/);
    assert.equal(page.signedIn, false);
  }
  assert.equal(links.length, 1);
  t.mock.timers.tick(58_000);
  failure = new ControlPlaneError(403, 'access_denied', 'Denied');
  const denied = await finish().catch((cause: unknown) => cause);
  assert.equal(denied, failure);
  assert.equal(workspace.failure(denied, request).retry, undefined);
  await assert.rejects(finish(), /fresh sign-in/);
  await workspace.request('device', '', '', {});
  t.mock.timers.tick(60_000);
  await assert.rejects(finish(), /fresh sign-in/);
  assert.equal(polls, 3);
});

async function deviceFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-device-'));
  t.after(() => rm(dir, {force: true, recursive: true}));
  const publicUrl = 'http://127.0.0.1';
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({repository, config: {host: '127.0.0.1', port: 0, publicUrl,
    signingSecret: 'local-test-signing-key-for-device-authorization', environment: 'test', allowInMemoryDependencies: true, inferenceWorkerSecret: 'test-worker'}});
  t.after(() => app.close());
  const owner = await registerOwner(app);
  const endpoint = await app.listen({host: '127.0.0.1', port: 0});
  const local = {offline: false, storageUnavailable: false, revokeOffline: false, afterIssue: () => Promise.resolve(),
    loseTokenReply: false, loseConfirmations: 0, blockConfirmation: false, refusal: 0};
  let lateReceipt: (() => Promise<Response>) | undefined;
  const sessionPath = join(dir, 'session.json');
  const sessionStore = new SessionStore(sessionPath, {
    protection: 'windows-dpapi-current-user', protect: async (_, data) => {
      if (local.storageUnavailable) throw new Error('Unlock the login keychain and retry.');
      return Buffer.from(data).toString('base64');
    },
    unprotect: async (_, data) => Buffer.from(data ?? '', 'base64').toString(),
  });
  const links: string[] = [];
  const workspace = new DesktopWorkspace(publicUrl, {
    saveDiagnostics: async () => 'diagnostics.json',
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore,
      fetchImplementation: async (url, options) => {
        if (local.revokeOffline && String(url).endsWith('/auth/logout')) throw new TypeError('Offline');
        if (local.offline && String(url).endsWith('/auth/device/token')) {
          local.offline = false;
          throw new TypeError('Offline');
        }
        const send = () => fetch(String(url).replace(publicUrl, endpoint), options);
        if (String(url).endsWith('/auth/device/confirm')) {
          if (local.refusal) return Response.json({error: {code: 'refused'}}, {status: local.refusal});
          if (local.blockConfirmation) {
            lateReceipt = send;
            throw new TypeError('Delivery delayed');
          }
        }
        const response = await send();
        if (response.ok && String(url).endsWith('/auth/device/token') && local.loseTokenReply) {
          local.loseTokenReply = false;
          await response.body?.cancel();
          throw new TypeError('Reply lost after exchange');
        }
        if (response.ok && String(url).endsWith('/auth/device/confirm')) {
          if (local.loseConfirmations > 0) {
            local.loseConfirmations--;
            await response.body?.cancel();
            throw new TypeError('Reply lost after confirmation');
          }
          await local.afterIssue();
        }
        return response;
      }}),
    browse: url => links.push(url), guide: async () => '', stopGuide: async () => {},
    diagnostics: async () => ({description: '', healthy: true}), settings: async () => ({title: 'Settings'}),
    openModel: async () => {}, saveSnapshot: async () => '', alerts: () => ({connectionNotifications: true, automationNotifications: true}),
  });
  t.after(() => workspace.close());
  const approve = async () => {
    const device = await workspace.request('device', '', '', {});
    const code = device.description?.split(' ')[1];
    assert.ok(code);
    const response = await app.inject({url: '/api/v2/auth/device/approve', method: 'POST',
      headers: {authorization: 'Bearer ' + owner.accessToken}, payload: {user_code: code}});
    assert.equal(response.statusCode, 200);
  };
  const active = () => repository.read(s => s.refreshSessions.filter(session => !session.revokedAt).length);
  return {workspace, app, sessionStore, sessionPath, publicUrl, owner, links, local, approve, active,
    deliverLate: () => lateReceipt?.()};
}

test('loss after approval leaves no active grant and the original code still works', async t => {
  const {workspace, sessionStore, publicUrl, local, approve, active, links} = await deviceFixture(t);
  const starting = active();
  await approve();
  local.loseTokenReply = true;
  const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
  const first = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
  assert.equal(first.retry?.key, 'deviceComplete');
  assert.equal(active(), starting);
  assert.equal((await sessionStore.load(publicUrl)).tokens, undefined);
  assert.equal((await workspace.request(first.retry.key, '', '', {})).signedIn, true);
  assert.equal(active(), starting + 1);
  assert.equal(links.length, 1);
  assert.ok((await workspace.request('sessions', '', '', {})).rows?.some(row => row.title === 'This device · desktop'));
});

for (const revokeOffline of [false, true]) {
  test(`a delayed receipt cannot outlive cancellation or a new delivery (offline cleanup: ${revokeOffline})`, async t => {
    const {workspace, local, approve, active, links, deliverLate} = await deviceFixture(t);
    const starting = active();
    await approve();
    local.blockConfirmation = true;
    local.revokeOffline = revokeOffline;
    const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
    const page = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
    assert.equal(page.retry?.key, 'deviceComplete');
    assert.equal(page.description?.includes('Active sessions'), revokeOffline);
    if (!revokeOffline) assert.equal((await deliverLate())?.status, 400);
    assert.equal(active(), starting);
    local.blockConfirmation = false;
    local.revokeOffline = false;
    assert.equal((await workspace.request(page.retry.key, '', '', {})).signedIn, true);
    assert.equal((await deliverLate())?.status, 400);
    assert.equal(active(), starting + 1);
    assert.equal(links.length, 1);
  });
}

for (const refusal of [400, 404, 429]) {
  test(`a first confirmation refusal (${refusal}) distinguishes a temporary block from a spent code`, async t => {
    const {workspace, local, approve, active} = await deviceFixture(t);
    const starting = active();
    await approve();
    local.refusal = refusal;
    const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
    const page = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
    assert.equal(active(), starting);
    assert.doesNotMatch(page.description ?? '', /Active sessions/);
    if (refusal === 429) {
      assert.equal(page.retry?.key, 'deviceComplete');
      local.refusal = 0;
      assert.equal((await workspace.request(page.retry.key, '', '', {})).signedIn, true);
    } else {
      assert.equal(page.retry, undefined);
      assert.match(page.description ?? '', /fresh sign-in code/);
    }
  });
}

for (const lostReplies of [1, 2]) {
  test(`a lost desktop confirmation is idempotent or cleaned up (${lostReplies} lost)`, async t => {
    const {workspace, sessionStore, publicUrl, local, approve, active} = await deviceFixture(t);
    const starting = active();
    await approve();
    local.loseConfirmations = lostReplies;
    if (lostReplies === 1) {
      assert.equal((await workspace.request('deviceComplete', '', '', {})).signedIn, true);
      assert.equal(active(), starting + 1);
    } else {
      const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
      const page = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
      assert.match(page.description ?? '', /fresh sign-in code/);
      assert.equal(page.retry, undefined);
      assert.equal(active(), starting);
      assert.equal((await sessionStore.load(publicUrl)).tokens, undefined);
    }
    assert.equal(local.loseConfirmations, 0);
  });
}

for (const change of ['account', 'server', 'corrupt'] as const) {
  for (const revokeOffline of [false, true]) {
    test(`approved login protects a concurrent ${change} change (offline cleanup: ${revokeOffline})`, async t => {
      const {workspace, sessionStore, sessionPath, publicUrl, local, approve, active} = await deviceFixture(t);
      const starting = active();
      await approve();
      const newer = {endpoint: change === 'server' ? 'https://other.test' : publicUrl, authGeneration: 'other-window',
        tokens: {accessToken: 'other', refreshToken: 'other-refresh', accessTokenExpiresAt: '2099-01-01T00:00:00Z',
          refreshTokenExpiresAt: '2099-01-01T00:00:00Z'}};
      local.afterIssue = () => change === 'corrupt' ? writeFile(sessionPath, '{') : sessionStore.save(newer);
      local.revokeOffline = revokeOffline;
      const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
      if (change === 'corrupt') {
        assert.ok(error instanceof UnreadableSessionError);
        await assert.rejects(sessionStore.load(publicUrl), UnreadableSessionError);
      } else {
        assert.ok(error instanceof ControlPlaneError && error.code === 'signed_out');
        assert.deepEqual(await sessionStore.load(publicUrl), newer);
      }
      const page = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
      assert.equal(page.title, change === 'corrupt' ? 'Check local session' : 'Session ended');
      assert.equal(page.description?.includes('Active sessions'), revokeOffline);
      assert.equal(page.retry, undefined);
      assert.equal(active(), starting + Number(revokeOffline));
      await assert.rejects(workspace.request('deviceComplete', '', '', {}), /fresh sign-in/);
    });
  }
}

for (const revokeOffline of [false, true]) {
  test(`approved login stops offering a consumed code after a failed local save (offline cleanup: ${revokeOffline})`, async t => {
    const {workspace, sessionStore, publicUrl, local, approve, active} = await deviceFixture(t);
    const starting = active();
    await approve();
    local.storageUnavailable = true;
    local.revokeOffline = revokeOffline;
    const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
    const page = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
    assert.match(page.description ?? '', /Unlock the login keychain/);
    assert.match(page.description ?? '', /fresh sign-in code/);
    assert.equal(page.description?.includes('Active sessions'), revokeOffline);
    assert.equal(page.retry, undefined);
    assert.equal(page.signedIn, false);
    assert.equal((await sessionStore.load(publicUrl)).tokens, undefined);
    assert.equal(active(), starting + Number(revokeOffline));
    await assert.rejects(workspace.request('deviceComplete', '', '', {}), /fresh sign-in/);
    local.storageUnavailable = false;
    local.revokeOffline = false;
    await approve();
    assert.equal((await workspace.request('deviceComplete', '', '', {})).signedIn, true);
  });
}

test('browser authorization passes only the user code to the display and restores a desktop session', async t => {
  const {workspace, app, sessionStore, publicUrl, owner, links, local} = await deviceFixture(t);
  local.offline = true;
  const prior = await workspace.request('device', '', '', {});
  assert.equal(prior.title, 'Approve this computer');
  await sessionStore.update(publicUrl, current => ({...current, authGeneration: 'different-login'}));
  await assert.rejects(workspace.request('deviceComplete', '', '', {}), /session changed/);
  links.length = 0;
  const device = await workspace.request('device', '', '', {});
  assert.deepEqual(links, [publicUrl + '/device']);
  const code = device.description?.split(' ')[1];
  assert.ok(code);
  assert.doesNotMatch(JSON.stringify(device), /deviceCode|device_code|accessToken/);
  const error = await workspace.request('deviceComplete', '', '', {}).catch((cause: unknown) => cause);
  const interrupted = workspace.failure(error, {key: 'deviceComplete', home: '', target: ''});
  assert.equal(interrupted.retry?.key, 'deviceComplete');
  assert.equal(links.length, 1);
  const approved = await app.inject({url: '/api/v2/auth/device/approve', method: 'POST',
    headers: {authorization: 'Bearer ' + owner.accessToken}, payload: {user_code: code}});
  assert.equal(approved.statusCode, 200);
  assert.equal((await workspace.request(interrupted.retry.key, '', '', {})).signedIn, true);
  assert.ok((await workspace.request('sessions', '', '', {})).rows?.some(row => row.title === 'This device · desktop'));
  await workspace.request('logout', '', '', {});
  await assert.rejects(workspace.request('deviceComplete', '', '', {}), /fresh sign-in/);
});
