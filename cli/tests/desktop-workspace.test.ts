import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {HomeSummary} from '../../shared/contracts.js';
import {runningNotes} from '../../shared/releases.js';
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
      signingSecret: 'local-test-signing-key-for-desktop-workspace', allowInMemoryDependencies: true, inferenceWorkerSecret: 'test-worker'},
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
  let archive = '';
  const links: string[] = [];
  const workspace = new DesktopWorkspace(endpoint, {
    saveAccount: async value => { archive = value; return 'private.json'; },
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    browse: url => links.push(url), saveSnapshot: async () => 'status.json',
    settings: async (key, target) => key === 'install'
      ? {title: 'Installer', description: 'Opening ' + target}
      : {title: 'Settings', actions: [{key: 'install', label: 'Open update installer', target: 'reviewed-digest', confirm: 'Open?'}]},
    openModel: async (id, address) => { opened.push([id, address]); },
  });
  context.after(() => workspace.close());
  const application = await workspace.request('tools', '', '', {});
  assert.match(application.description ?? '', /LumenSight Editor · Stable v/u);
  assert.ok(application.actions?.some(item => item.key === 'notes'));
  assert.ok(application.actions?.some(item => item.key === 'idea'));
  assert.ok(application.actions?.some(item => item.key === 'bug'));
  assert.equal(application.actions?.some(item => item.key === 'install'), false);
  assert.equal((await workspace.request('notes', '', '', {})).description, runningNotes);
  const available = await workspace.request('check', '', '', {});
  const install = available.actions?.find(item => item.key === 'install');
  assert.ok(install?.target && install.confirm);
  assert.equal((await workspace.request('install', '', install.target, {})).description, 'Opening reviewed-digest');
  const credentials = {email: 'owner@desktop.test', password: 'fixture-only-password'};
  const account = await workspace.request('start', '', '', {});
  assert.equal(account.title, 'Account');
  assert.ok(account.actions?.some(action => action.key === 'restartEnrollment' && action.confirm));
  const enrollment = await workspace.request('register', '', '', {...credentials, household: 'Test household'});
  const setup = cleanupFails ? enrollment : await workspace.request('restartEnrollment', '', '', credentials);
  const secret = setup.description?.split('\n')[1];
  if (!cleanupFails) assert.ok(secret !== enrollment.description?.split('\n')[1]);
  assert.ok(secret);
  const code = generateTotp(secret);
  await workspace.request('verify', '', '', {...credentials, code});
  const homes = await workspace.request('homes', '', '', {});
  assert.deepEqual(homes.rows, []);
  const home = (await workspace.request('create', '', '', {name: 'North'})).home;
  assert.ok(home);
  assert.equal((await session.load(endpoint)).selectedHomeId, home);
  const studio = new DesktopWorkspace(endpoint, {
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    studioStream: () => undefined, guide: async () => '', stopGuide: async () => {},
    diagnostics: async () => ({description: '', healthy: true}), openModel: async () => {},
  });
  context.after(() => studio.close());
  const restored = await studio.request('start', '', '', {});
  assert.equal(restored.home, home);
  assert.equal(studio.lastSnapshot?.homeId, home);
  assert.equal((await studio.request('homes', home, '', {})).home, '');
  assert.equal((await studio.request('homes', '', '', {})).title, 'Properties');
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
  if (!cleanupFails) {
    // Drop each first successful response after the real coordinator commits it.
    const replies: (string | null)[] = [];
    const client = () => new HttpControlPlaneClient({endpoint, sessionStore: session,
      fetchImplementation: async (url, init) => {
        const response = await fetch(url, init);
        if (response.ok && String(url).includes('/invitations')) {
          replies.push(response.headers.get('Idempotency-Replayed'));
          if (replies.length % 2 === 1) {
            await response.body?.cancel();
            throw new TypeError('fetch failed');
          }
        }
        return response;
      }});
    const family = workspace.selected.householdId;
    await assert.rejects(client().inviteMember(family, credentials.email, 'owner'), /unconfirmed/);
    const {invitationCode: invitation} = await client().inviteMember(family, credentials.email, 'owner');
    await assert.rejects(client().acceptInvitation(invitation), /unconfirmed/);
    await client().acceptInvitation(invitation);
    assert.deepEqual(replies, ['false', 'true', 'false', 'true']);
  }
  const pendingAt = workspace.selected.configRevision + 1;
  workspace.recordLocalPause(home, 'original-controller', pendingAt);
  const paused = await workspace.request('homes', home, '', {});
  assert.match(paused.rows?.[0]?.detail ?? '', /Last opened/);
  assert.match(paused.rows?.[0]?.detail ?? '', /Local Shadow .*Awaiting sync/);
  await workspace.request('select', '', home, {});
  await workspace.request('logout', home, '', {});
  await assert.rejects(workspace.request('device', '', '', {}), /another server/);
  assert.deepEqual(links, []);
  await assert.rejects(workspace.request('pair', '', '', {}), /select a property/i);
  assert.equal((await session.load(endpoint)).tokens, undefined);
  await workspace.request('login', '', '', {...credentials, code});
  const list = await workspace.request('homes', '', '', {});
  assert.equal(list.rows?.[0]?.actions?.[0]?.target, home);
  assert.doesNotMatch(list.rows?.[0]?.detail ?? '', /Local Shadow/);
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

test('local Shadow survives stale cloud data only for its original property and controller', () => {
  const workspace = new DesktopWorkspace('https://example.test', {
    connect: endpoint => new HttpControlPlaneClient({endpoint, sessionStore: new SessionStore('unused')}),
    guide: async () => '', stopGuide: async () => {}, diagnostics: async () => ({description: '', healthy: true}),
    openModel: async () => {},
  });
  const home: HomeSummary = {
    id: 'studio', name: 'Studio', householdId: 'family', role: 'owner', lifecycle: 'active',
    configRevision: 10, eventSequence: 25, worldRevision: 3, createdAt: '', updatedAt: '',
    lifecycleStatus: 'queued', appliedLifecycle: 'active', appliedConfigRevision: 6,
  };
  const pause = () => workspace.recordLocalPause(home.id, 'writer', 8, home.eventSequence);
  pause();
  assert.equal(workspace.pendingLocalPause({...home, eventSequence: 24}, 'previous-writer'), 8);
  assert.equal(workspace.pendingLocalPause({...home, eventSequence: 24, role: 'viewer'}), 8);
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
