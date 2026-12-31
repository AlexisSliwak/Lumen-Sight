import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import {CloudLink} from '../services/cloud.js';
import {DeviceIdentity} from '../services/device-identity.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore, IdempotencyConflictError} from '../services/store.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-command-replay-'));
  const path = join(directory, 'edge.sqlite');
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 9).toString('base64'));
  let store = new EdgeStore(path);
  let runtime = new EdgeRuntime({edgeId: 'edge-1', store, secrets});
  runtime.syncHome({id: 'home-1', name: 'Home', lifecycle: 'shadow',
    worldRevision: 1, configRevision: 0, eventSequence: 0});
  store.upsertLight({homeId: 'home-1', id: 'fixture-1', name: 'First',
    entityId: 'light.first', zoneIds: [], outside: false, allowInferredOccupancy: false,
    managed: false, desiredOn: false, reportedState: 'off', overrideMode: 'auto',
    connected: true, lastReason: 'none', observedAt: 1});
  t.after(() => {
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return {directory, secrets, store, runtime, restart: () => {
    runtime.stop();
    store.close();
    store = new EdgeStore(path);
    runtime = new EdgeRuntime({edgeId: 'edge-1', store, secrets});
    return {store, runtime};
  }};
}

test('a restarted controller restores the original deadline and retires superseded timers', async t => {
  const {runtime, restart} = fixture(t);
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10_000});
  const options = {returnToAuto: '15m'} as const;
  const receipt = await runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'first-hold', options);
  assert.equal(receipt.overrideUntil, 910_000);
  t.mock.timers.tick(60_000);
  const next = restart();
  next.runtime.start();
  const current = () => next.store.light('home-1', 'fixture-1');
  assert.deepEqual(await next.runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'first-hold', options), receipt);
  t.mock.timers.tick(839_999);
  assert.equal(current()?.overrideId, receipt.overrideId);
  t.mock.timers.tick(1);
  assert.equal(current()?.overrideMode, 'auto');
  await next.runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'second-hold', options);
  const indefinite = await next.runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'indefinite');
  t.mock.timers.tick(900_000);
  assert.deepEqual(current(), indefinite);
  await assert.rejects(next.runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'second-hold',
    {returnToAuto: '4h'}), IdempotencyConflictError);
});

test('a reviewed batch leaves newer local overrides untouched across retries', async t => {
  const {runtime, store} = fixture(t);
  const one = await runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'review-first');
  assert.ok(one.overrideId);
  store.upsertLight({...one, id: 'second', entityId: 'light.other', overrideId: 'wall',
    overrideMode: 'external_override'});
  const review = [{id: one.id, mode: 'forced_off', overrideId: one.overrideId},
    {id: 'second', mode: 'external_override', overrideId: 'wall'}] as const;
  await assert.rejects(runtime.resumeOverrides('home-1', review, 'bulk-review', 1), /revision conflict/i);
  const newer = await runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'new-local-hold');
  await runtime.resumeOverrides('home-1', review, 'bulk-review', 0);
  assert.deepEqual(store.light('home-1', one.id), newer);
  assert.equal(store.light('home-1', 'second')?.overrideMode, 'auto');
  const second = await runtime.setManualMode('home-1', 'second', 'forced_on', 'later-force');
  await runtime.resumeOverrides('home-1', review, 'bulk-review', 0);
  assert.deepEqual(store.light('home-1', 'second'), second);
  await assert.rejects(runtime.resumeOverrides('home-1', review.slice(1), 'bulk-review', 0), IdempotencyConflictError);
});

test('completed manual retries reject changed content, target, home, and operation', async (t) => {
  const {runtime, store} = fixture(t);
  const receipt = await runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'manual-command');
  const before = runtime.snapshot('home-1');
  assert.deepEqual(await runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'manual-command'), receipt);
  for (const operation of [
    () => runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'manual-command'),
    () => runtime.setManualMode('home-1', 'missing-light', 'forced_on', 'manual-command'),
    () => runtime.setManualMode('missing-home', 'fixture-1', 'forced_on', 'manual-command'),
    () => runtime.updateLight('home-1', 'fixture-1', {outside: true}, 'manual-command', 0),
  ]) await assert.rejects(operation(), IdempotencyConflictError);
  assert.deepEqual(runtime.snapshot('home-1'), before);
  await runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'fresh-command');
  assert.equal(store.lights('home-1')[0]?.desiredOn, false);
});

test('in-flight retries share one operation only when their requests match', async (t) => {
  const {runtime} = fixture(t);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  runtime.attachCore({mode: async () => { calls += 1; await gate.promise; },
    clear: async () => {}, reported: async () => {}, reconcile: async () => {}});
  const first = runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'pending-command');
  const replay = runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'pending-command');
  try {
    await assert.rejects(runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'pending-command'),
      IdempotencyConflictError);
    assert.equal(calls, 1);
    assert.equal(runtime.snapshot('home-1').lights[0]?.overrideMode, 'auto',
      'an unacknowledged native command must not publish a new mode');
  } finally {
    gate.resolve();
    assert.deepEqual(await replay, await first);
  }
  assert.equal(runtime.snapshot('home-1').lights[0]?.overrideMode, 'forced_on');
});

test('persistent replay survives a restart and object reordering but rejects a changed revision', async (t) => {
  const initial = fixture(t);
  const receipt = await initial.runtime.updateLight('home-1', 'fixture-1',
    {outside: true, managed: false}, 'configuration-command', 0);
  const before = initial.runtime.snapshot('home-1');
  const {runtime} = initial.restart();
  assert.deepEqual(await runtime.updateLight('home-1', 'fixture-1',
    {managed: false, outside: true}, 'configuration-command', 0), receipt);
  await assert.rejects(runtime.updateLight('home-1', 'fixture-1',
    {managed: false, outside: true}, 'configuration-command', 1), IdempotencyConflictError);
  assert.deepEqual(runtime.snapshot('home-1'), before);
});

test('legacy or malformed command receipts cannot claim a successful mutation', async (t) => {
  const {runtime, store} = fixture(t);
  store.recordCommand('legacy-command', 'home-1', {overrideMode: 'forced_on'});
  const read = store.commandResult.bind(store);
  store.commandResult = (key) => key === 'malformed-command' ? '{' : read(key);
  for (const key of ['legacy-command', 'malformed-command']) {
    await assert.rejects(runtime.setManualMode('home-1', 'fixture-1', 'forced_off', key),
      IdempotencyConflictError);
  }
  assert.equal(store.lights('home-1')[0]?.overrideMode, 'auto');
});

test('camera receipt fingerprints distinguish credentials without storing them', async (t) => {
  const {runtime, store} = fixture(t);
  const input = {name: 'Camera', kind: 'rtsp',
    address: 'rtsp://private-user:private-password@192.0.2.10/live', password: 'separate-password'} as const;
  await runtime.connectCamera('home-1', input, 'camera-credentials', 0);
  const receipt = store.commandResult('camera-credentials');
  assert.ok(receipt);
  for (const secret of ['private-user', 'private-password', 'separate-password']) {
    assert.equal(receipt.includes(secret), false);
  }
  await assert.rejects(runtime.connectCamera('home-1', {...input, password: 'changed-password'},
    'camera-credentials', 0), IdempotencyConflictError);
});

test('the local API reports changed-content reuse as HTTP 409 idempotency_conflict', async (t) => {
  const {runtime, directory, secrets} = fixture(t);
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'frames'));
  const api = new EdgeApi({runtime, captures, identity: await DeviceIdentity.loadOrCreate(secrets),
    bearerToken: 'edge-admin-token', host: '127.0.0.1', port: 0});
  try {
    const address = await api.listen();
    const endpoint = `http://${address.host}:${address.port}/api/v2/homes/home-1/lights/fixture-1/set`;
    const send = (mode: string) => fetch(endpoint, {method: 'POST',
      headers: {authorization: 'Bearer edge-admin-token', 'content-type': 'application/json',
        'idempotency-key': 'http-manual-command'}, body: JSON.stringify({mode})});
    const first = await send('forced_on');
    assert.equal(first.status, 200);
    const receipt: unknown = await first.json();
    const duplicate = await send('forced_on');
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), receipt);
    const changed = await send('forced_off');
    assert.equal(changed.status, 409);
    assert.match(JSON.stringify(await changed.json()), /"code":"idempotency_conflict"/u);
    assert.equal(runtime.snapshot('home-1').lights[0]?.overrideMode, 'forced_on');
    const hold = (choice: string, action = 'hold') => fetch(new URL(action, endpoint), {method: 'POST',
      headers: {authorization: 'Bearer edge-admin-token', 'content-type': 'application/json',
        'idempotency-key': 'http-temporary-hold'}, body: JSON.stringify({mode: 'forced_off', return_to_auto: choice})});
    assert.equal((await hold('unknown')).status, 400);
    assert.equal((await hold('1h', 'set')).status, 400);
    assert.equal((await hold('when_empty')).status, 400);
    const before = Date.now();
    const held = await hold('1h');
    assert.equal(held.status, 200);
    const until = runtime.snapshot('home-1').lights[0]?.overrideUntil;
    assert.ok(typeof until === 'number' && until >= before + 3_600_000 && until <= Date.now() + 3_600_000);
    assert.deepEqual(await (await hold('1h')).json(), await held.json());
  } finally {
    await api.close();
    captures.close();
  }
});

test('local pause verifies the writer and offers the current revision only on a scoped conflict', async t => {
  const {runtime, directory, secrets, store} = fixture(t);
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'frames'));
  const api = new EdgeApi({runtime, captures, identity: await DeviceIdentity.loadOrCreate(secrets),
    bearerToken: 'edge-admin-token', host: '127.0.0.1', port: 0});
  try {
    const address = await api.listen();
    const target = `http://${address.host}:${address.port}/api/v2/homes/home-1/lifecycle`;
    const pause = (edgeId: string, revision: number) => fetch(target, {
      method: 'PUT', headers: {authorization: 'Bearer edge-admin-token', 'content-type': 'application/json',
        'idempotency-key': `pause-home-1-${revision}`, 'if-config-revision': String(revision)},
      body: JSON.stringify({lifecycle: 'shadow', edge_id: edgeId}),
    });
    runtime.setActiveLease(true);
    const mismatch = await pause('former-edge', 0);
    assert.equal(mismatch.status, 409);
    assert.equal(store.commandResult('pause-home-1-0'), undefined);
    const first = await pause('edge-1', 0);
    assert.equal(first.status, 200);
    const receipt = await first.json();
    assert.ok(receipt && typeof receipt === 'object' && 'edge_id' in receipt && receipt.edge_id === 'edge-1' &&
      'active_lease' in receipt && receipt.active_lease === true);
    assert.deepEqual(await (await pause('edge-1', 0)).json(), receipt);
    runtime.setLifecycle('home-1', 'draft', 1);
    const stale = await pause('edge-1', 0);
    assert.equal(stale.status, 409);
    const conflict = await stale.json();
    assert.ok(conflict && typeof conflict === 'object' && 'error' in conflict && conflict.error &&
      typeof conflict.error === 'object' && 'current' in conflict.error);
    assert.deepEqual(conflict.error.current, {id: 'home-1', edge_id: 'edge-1', active_lease: true, config_revision: 2});
    assert.equal(store.home('home-1')?.lifecycle, 'draft');
    assert.equal((await pause('edge-1', 2)).status, 200);
    runtime.releaseAuthority('home-1');
    const released = await pause('edge-1', 2);
    assert.equal(released.status, 409);
    assert.doesNotMatch(await released.text(), /"current"/u);
  } finally {
    await api.close();
    captures.close();
  }
});

test('local edge enum validation rejects malformed requests before persistence or actuation', async (t) => {
  const {runtime, store, directory, secrets} = fixture(t);
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'frames'));
  const api = new EdgeApi({runtime, captures, identity: await DeviceIdentity.loadOrCreate(secrets),
    bearerToken: 'edge-admin-token', host: '127.0.0.1', port: 0});
  let nativeCalls = 0;
  runtime.attachCore({mode: async () => { nativeCalls += 1; },
    reported: async () => {}, clear: async () => {}, reconcile: async () => {}});
  try {
    const address = await api.listen();
    const origin = `http://${address.host}:${address.port}`;
    const before = runtime.snapshot('home-1');
    const events = store.pendingEvents();
    const send = (path: string, method: string, body: unknown) => fetch(`${origin}${path}`, {
      method, headers: {authorization: 'Bearer edge-admin-token', 'content-type': 'application/json',
        'idempotency-key': 'enum-validation-retry'}, body: JSON.stringify(body),
    });
    for (const value of ['bogus', '', null, 1, {}, []]) {
      for (const [path, method, body] of [
        ['/api/v2/homes/home-1/lights/fixture-1/set', 'POST', {mode: value}],
        ['/api/v2/homes/home-1/lifecycle', 'PUT', {lifecycle: value}],
        ['/api/v2/homes', 'POST', {home_id: 'new-home', name: 'New', lifecycle: value}],
      ] as const) {
        const response = await send(path, method, body);
        assert.equal(response.status, 400, `${path}: ${JSON.stringify(value)}`);
        await response.json();
      }
      // JavaScript consumers also reach the runtime without TypeScript guarantees.
      assert.throws(() => Reflect.apply(runtime.upsertHome, runtime,
        [{id: 'new-home', name: 'New', lifecycle: value}]), /Home lifecycle/u);
      assert.throws(() => Reflect.apply(runtime.syncHome, runtime,
        [{...before.home, lifecycle: value}]), /Home lifecycle/u);
      assert.throws(() => Reflect.apply(runtime.setLifecycle, runtime,
        ['home-1', value]), /Home lifecycle/u);
      await assert.rejects(async () => Reflect.apply(runtime.setManualMode, runtime,
        ['home-1', 'fixture-1', value, 'enum-validation-retry']), /Manual light mode/u);
    }
    const external = await send('/api/v2/homes/home-1/lights/fixture-1/set', 'POST', {mode: 'external_override'});
    assert.equal(external.status, 400);
    await external.json();
    assert.deepEqual(runtime.snapshot('home-1'), before);
    assert.equal(store.home('new-home'), undefined);
    assert.deepEqual(store.pendingEvents(), events);
    assert.equal(store.commandResult('enum-validation-retry'), undefined);
    assert.equal(nativeCalls, 0);
    const valid = await send('/api/v2/homes/home-1/lights/fixture-1/set', 'POST', {mode: 'forced_on'});
    assert.equal(valid.status, 200, 'a rejected request must not consume its idempotency key');
    await valid.json();
    assert.equal(runtime.snapshot('home-1').lights[0]?.overrideMode, 'forced_on');
    assert.equal(nativeCalls, 1);
  } finally {
    await api.close();
    captures.close();
  }
});

test('cloud replay verifies requests and cannot bypass the local camera-pairing restriction', async (t) => {
  const {runtime, store} = fixture(t);
  const cloud = new CloudLink(store, {endpoint: 'wss://example.invalid', edgeId: 'edge-1', sessionToken: 'unused'});
  cloud.sendControl = async (message) => { cloud.emit('test-control', message); };
  let calls = 0;
  new EdgeCommandRouter(cloud, runtime, store, {discoverCameras: async () => { calls += 1; return []; }});
  const send = async (action: string, payload: Record<string, unknown>, homeId = 'home-1', revision = 0) => {
    const reply = once(cloud, 'test-control');
    cloud.emit('command', {type: 'command', home_id: homeId, idempotency_key: 'cloud-discovery-command',
      expected_config_revision: revision, command: {action, payload}});
    const [result]: unknown[] = await reply;
    return result;
  };
  const receipt = await send('camera.discover', {});
  assert.match(JSON.stringify(receipt), /"ok":true/u);
  assert.deepEqual(await send('camera.discover', {}), receipt);
  for (const response of [
    await send('camera.discover', {changed: true}),
    await send('camera.discover', {}, 'missing-home'),
    await send('camera.discover', {}, 'home-1', 1),
    await send('lifecycle.set', {lifecycle: 'shadow'}),
    await send('light.mode', {light_id: 'fixture-1', mode: 'forced_on'}),
  ]) assert.match(JSON.stringify(response), /"code":"idempotency_conflict"/u);
  assert.match(JSON.stringify(await send('camera.connect', {})), /"code":"local_pairing_required"/u);
  assert.equal(calls, 1);
  assert.equal(runtime.snapshot('home-1').lights[0]?.overrideMode, 'auto');
});
