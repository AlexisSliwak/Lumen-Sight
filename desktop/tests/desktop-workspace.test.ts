import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {authenticated, registerOwner} from '../../server/tests/control-fixtures.js';
import {createControlPlane} from '../../server/app.js';
import {generateTotp} from '../../server/security.js';
import {ControlRepository, MemoryEventBus, MemoryStatePersistence} from '../../server/store.js';
import {desktopEndpoint, DesktopWorkspace} from '../desktop-workspace.js';
import {decodeDesktopRequest} from '../desktop-service.js';
import {ControlPlaneError, HttpControlPlaneClient} from '../services/control-plane.js';
import {SessionStore, UnreadableSessionError} from '../services/session-store.js';

async function workspaceFixture(context: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-desktop-'));
  context.after(() => rm(dir, {force: true, recursive: true}));
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({
    repository, eventBus: new MemoryEventBus(),
    config: {host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
      signingSecret: 'local-test-signing-key-for-desktop-workspace', allowInMemoryDependencies: true},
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
  const workspace = new DesktopWorkspace(endpoint, {
    saveAccount: async value => { local.archive = value; return 'private.json'; },
    saveDiagnostics: async () => 'diagnostics.json',
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    browse: url => links.push(url), saveSnapshot: async () => 'status.json',
    alerts: () => ({connectionNotifications: true, automationNotifications: true}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    settings: async () => ({title: 'Settings'}), openModel: async (id, address) => { opened.push([id, address]); },
  });
  context.after(() => workspace.close());
  return {app, dir, endpoint, repository, session, workspace, local, opened, links};
}

for (const cleanupFails of [false, true]) test(cleanupFails
  ? 'server deletion ends the desktop session even when local credential cleanup needs a retry'
  : 'the editor enrolls an owner, opens the selected empty home, and signs out through the control plane', async context => {
  const {endpoint, session, workspace, local, opened, links} = await workspaceFixture(context);
  const credentials = {email: 'owner@desktop.test', password: 'fixture-only-password'};
  assert.equal((await workspace.request('start', '', '', {})).title, 'Account');
  const enrollment = await workspace.request('register', '', '', {...credentials, household: 'Test household'});
  const secret = enrollment.description?.split('\n')[1];
  assert.ok(secret);
  const code = generateTotp(secret);
  await workspace.request('verify', '', '', {...credentials, code});
  const homes = await workspace.request('homes', '', '', {});
  assert.deepEqual(homes.rows, []);
  const home = (await workspace.request('create', '', '', {name: 'North'})).home;
  assert.ok(home);
  assert.equal((await session.load(endpoint)).selectedHomeId, home);
  await assert.rejects(workspace.request('lights', 'another-home', '', {}), /property changed/);
  assert.deepEqual((await workspace.request('lights', home, '', {})).rows, []);
  assert.deepEqual((await workspace.request('cameras', home, '', {})).rows, []);
  assert.deepEqual((await workspace.request('occupancy', home, '', {})).rows, []);
  const firstCode = await workspace.request('pair', home, '', {});
  assert.match(firstCode.description ?? '', /Expires/);
  const replacement = await workspace.request('pair', home, '', {});
  assert.notEqual(firstCode.description, replacement.description);
  assert.ok((replacement.revision ?? 0) > (firstCode.revision ?? 0));
  assert.match((await workspace.request('overview', home, '', {})).description ?? '', /draft/);
  const live = await workspace.request('live', home, '', {});
  assert.equal(live.title, 'Live status');
  assert.equal(live.rows?.length, 4);
  assert.equal((await workspace.request('filterLive', home, '', {})).rows?.length, 0);
  const removed = await workspace.request('cameras', home, 'removed-since-snapshot', {});
  assert.match(removed.description ?? '', /no longer available/);
  assert.deepEqual(removed.rows, []);
  assert.deepEqual(removed.actions?.map(item => item.key), ['live', 'cameras']);
  assert.equal((await workspace.request('live', home, removed.actions?.[0]?.target ?? '', {})).rows?.length, 0);
  assert.equal((await workspace.request('filterLive', home, '', {})).rows?.length, 4);
  const end = Date.now() + 4000;
  while (!workspace.livePage()?.description?.startsWith('Live ·')) {
    if (Date.now() > end) { workspace.close(); assert.fail('Live session did not connect'); }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await workspace.request('exportSnapshot', home, '', {})).description, 'status.json');
  assert.equal(workspace.livePage(), undefined);
  await workspace.request('model', home, '', {});
  assert.deepEqual(opened, [[home, endpoint]]);
  await assert.rejects(workspace.request('active', home, '', {}));
  assert.ok(workspace.selected);
  const properties = await workspace.request('homes', home, '', {});
  assert.match(properties.rows?.[0]?.detail ?? '', /Last opened/);
  assert.equal(properties.home, '', 'reviewing the property list must not select a home');
  await workspace.request('select', '', home, {});
  await workspace.request('logout', home, '', {});
  await assert.rejects(workspace.request('pair', '', '', {}), /select a property/i);
  assert.equal((await session.load(endpoint)).tokens, undefined);
  assert.equal((await session.load(endpoint)).selectedHomeId, undefined);
  if (!cleanupFails) {
    // The fixture's public URL omits its loopback port. A mismatched host
    // must never receive the device code or open a browser.
    await assert.rejects(workspace.request('device', '', '', {}), /another server/);
    assert.deepEqual(links, []);
  }
  await workspace.request('login', '', '', {...credentials, code});
  const list = await workspace.request('homes', '', '', {});
  assert.equal(list.rows?.[0]?.actions?.[0]?.target, home);
  assert.equal((await workspace.request('select', '', home, {})).homeName, 'North');
  const profile = await workspace.request('identity', home, '', {});
  assert.match(profile.rows?.[0]?.detail ?? '', /North/u);
  const review = profile.actions?.find(a => a.key === 'exportAccount')?.target;
  assert.ok(review);
  assert.equal((await workspace.request('exportAccount', home, review, {})).description, 'private.json');
  assert.match(local.archive, /owner@desktop\.test/u);
  assert.doesNotMatch(local.archive, /password|token|recovery|secret/iu);
  const sessions = await workspace.request('sessions', home, '', {});
  assert.equal(sessions.rows?.length, 1);
  assert.equal(sessions.rows[0]?.title, 'This device · desktop');
  const deletion = await workspace.request('reviewDeletion', home, '', {});
  const destroy = deletion.actions?.find(a => a.key === 'deleteAccount');
  assert.ok(destroy?.target && destroy.confirm?.includes('North'));
  await assert.rejects(workspace.request('deleteAccount', home, destroy.target, {...credentials, code: 'wrong'}));
  assert.equal(workspace.selected?.id, home);
  local.storageUnavailable = cleanupFails;
  const result = await workspace.request('deleteAccount', home, destroy.target, {...credentials, code: generateTotp(secret)});
  assert.equal(result.signedIn, false);
  assert.equal(result.home, '');
  assert.equal(workspace.lastSnapshot, undefined);
  if (cleanupFails) {
    assert.match(result.description ?? '', /local credentials/i);
    assert.ok((await session.load(endpoint)).tokens);
    await assert.rejects(workspace.request('account', '', '', {}), /local credentials/i);
    local.storageUnavailable = false;
    assert.equal((await workspace.request('account', '', '', {})).signedIn, false);
  }
  assert.equal((await session.load(endpoint)).tokens, undefined);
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

test('desktop endpoints preserve path prefixes and private form inputs require string values', () => {
  assert.equal(desktopEndpoint('https://house.example/control/'), 'https://house.example/control');
  assert.equal(desktopEndpoint('http://[::1]:8787'), 'http://[::1]:8787');
  for (const invalid of ['http://house.example', 'https://user:password@house.example', 'https://home.example/?token=1', 'file:///tmp/data']) {
    assert.throws(() => desktopEndpoint(invalid));
  }
  assert.throws(() => decodeDesktopRequest('{"key":"bind","home":"a","target":"","fields":{"token":false}}'));
  const request = decodeDesktopRequest(JSON.stringify({key: 'bind', home: 'a', target: '', fields: {token: 'a b$'}}));
  assert.equal(request.fields.token, 'a b$');
});

test('browser authorization passes only the user code to the display and restores a desktop session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-device-'));
  t.after(() => rm(dir, {force: true, recursive: true}));
  const publicUrl = 'http://127.0.0.1';
  const app = await createControlPlane({config: {host: '127.0.0.1', port: 0, publicUrl,
    signingSecret: 'local-test-signing-key-for-device-authorization', environment: 'test', allowInMemoryDependencies: true}});
  t.after(() => app.close());
  const owner = await registerOwner(app);
  const endpoint = await app.listen({host: '127.0.0.1', port: 0});
  const sessionStore = new SessionStore(join(dir, 'session.json'), {
    protection: 'windows-dpapi-current-user', protect: async (_, data) => Buffer.from(data).toString('base64'),
    unprotect: async (_, data) => Buffer.from(data ?? '', 'base64').toString(),
  });
  const links: string[] = [];
  const workspace = new DesktopWorkspace(publicUrl, {
    saveDiagnostics: async () => 'diagnostics.json',
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore,
      fetchImplementation: (url, options) => fetch(String(url).replace(publicUrl, endpoint), options)}),
    browse: url => links.push(url), guide: async () => '', stopGuide: async () => {},
    diagnostics: async () => ({description: '', healthy: true}), settings: async () => ({title: 'Settings'}),
    openModel: async () => {}, saveSnapshot: async () => '', alerts: () => ({connectionNotifications: true, automationNotifications: true}),
  });
  const device = await workspace.request('device', '', '', {});
  assert.deepEqual(links, [publicUrl + '/device']);
  const code = device.description?.split(' ')[1];
  assert.ok(code);
  assert.doesNotMatch(JSON.stringify(device), /deviceCode|device_code|accessToken/);
  const approved = await app.inject({url: '/api/v2/auth/device/approve', method: 'POST',
    headers: {authorization: 'Bearer ' + owner.accessToken}, payload: {user_code: code}});
  assert.equal(approved.statusCode, 200);
  assert.equal((await workspace.request('deviceComplete', '', '', {})).signedIn, true);
  assert.ok((await workspace.request('sessions', '', '', {})).rows?.some(row => row.title === 'This device · desktop'));
  await workspace.request('logout', '', '', {});
  await assert.rejects(workspace.request('deviceComplete', '', '', {}), /fresh sign-in/);
});
