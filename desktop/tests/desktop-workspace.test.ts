import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {registerOwner} from '../../server/tests/control-fixtures.js';
import {createControlPlane} from '../../server/app.js';
import {generateTotp} from '../../server/security.js';
import {ControlRepository, MemoryEventBus, MemoryStatePersistence} from '../../server/store.js';
import {desktopEndpoint, DesktopWorkspace} from '../desktop-workspace.js';
import {decodeDesktopRequest} from '../desktop-service.js';
import {HttpControlPlaneClient} from '../services/control-plane.js';
import {SessionStore} from '../services/session-store.js';

for (const cleanupFails of [false, true]) test(cleanupFails
  ? 'server deletion ends the desktop session even when local credential cleanup needs a retry'
  : 'the editor enrolls an owner, opens the selected empty home, and signs out through the control plane', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-desktop-'));
  context.after(() => rm(dir, {force: true, recursive: true}));
  const app = await createControlPlane({
    repository: new ControlRepository(new MemoryStatePersistence()), eventBus: new MemoryEventBus(),
    config: {host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
      signingSecret: 'local-test-signing-key-for-desktop-workspace', allowInMemoryDependencies: true},
  });
  context.after(() => app.close());
  const endpoint = await app.listen({host: '127.0.0.1', port: 0});
  let storageUnavailable = false;
  const session = new SessionStore(join(dir, 'session.json'), {
    protection: 'windows-dpapi-current-user',
    protect: async (_ref, data) => {
      if (storageUnavailable) throw new Error('Key store is unavailable');
      return Buffer.from(data).toString('base64');
    },
    unprotect: async (_ref, data) => Buffer.from(data ?? '', 'base64').toString(),
  });
  const opened: string[][] = [];
  const links: string[] = [];
  let archive = '';
  const workspace = new DesktopWorkspace(endpoint, {
    saveAccount: async value => { archive = value; return 'private.json'; },
    saveDiagnostics: async () => 'diagnostics.json',
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    browse: url => links.push(url), saveSnapshot: async () => 'status.json',
    alerts: () => ({connectionNotifications: true, automationNotifications: true}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    settings: async () => ({title: 'Settings'}), openModel: async (id, address) => { opened.push([id, address]); },
  });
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
  assert.match(archive, /owner@desktop\.test/u);
  assert.doesNotMatch(archive, /password|token|recovery|secret/iu);
  const sessions = await workspace.request('sessions', home, '', {});
  assert.equal(sessions.rows?.length, 1);
  assert.equal(sessions.rows[0]?.title, 'This device · desktop');
  const deletion = await workspace.request('reviewDeletion', home, '', {});
  const destroy = deletion.actions?.find(a => a.key === 'deleteAccount');
  assert.ok(destroy?.target && destroy.confirm?.includes('North'));
  await assert.rejects(workspace.request('deleteAccount', home, destroy.target, {...credentials, code: 'wrong'}));
  assert.equal(workspace.selected?.id, home);
  storageUnavailable = cleanupFails;
  const result = await workspace.request('deleteAccount', home, destroy.target, {...credentials, code: generateTotp(secret)});
  assert.equal(result.signedIn, false);
  assert.equal(result.home, '');
  assert.equal(workspace.lastSnapshot, undefined);
  if (cleanupFails) {
    assert.match(result.description ?? '', /local credentials/i);
    assert.ok((await session.load(endpoint)).tokens);
    await assert.rejects(workspace.request('account', '', '', {}), /local credentials/i);
    storageUnavailable = false;
    assert.equal((await workspace.request('account', '', '', {})).signedIn, false);
  }
  assert.equal((await session.load(endpoint)).tokens, undefined);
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
