import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {DesktopWorkspace} from '../desktop-workspace.js';
import {HttpControlPlaneClient} from '../services/control-plane.js';
import {SessionStore} from '../services/session-store.js';

const endpoint = 'https://coordinator.test/workspace';
const local = 'https://edge.test';
const token = 'fake-local-owner-grant';
const account = {endpoint, authGeneration:'first-login', tokens:{
  accessToken:'simulated', refreshToken:'simulated-renewal', accessTokenExpiresAt:'2099-01-01', refreshTokenExpiresAt:'2099-02-01',
}};

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lumen-cold-pause-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const credentialStore = {writeLocked: false, readLocked: false, onDenial: false,
    marker: join(root, 'session.json.pause-denials')};
  const store = () => new SessionStore(join(root, 'session.json'), {
    protection:'windows-dpapi-current-user',
    protect:async (_, data) => {
      if (credentialStore.writeLocked) throw new Error('credential writes locked');
      return Buffer.from(data).toString('base64');
    },
    unprotect:async (_, data) => {
      if (credentialStore.readLocked) throw new Error('credential reads locked');
      return Buffer.from(data ?? '', 'base64').toString();
    },
  });
  await store().save(account);
  const home = {id:'north', name:'Reading room', householdId:'family', role:'owner', configRevision:7,
    worldRevision:2, eventSequence:14, lifecycle:'active', appliedLifecycle:'active', appliedConfigRevision:7};
  const delay: {read?: () => Promise<void>; write?: () => Promise<void>} = {};
  const status = {online:true, denied:0, missing:false, writer:'writer-1', dropAfterSelect:false, badList:false,
    lease:true, localWriter:'writer-1', localHome:'north', localRevision:8, mode:'active', localStatus:200,
    lost:false, malformed:false, conflict:false, releaseLost:false, witness:true, delay};
  const writes: string[] = [];
  const reads: string[] = [];
  const network: typeof fetch = async (input, init) => {
    const {origin, pathname} = new URL(String(input));
    if (origin !== local) {
      assert.equal(origin, 'https://coordinator.test');
      if (!status.online) throw new TypeError('unreachable');
      if (status.denied) {
        if (credentialStore.onDenial) credentialStore.readLocked = true;
        return Response.json({error:{code:status.denied === 403 ? 'forbidden' : 'home_not_found'}}, {status:status.denied});
      }
      if (pathname.endsWith('/edge/release') && status.releaseLost) throw new TypeError('lost after release');
      if (pathname.endsWith('/auth/account/delete')) return Response.json({deleted:true});
      if (pathname.endsWith('/homes')) return Response.json(status.badList ? {} : {homes:status.missing ? [] : [home]});
      if (pathname.endsWith('/auth/refresh')) return Response.json(account.tokens);
      if (pathname.endsWith('/runtime')) {
        const result = Response.json({homeId:home.id,home,edge:{id:status.writer,homeId:home.id,state:'online'},
          configRevision:home.configRevision,worldRevision:home.worldRevision,eventSequence:home.eventSequence,
          cameras:[],lights:[],zones:[],occupancy:[]});
        await delay.read?.();
        return result;
      }
      if (status.dropAfterSelect) status.online = false;
      return Response.json(home);
    }
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + token);
    if (pathname === '/api/v2/homes') return Response.json({homes:[home]});
    if (pathname.endsWith('/runtime')) {
      reads.push(pathname);
      await delay.read?.();
      if (status.localStatus !== 200) return Response.json({error:{code:'refused'}}, {status:status.localStatus});
      const paused = status.mode === 'shadow';
      return Response.json({home:{id:status.localHome, name:home.name, lifecycle:status.mode, configRevision:status.localRevision},
        edgeId:status.localWriter,activeLease:status.lease,
        ...(paused && status.witness ? {lifecycleStatus:'local_pause',appliedLifecycle:'shadow',appliedConfigRevision:status.localRevision} : {})});
    }
    if (pathname.endsWith('/lease/release')) {
      status.lease = false;
      return Response.json({active_lease:false, release_attestation:{payload:'test', signature:'test'}});
    }
    assert.equal(pathname, '/api/v2/homes/north/lifecycle');
    assert.equal(init?.method, 'PUT');
    assert.deepEqual(JSON.parse(String(init.body)), {lifecycle:'shadow', edge_id:'writer-1'});
    const revision = Number(headers.get('if-config-revision'));
    const key = headers.get('idempotency-key');
    assert.ok(key);
    writes.push(key);
    const receipt = () => ({id:'north', edgeId:status.localWriter,activeLease:status.lease,
      configRevision:status.localRevision,lifecycle:status.mode});
    if (status.conflict || revision !== status.localRevision) {
      return Response.json({error:{code:'revision_conflict', current:receipt()}}, {status:409});
    }
    status.mode = 'shadow';
    ++status.localRevision;
    await delay.write?.();
    if (status.lost) throw new TypeError('lost reply after commit');
    return Response.json(status.malformed ? {...receipt(),edgeId:'other-writer'} : receipt());
  };
  const client = () => new HttpControlPlaneClient({endpoint, sessionStore:store(), fetchImplementation:network});
  const workspace = () => new DesktopWorkspace(endpoint, {connect:client,studioStream:() => undefined,
    guide:async () => '',stopGuide:async () => {},diagnostics:async () => ({description:'',healthy:true}),openModel:async () => {},
  });
  const first = workspace();
  await first.request('start','','',{});
  await first.request('select','','north',{});
  await first.request('bind','north','',{url:local,token});
  await first.request('overview','north','',{});
  return {first, workspace, status, home, reads, writes, store, client, credentialStore};
}

type Page = Awaited<ReturnType<DesktopWorkspace['request']>>;
function reviewAction(page: Page) {
  const review = page.rows?.flatMap(row => row.actions ?? []).find(action => action.key === 'reviewLocalPause');
  assert.ok(review?.target);
  return review;
}
async function review(workspace: DesktopWorkspace, page: Page) {
  const action = reviewAction(page);
  return workspace.request(action.key, '', action.target ?? '', {});
}
function confirm(workspace: DesktopWorkspace, page: Page) {
  const pause = page.actions?.find(action => action.key === 'confirmLocalPause');
  assert.ok(pause?.target && pause.confirm?.includes('Reading room'));
  return workspace.request(pause.key, '', pause.target, {});
}

for (const direction of ['cold', 'picker', 'restore'] as const) {
  test('bound Owner can review only this writer and pause locally after ' + direction + ' transport loss', async t => {
    const {workspace, status, first, writes, reads, home} = await setup(t);
    const studio = direction === 'picker' ? first : workspace();
    if (direction === 'picker') await studio.request('homes', 'north', '', {});
    status.online = direction === 'restore';
    status.dropAfterSelect = direction === 'restore';
    const page = direction === 'picker' ? await studio.request('select', '', 'north', {}) : await studio.request('start', '', '', {});
    assert.equal(studio.selected, undefined);
    assert.equal(studio.lastSnapshot, undefined);
    assert.doesNotMatch(JSON.stringify(page), /fake-local|simulated|first-login/);
    const current = await review(studio, page);
    assert.equal(reads.at(-1), '/api/v2/homes/north/runtime');
    assert.match(current.description ?? '', /north.*writer-1.*configuration 8/is);
    assert.doesNotMatch(JSON.stringify(current), /fake-local|simulated|first-login/);
    assert.equal(writes.length, 0);
    const applied = await confirm(studio, current);
    assert.match(applied.description ?? '', /confirmed.*Shadow.*9/is);
    assert.equal(studio.lastSnapshot, undefined);
    assert.equal(writes.length, 1);
    assert.equal(writes[0], 'pause-north-8');
    await assert.rejects(confirm(studio, current), /review/i);
    const fresh = workspace();
    const restated = await review(fresh, await fresh.request('start','','',{}));
    assert.match(restated.description ?? '', /Shadow.*9/is);
    assert.ok(!restated.actions?.some(item => item.key === 'confirmLocalPause'));
    assert.equal(writes.length, 1);
    status.online = true;
    status.dropAfterSelect = false;
    home.configRevision = 9;
    home.eventSequence = 15;
    home.appliedLifecycle = 'shadow';
    home.appliedConfigRevision = 9;
    const list = await studio.request('homes', '', '', {});
    assert.match(list.rows?.[0]?.detail ?? '', /Local Shadow/, 'the list alone cannot confirm the writer');
    home.appliedLifecycle = 'active';
    home.appliedConfigRevision = 7;
    await studio.request('select', '', 'north', {});
    assert.ok(studio.selected);
    assert.equal(studio.pendingLocalPause(studio.selected, 'writer-1'), 9);
    home.appliedLifecycle = 'shadow';
    home.appliedConfigRevision = 9;
    await studio.request('overview','north','',{});
    assert.ok(studio.selected);
    assert.equal(studio.pendingLocalPause(studio.selected, 'writer-1'), null);
  });
}

for (const change of ['logout', 'account', 'denied', 'gone', 'removed', 'downgraded', 'rebind', 'replacement', 'expired'] as const) {
  test('another window fences a pending local pause on ' + change, async t => {
    const {workspace, status, writes, home, client, store} = await setup(t);
    const active = workspace();
    const other = client();
    status.online = false;
    const reviewed = await review(active, await active.request('start','','',{}));
    status.online = true;
    switch (change) {
      case 'logout': await store().clear(endpoint); break;
      case 'account': await store().save({...account, authGeneration:'other-login'}); break;
      case 'denied': status.denied = 403; await assert.rejects(other.selectHome('north')); break;
      case 'gone': status.denied = 404; await assert.rejects(other.homeStatus('north')); break;
      case 'removed': status.missing = true; await other.listHomes(); break;
      case 'downgraded': home.role = 'manager'; await other.listHomes(); break;
      case 'rebind': await other.connectLocalEdge('north', local, token); break;
      case 'replacement': status.writer = 'other'; await other.homeStatus('north'); break;
      case 'expired': await store().update(endpoint, s => ({...s,tokens:{...account.tokens,refreshTokenExpiresAt:'2025-01-01'}})); break;
    }
    status.online = false;
    const applied = await confirm(active, reviewed).catch((e:unknown) => active.failure(e));
    assert.doesNotMatch(applied.description ?? '', /confirmed Shadow/);
    assert.equal(writes.length, 0);
    if (change !== 'rebind') {
      const again = workspace();
      const page = await again.request('start','','',{}).catch((e:unknown) => again.failure(e));
      assert.doesNotMatch(JSON.stringify(page), /reviewLocalPause|confirmLocalPause/);
    }
  });
}

test('wrong local state, inactive lease and explicit local denial cannot arm a pause', async t => {
  for (const patch of [{localHome:'south'}, {localWriter:'other'}, {lease:false},
      {localRevision:-3}, {localRevision:Number.MAX_SAFE_INTEGER}, {mode:'unrecognized'}, {localStatus:403}]) {
    const {workspace, status, writes} = await setup(t);
    status.online = false;
    const current = workspace();
    const properties = await current.request('start','','',{});
    Object.assign(status, patch);
    const page = await review(current, properties).catch((e:unknown) => current.failure(e));
    assert.doesNotMatch(JSON.stringify(page), /confirmLocalPause/);
    assert.equal(writes.length, 0);
  }
});

for (const result of ['conflict','lost','malformed'] as const) {
  test('local pause keeps ' + result + ' unconfirmed until reviewed again', async t => {
    const {workspace, status, writes} = await setup(t);
    const current = workspace();
    status.online = false;
    const reviewed = await review(current, await current.request('start','','',{}));
    status[result] = true;
    if (result === 'conflict') status.localRevision = 12;
    const page = await confirm(current, reviewed);
    assert.doesNotMatch(page.description ?? '', /confirmed Shadow/);
    assert.equal(writes.length, 1);
    assert.ok(!page.actions?.some(item => item.key === 'confirmLocalPause'));
    const check = page.actions?.find(item => item.key === 'reviewLocalPause');
    assert.ok(check?.target);
    const latest = await current.request(check.key, '', check.target, {});
    if (result === 'conflict') {
      assert.match(latest.description ?? '', /configuration 12/i);
      status.conflict = false;
      await confirm(current, latest);
      assert.equal(writes.length, 2);
    } else {
      assert.match(latest.description ?? '', /Shadow.*9/is);
      assert.equal(writes.length, 1);
    }
  });
}

for (const reason of ['mismatch', 'denial'] as const) {
  test('another window observing local ' + reason + ' fences a prior review', async t => {
    const {workspace, status, writes} = await setup(t);
    status.online = false;
    const first = workspace();
    const reviewed = await review(first, await first.request('start','','',{}));
    const second = workspace();
    if (reason === 'mismatch') status.localWriter = 'other';
    else status.localStatus = 403;
    await assert.rejects(review(second, await second.request('start','','',{})));
    status.localWriter = 'writer-1';
    status.localStatus = 200;
    const result = await confirm(first, reviewed);
    assert.doesNotMatch(JSON.stringify(result), /reviewLocalPause|confirmLocalPause|Local pause confirmed/);
    assert.equal(writes.length, 0);
  });
}

test('a delayed positive read cannot restore authority after another window learned of denial', async t => {
  const {workspace, status, client, writes} = await setup(t);
  const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  status.delay.read = () => { entered.resolve(); return wait.promise; };
  const pending = client().homeStatus('north');
  await entered.promise;
  status.denied = 403;
  await assert.rejects(client().homeStatus('north'));
  wait.resolve();
  await pending.catch(() => undefined);
  status.online = false;
  const current = workspace();
  const page = await current.request('start','','',{}).catch((e:unknown) => current.failure(e));
  assert.doesNotMatch(JSON.stringify(page), /reviewLocalPause/);
  assert.equal(writes.length, 0);
});

for (const fault of ['read', 'write']) {
test('a denial still fences offline recovery if the credential provider cannot ' + fault, async t => {
  const {workspace, status, writes, client, credentialStore} = await setup(t);
  const current = workspace();
  status.online = false;
  const reviewed = await review(current, await current.request('start','','',{}));
  status.online = true;
  status.denied = 403;
  credentialStore.writeLocked = fault === 'write';
  credentialStore.onDenial = fault === 'read';
  await assert.rejects(client().selectHome('north'));
  assert.match(await readFile(credentialStore.marker, 'utf8'), /^[a-f0-9]{64}\n$/u);
  credentialStore.writeLocked = false;
  credentialStore.readLocked = false;
  status.online = false;
  await confirm(current, reviewed);
  assert.equal(writes.length, 0);
  const reopened = workspace();
  const page = await reopened.request('start','','',{}).catch((e:unknown) => reopened.failure(e));
  assert.doesNotMatch(JSON.stringify(page), /reviewLocalPause/);
  status.online = true;
  status.denied = 0;
  await client().connectLocalEdge('north', local, token);
  status.online = false;
  reviewAction(await workspace().request('start','','',{}));
  await assert.rejects(readFile(credentialStore.marker, 'utf8'), {code:'ENOENT'});
});
}

test('confirmed deletion fences a pending pause even when local cleanup is pending', async t => {
  const {workspace, status, writes, client, credentialStore} = await setup(t);
  const current = workspace();
  status.online = false;
  const reviewed = await review(current, await current.request('start','','',{}));
  status.online = true;
  credentialStore.writeLocked = true;
  const deleting = client();
  assert.equal((await deleting.deleteAccount('review', 'test@example.invalid', 'test', 'test')).cleanupPending, true);
  await assert.rejects(deleting.authenticated(), /Account deleted/);
  assert.match(await readFile(credentialStore.marker, 'utf8'), /^[a-f0-9]{64}\n$/u, 'a retry cannot grow the denial record');
  credentialStore.writeLocked = false;
  status.online = false;
  await confirm(current, reviewed);
  assert.equal(writes.length, 0);
});

test('a denied property cannot gain offline authority from a delayed first bind', async t => {
  const {workspace, status, store, client} = await setup(t);
  await store().save(account);
  const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  status.delay.read = () => { entered.resolve(); return wait.promise; };
  const pending = client().connectLocalEdge('north', local, token);
  await entered.promise;
  status.denied = 403;
  await assert.rejects(client().selectHome('north'));
  wait.resolve();
  await assert.rejects(pending, /changed/);
  status.online = false;
  const current = workspace();
  const page = await current.request('start','','',{}).catch((e:unknown) => current.failure(e));
  assert.doesNotMatch(JSON.stringify(page), /reviewLocalPause/);
});

test('prior review cannot follow navigation to another screen', async t => {
  const {workspace, status, writes} = await setup(t);
  const current = workspace();
  status.online = false;
  const reviewed = await review(current, await current.request('start','','',{}));
  await current.request('account','','',{});
  await assert.rejects(confirm(current, reviewed), /review/i);
  assert.equal(writes.length, 0);
});

test('an offline review expires after two minutes without sending a command', async t => {
  const {workspace, status, writes} = await setup(t);
  status.online = false;
  const current = workspace();
  const reviewed = await review(current, await current.request('start','','',{}));
  const later = performance.now() + 120_000;
  t.mock.method(performance, 'now', () => later);
  const page = await confirm(current, reviewed);
  assert.match(page.description ?? '', /expired/);
  assert.ok(page.actions?.some(item => item.key === 'reviewLocalPause'));
  assert.equal(writes.length, 0);
});

test('a lost remote release acknowledgement retires a pending offline review', async t => {
  const {workspace, status, writes, client, store} = await setup(t);
  status.online = false;
  const current = workspace();
  const reviewed = await review(current, await current.request('start','','',{}));
  status.online = true;
  status.releaseLost = true;
  await assert.rejects(client().releaseEdge('north', 7), /Could not reach/);
  assert.equal(status.lease, false);
  const binding = (await store().load(endpoint)).localEdges?.north;
  assert.ok(binding && binding.pause === null, 'retain a local connection for the release retry');
  await confirm(current, reviewed);
  assert.equal(writes.length, 0);
});

test('a stale local reply cannot confirm a pause or arm the next one after sign-out', async t => {
  for (const stage of ['read','write'] as const) {
    const {workspace, status, writes, store} = await setup(t);
    const current = workspace();
    status.online = false;
    const page = await current.request('start','','',{});
    const previous = stage === 'write' ? await review(current, page) : undefined;
    const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    status.delay[stage] = () => { entered.resolve(); return wait.promise; };
    const pending = previous ? confirm(current, previous) : review(current, page);
    await entered.promise;
    await store().clear(endpoint);
    wait.resolve();
    const result = await pending.catch((err: unknown) => current.failure(err));
    assert.doesNotMatch(JSON.stringify(result), /confirmLocalPause|Local pause confirmed/);
    assert.equal(writes.length, stage === 'write' ? 1 : 0);
  }
});

test('legacy bindings require matching online and local writer evidence before offline review', async t => {
  const {workspace, status, store, client, writes} = await setup(t);
  await store().update(endpoint, session => ({...session, localEdges:{north:{endpoint:local,token}}}));
  const check = async () => {
    const current = workspace();
    status.online = false;
    const page = await current.request('start','','',{}).catch((e:unknown) => current.failure(e));
    status.online = true;
    return JSON.stringify(page).includes('reviewLocalPause');
  };
  assert.equal(await check(), false, 'a token and endpoint alone are insufficient');
  status.localWriter = 'other';
  await client().homeStatus('north');
  assert.equal(await check(), false);
  await assert.rejects(client().connectLocalEdge('north', local, token), /writer/);
  status.localWriter = 'writer-1';
  await client().homeStatus('north');
  assert.equal(await check(), true);
  assert.equal(writes.length, 0);
});

test('malformed or rejected coordinator reads never open local recovery', async t => {
  const {workspace, status, writes} = await setup(t);
  status.badList = true;
  const current = workspace();
  await assert.rejects(current.request('start','','',{}), /property list/);
  status.badList = false;
  for (status.denied of [503, 404, 403]) {
    const installed = workspace();
    const result = await installed.request('start','','',{}).catch((error:unknown) => installed.failure(error));
    assert.doesNotMatch(JSON.stringify(result), /reviewLocalPause|confirmLocalPause/);
  }
  status.online = false;
  const result = await current.request('start','','',{}).catch((error:unknown) => current.failure(error));
  assert.doesNotMatch(JSON.stringify(result), /reviewLocalPause|confirmLocalPause/);
  assert.equal(writes.length, 0);
});

test('losing access-token renewal keeps local Owner recovery within the same sign-in', async t => {
  const {workspace, store, status, writes, client} = await setup(t);
  await store().update(endpoint, session => ({...session,
    tokens:{...account.tokens, accessTokenExpiresAt:'2025-01-01'}}));
  status.online = false;
  const current = workspace();
  const reviewed = await review(current, await current.request('start','','',{}));
  status.online = true;
  await client().listHomes();
  status.online = false;
  const result = await confirm(current, reviewed);
  assert.match(result.description ?? '', /Local pause confirmed/);
  assert.equal(writes.length, 1);
});

test('a reported Shadow mode alone is not a local pause receipt', async t => {
  const {workspace, status, writes, home} = await setup(t);
  status.online = false;
  status.mode = 'shadow';
  status.witness = false;
  const current = workspace();
  const result = await review(current, await current.request('start','','',{}));
  assert.match(result.description ?? '', /Shadow/);
  assert.doesNotMatch(result.description ?? '', /Local pause confirmed/);
  assert.ok(!result.actions?.some(item => item.key === 'confirmLocalPause'));
  status.online = true;
  const list = await current.request('homes','','',{});
  assert.doesNotMatch(list.rows?.[0]?.detail ?? '', /Local Shadow/);
  assert.equal(home.configRevision, 7);
  assert.equal(writes.length, 0);
});
