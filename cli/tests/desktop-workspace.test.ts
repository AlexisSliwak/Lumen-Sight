import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {HomeSummary} from '../../shared/contracts.js';
import {createControlPlane} from '../../server/app.js';
import {generateTotp} from '../../server/security.js';
import {ControlRepository, MemoryEventBus, MemoryStatePersistence} from '../../server/store.js';
import {desktopEndpoint, DesktopWorkspace} from '../desktop-workspace.js';
import {decodeDesktopRequest} from '../desktop-service.js';
import {HttpControlPlaneClient} from '../services/control-plane.js';
import {SessionStore} from '../services/session-store.js';

test('the editor enrolls an owner, opens the selected empty home, and signs out through the control plane', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-desktop-'));
  context.after(() => rm(dir, {force: true, recursive: true}));
  const app = await createControlPlane({
    repository: new ControlRepository(new MemoryStatePersistence()), eventBus: new MemoryEventBus(),
    config: {host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
      signingSecret: 'local-test-signing-key-for-desktop-workspace', allowInMemoryDependencies: true, inferenceWorkerSecret: 'test-worker'},
  });
  context.after(() => app.close());
  const endpoint = await app.listen({host: '127.0.0.1', port: 0});
  const session = new SessionStore(join(dir, 'session.json'), {
    protection: 'windows-dpapi-current-user',
    protect: async (_ref, data) => Buffer.from(data).toString('base64'),
    unprotect: async (_ref, data) => Buffer.from(data ?? '', 'base64').toString(),
  });
  const opened: string[][] = [];
  const workspace = new DesktopWorkspace(endpoint, {
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    update: async () => '', openModel: async (id, address) => { opened.push([id, address]); },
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
  await workspace.request('model', home, '', {});
  assert.deepEqual(opened, [[home, endpoint]]);
  await assert.rejects(workspace.request('active', home, '', {}));
  assert.ok(workspace.selected);
  const pendingAt = workspace.selected.configRevision + 1;
  workspace.recordLocalPause(home, 'original-controller', pendingAt);
  const paused = await workspace.request('homes', home, '', {});
  assert.match(paused.rows?.[0]?.detail ?? '', /Local Shadow .*Awaiting sync/);
  await workspace.request('select', '', home, {});
  await workspace.request('logout', home, '', {});
  await assert.rejects(workspace.request('pair', '', '', {}), /select a property/i);
  assert.equal((await session.load(endpoint)).tokens, undefined);
  await workspace.request('login', '', '', {...credentials, code});
  const list = await workspace.request('homes', '', '', {});
  assert.equal(list.rows?.[0]?.actions?.[0]?.target, home);
  assert.doesNotMatch(list.rows?.[0]?.detail ?? '', /Local Shadow/);
  assert.equal((await workspace.request('select', '', home, {})).homeName, 'North');
});

test('local Shadow survives stale cloud data only for its original property and controller', () => {
  const workspace = new DesktopWorkspace('https://example.test', {
    connect: endpoint => new HttpControlPlaneClient({endpoint, sessionStore: new SessionStore('unused')}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    update: async () => '', openModel: async () => {},
  });
  const home: HomeSummary = {
    id: 'studio', name: 'Studio', householdId: 'family', role: 'owner', lifecycle: 'active',
    configRevision: 10, eventSequence: 25, worldRevision: 3, createdAt: '', updatedAt: '',
    lifecycleStatus: 'queued', appliedLifecycle: 'active', appliedConfigRevision: 6,
  };
  const pause = () => workspace.recordLocalPause(home.id, 'writer', 8);
  pause();
  assert.equal(workspace.pendingLocalPause({...home, id: 'another'}), null);
  assert.equal(workspace.pendingLocalPause(home, 'writer'), 8);
  assert.equal(workspace.pendingLocalPause({...home, appliedConfigRevision: 8}, 'writer'), 8);
  for (const appliedConfigRevision of [8.5, 11, Infinity]) {
    assert.equal(workspace.pendingLocalPause({...home, appliedConfigRevision}), 8);
  }
  assert.equal(workspace.pendingLocalPause({...home, appliedLifecycle: null, appliedConfigRevision: null}), 8);
  assert.equal(workspace.pendingLocalPause({...home, appliedLifecycle: 'shadow', appliedConfigRevision: 8}), null);
  assert.equal(workspace.pendingLocalPause(home), null);
  pause();
  assert.equal(workspace.pendingLocalPause({...home, appliedConfigRevision: 9, lifecycleStatus: 'applied'}), null);
  pause();
  assert.equal(workspace.pendingLocalPause(home, 'replacement'), null);
  assert.equal(workspace.pendingLocalPause(home, 'writer'), null);
  pause();
  assert.equal(workspace.pendingLocalPause({...home, role: 'viewer'}), null);
  pause();
  assert.equal(workspace.pendingLocalPause(home, null), null);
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
