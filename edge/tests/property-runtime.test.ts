import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {create as createTar} from 'tar';
import {EdgeRuntime} from '../runtime.js';
import {materializeActiveWorld, prepareActiveWorld} from '../services/active-world.js';
import {AuthoredWorldService} from '../services/authored-world.js';
import {CloudLink} from '../services/cloud.js';
import {EdgeCommandRouter} from '../services/edge-command-router.js';
import {OnvifClient} from '../services/onvif.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';
import {WorldCache} from '../services/world-cache.js';
import type {ActiveWorldConfiguration} from '../services/world-configuration.js';

const world: ActiveWorldConfiguration = {
  schemaVersion: 3, propertyBoundaryConfirmed: true, portals: [],
  sections: [{id: 'hall', confirmed: true, coverage: 'covered', occupancyPolicy: 'direct_visibility_only'}],
  cameras: [{id: 'camera-logical', sourceBindingId: 'cam', calibration: 'calibrated'}],
  fixtures: [{id: 'lamp', entityBindingId: 'light.desk', managed: true, zoneIds: ['desk'], location: 'indoor'}],
  zones: [{id: 'desk', sectionId: 'hall', confirmed: true, fixtureIds: ['lamp']}],
};

const markers = [
  {imageX: 100, imageY: 300, worldX: 1, worldZ: 1},
  {imageX: 300, imageY: 300, worldX: 3, worldZ: 1},
  {imageX: 300, imageY: 500, worldX: 3, worldZ: 3},
  {imageX: 100, imageY: 500, worldX: 1, worldZ: 3},
  {imageX: 100, imageY: 200, worldX: 1, worldZ: 1, worldY: 1},
  {imageX: 300, imageY: 200, worldX: 3, worldZ: 1, worldY: 1},
  {imageX: 100, imageY: 400, worldX: 1, worldZ: 3, worldY: 1},
];
const calibrationCommand = {camera_id: 'cam', floor_y: 0, forward_world: [0, 0, 1],
  correspondences: markers.map(point => ({image_x: point.imageX, image_y: point.imageY,
    world_x: point.worldX, world_z: point.worldZ, ...('worldY' in point ? {world_y: point.worldY} : {})}))};
const source = {cameraId: 'cam', kind: 'rtsp' as const, name: 'Camera',
  address: 'rtsp://operator:secret@private-camera.invalid/live?token=private-query'};
const off = {entityId: 'light.desk', name: 'Desk', reportedState: 'off' as const, connected: true, observedAt: 1};
const demand = [{zoneId: 'desk', active: true, reason: 'direct_visibility' as const}];
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-property-'));
  const path = join(directory, 'edge.sqlite');
  const store = new EdgeStore(path);
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 3).toString('base64'));
  const commands: boolean[] = [];
  const ha = Object.assign(new EventEmitter(), {
    connected: true,
    disconnect() {},
    lightCandidates: async () => [off],
    setLight: async (entityId: string, on: boolean) => {
      assert.equal(entityId, 'light.desk');
      commands.push(on);
    },
  });
  const runtime = new EdgeRuntime({store, secrets, edgeId: 'writer', homeAssistant: ha});
  runtime.upsertHome({id: 'home', name: 'Property', lifecycle: 'shadow'});
  runtime.setActiveLease(true);
  runtime.setWorldConfiguration('home', world);
  const cloud = new CloudLink(store, {endpoint: 'wss://example.invalid/api/v2/events',
    edgeId: 'writer', sessionToken: 'local-test'});
  cloud.sendControl = async value => {cloud.emit('test-result', value);};
  cloud.sendRuntimeSnapshot = async () => {cloud.emit('runtime-snapshot-ack', 'home');};
  new EdgeCommandRouter(cloud, runtime, store);
  const send = async (action: string, key: string, revision: number, payload: unknown) => {
    const result = once(cloud, 'test-result');
    cloud.emit('command', {home_id: 'home', idempotency_key: key,
      expected_config_revision: revision, command: {action, payload}});
    const [value]: unknown[] = await result;
    assert.ok(value && typeof value === 'object' && 'ok' in value && 'config_revision' in value);
    return value;
  };
  const bind = async () => await runtime.connectCamera('home', source, 'source-connection', 0);
  const prepare = async () => {
    await bind();
    await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'survey-camera', 0);
    await runtime.addLights('home', [{entityId: off.entityId, lightId: 'fixture'}], 'select-lamp', 1);
    await runtime.updateLight('home', 'fixture', {zoneIds: ['desk'], managed: true}, 'assign-lamp', 2);
    assert.deepEqual(runtime.activationBlockers('home'), []);
  };
  t.after(() => {runtime.stop(); store.close(); rmSync(directory, {recursive: true, force: true});});
  return {store, secrets, runtime, commands, ha, cloud, send, bind, prepare, directory, path};
}

test('a hold returns to Auto exactly once offline and waits for fresh demand after expiry', async t => {
  const {prepare, runtime, send, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 20_000});
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', []);
  const hold = {light_id: 'fixture', mode: 'forced_on', override_id: 'chosen', override_until: 21_000};
  const result = await send('light.hold', 'temporary-on', 4, hold);
  assert.equal(result.ok, true);
  assert.deepEqual(commands, [true]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 20_001});
  const current = () => store.light('home', 'fixture');
  t.mock.timers.tick(999);
  assert.equal(current()?.overrideMode, 'forced_on');
  assert.equal(current()?.overrideUntil, 21_000);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(current()?.overrideMode, 'auto');
  assert.equal(current()?.overrideUntil, undefined);
  assert.equal(current()?.overrideId, undefined);
  assert.equal(current()?.reportedState, 'on');
  await runtime.reconcileLights();
  runtime.applyCoreFrame('home', [], demand, {}, 'missing');
  assert.deepEqual(commands, [true], 'expiry must not replay the forced value');
  runtime.applyCoreFrame('home', [], [], {}, 'fresh');
  assert.deepEqual(commands, [true], 'the reconnect already reported off');
  assert.equal((await send('light.hold', 'temporary-on', 4, hold)).ok, true);
  assert.equal((await send('light.hold', 'temporary-on', 4, {...hold, override_until: 31_000})).ok, false);
  assert.equal(current()?.overrideMode, 'auto');
  assert.equal((await send('light.hold', 'arrived-late', 4, hold)).ok, true);
  assert.equal(current()?.overrideMode, 'auto');
  assert.deepEqual(commands, [true]);
});

test('a wall switch stays manual by default and an opted-in change starts its own timer', async t => {
  const {prepare, runtime, send, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_000});
  const current = () => store.light('home', 'fixture');
  const on = {...off, reportedState: 'on' as const, observedAt: 2};
  await runtime.observeLightState(on);
  assert.equal(current()?.overrideMode, 'external_override');
  assert.equal(current()?.overrideUntil, undefined);
  assert.equal((await send('light.wall_switch', 'choose-return', 3,
    {light_id: 'fixture', wall_switch_return: '15m'})).ok, true);
  assert.equal(current()?.overrideUntil, undefined, 'opting in must not change an existing override');
  await runtime.setManualMode('home', 'fixture', 'auto', 'clear-wall');
  await runtime.applyZoneDemand('home', []);
  await runtime.observeLightState({...off, observedAt: 3});
  await runtime.observeLightState({...on, observedAt: 4});
  assert.equal(current()?.overrideUntil, 901_000);
  t.mock.timers.tick(900_000);
  await settle();
  assert.equal(current()?.overrideMode, 'auto');
  assert.equal(current()?.wallSwitchReturn, '15m');
  assert.deepEqual(commands, [], 'Shadow never actuates');
});

test('empty-room release needs a fresh, confident zero in every mapped section', async t => {
  const {prepare, runtime, send, store} = fixture(t);
  await prepare();
  const [light] = runtime.lights('home');
  assert.ok(light);
  runtime.setWorldConfiguration('home', {...world,
    sections: [...world.sections, {id: 'other', confirmed: true, coverage: 'covered', occupancyPolicy: 'direct_visibility_only'}],
    zones: [...world.zones, {id: 'second', sectionId: 'other', confirmed: true, fixtureIds: ['lamp']}],
    fixtures: world.fixtures.map(item => ({...item, zoneIds: ['desk', 'second']}))});
  store.upsertLight({...light, zoneIds: ['desk', 'second']});
  const current = () => store.light('home', 'fixture');
  assert.equal((await send('light.hold', 'quiet-time', 3,
    {light_id: 'fixture', mode: 'forced_off', override_id: 'stay', override_until: 'when_empty'})).ok, true);
  const hall = {homeId: 'home', sectionId: 'hall', name: 'Hall', count: 0,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 0};
  const other = {...hall, sectionId: 'other', name: 'Other'};
  const zones = ['desk', 'second'].map(zoneId => ({zoneId, active: false, reason: 'none' as const}));
  for (const source of ['missing', 'reconcile'] as const) runtime.applyCoreFrame('home', [hall, other], zones, {}, source);
  runtime.applyCoreFrame('home', [hall], zones, {});
  runtime.applyCoreFrame('home', [hall, {...other, confidence: 'uncertain', coverageUncertain: true}], zones, {});
  runtime.applyCoreFrame('home', [hall, {...other, count: 1}], zones, {});
  runtime.applyCoreFrame('home', [hall, {...other, count: 1, uncertainCount: 1, confidence: 'uncertain'}], zones, {});
  runtime.applyCoreFrame('home', [hall, other], zones.slice(1), {});
  runtime.applyCoreFrame('home', [hall, other], [...demand, ...zones.slice(1)], {});
  for (const transition of ['turning_on', 'on', 'pending_off'] as const) {
    runtime.applyCoreFrame('home', [hall, other], zones.map(zone => ({...zone, transition})), {});
  }
  runtime.applyCoreFrame('home', [hall, other, {...hall, count: 1}], zones, {});
  runtime.applyCoreFrame('home', [hall, other], [...zones, ...demand], {});
  assert.equal(current()?.overrideMode, 'forced_off');
  runtime.applyCoreFrame('home', [hall, other], zones, {});
  await settle();
  assert.equal(current()?.overrideMode, 'auto');
});

test('a steady empty room retries a refused return to Auto without rewriting the checkpoint', async t => {
  const {prepare, runtime, send, store, commands} = fixture(t);
  await prepare();
  assert.equal((await send('light.hold', 'vacancy-retry', 3, {
    light_id: 'fixture', mode: 'forced_off', override_id: 'held', override_until: 'when_empty',
  })).ok, true);
  const first = Promise.withResolvers<void>();
  const attempts: string[] = [];
  runtime.attachCore({
    mode: async (id, mode) => {
      attempts.push(`${id}.${mode}`);
      if (attempts.length === 1) await first.promise;
    },
    reported: async () => {}, clear: async () => {}, reconcile: async () => {},
  });
  const frame = (at: number) => runtime.applyCoreFrame('home',
    [{homeId: 'home', sectionId: 'hall', name: 'Hall', count: 0, confidence: 'confirmed',
      outdoor: false, lastEvidenceMonotonicMs: 0}],
    [{zoneId: 'desk', active: false, reason: 'none'}], {captured_at_ms: at, tokens: []});
  frame(1);
  frame(2);
  assert.deepEqual(attempts, ['lamp.auto']);
  const saved = store.coreCheckpoint('home');
  first.reject(new Error('Native mode change refused'));
  await settle();
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'forced_off');
  frame(3);
  await settle();
  assert.deepEqual(attempts, ['lamp.auto', 'lamp.auto']);
  assert.deepEqual(store.coreCheckpoint('home'), saved);
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  assert.deepEqual(commands, [], 'Shadow never actuates');
});

test('a single wall-switch hold also rejects duplicates and pending-off readings', async t => {
  const {prepare, runtime, store} = fixture(t);
  await prepare();
  await runtime.updateLight('home', 'fixture', {wallSwitchReturn: 'when_empty'}, 'wall-room-return', 3);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  const hall = {homeId:'home', sectionId:'hall', name:'Hall', count:0, confidence:'confirmed' as const,
    outdoor:false, lastEvidenceMonotonicMs:0};
  const zone = {zoneId:'desk', active:false, reason:'none' as const};
  runtime.applyCoreFrame('home', [hall, {...hall, count:1}], [zone], {});
  runtime.applyCoreFrame('home', [hall], [zone, ...demand], {});
  runtime.applyCoreFrame('home', [hall], [{...zone, transition:'pending_off'}], {});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
  runtime.applyCoreFrame('home', [hall], [zone], {});
  await settle();
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
});

test('a coalesced bulk release clears only the known predecessor and a delayed single release leaves a new hold alone', async t => {
  const {prepare, runtime, send, store} = fixture(t);
  await prepare();
  const current = () => store.light('home', 'fixture');
  const force = {light_id:'fixture',mode:'forced_on',override_id:'installed'};
  assert.equal((await send('light.mode','installed-force',3,force)).ok, true);
  const review = {id:'fixture',mode:'forced_off',override_id:'unsent',previous_override_id:'installed'};
  assert.equal((await send('light.resume_all','release-queued',3,{overrides:[review]})).ok, true);
  assert.equal(current()?.overrideMode,'auto');
  const fresh = await runtime.setManualMode('home','fixture','forced_on','replacement');
  assert.equal((await send('light.resume_all','release-stale',3,{overrides:[review]})).ok, true);
  assert.equal((await send('light.mode','release-older',3,
    {light_id:'fixture',mode:'auto',previous_override_id:'installed'})).ok, true);
  assert.deepEqual(current(),fresh);
  assert.equal((await send('light.hold','previous-expired',3,
    {...force,previous_override_id:fresh.overrideId,override_until:1})).ok, true);
  assert.equal(current()?.overrideMode,'auto');
});

test('rebinds and expired commands never transfer a temporary hold to another physical light', async t => {
  const {prepare, runtime, send, store} = fixture(t);
  await prepare();
  const hold = {light_id: 'fixture', mode: 'forced_on', override_id: 'original', override_until: Date.now() + 60_000};
  assert.equal((await send('light.hold', 'start-hold', 3, hold)).ok, true);
  const same = {id: 'fixture', entity_id: off.entityId, managed: true, zone_ids: ['desk'],
    override_mode: 'auto', wall_switch_return: '1h'};
  await runtime.syncCatalog('home', [], [same]);
  assert.equal(store.light('home', 'fixture')?.overrideUntil, hold.override_until);
  assert.equal(store.light('home', 'fixture')?.wallSwitchReturn, '1h');
  await runtime.syncCatalog('home', [], [{...same, entity_id: 'light.new', override_mode: 'forced_on',
    desired_on: true, override_id: hold.override_id, override_until: hold.override_until}]);
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  assert.equal(store.light('home', 'fixture')?.overrideUntil, undefined);
  assert.equal(store.light('home', 'fixture')?.desiredOn, false);
  assert.equal(store.light('home', 'fixture')?.lastReason, 'resume_auto');
  assert.equal((await send('light.hold', 'old-arrival', 3, {...hold, override_until: 1})).ok, true);
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
});

test('permanent manual settings follow the fixture, while a wall switch belongs to its device', async t => {
  const {prepare, runtime, store} = fixture(t);
  await prepare();
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
  const catalog = {id: 'fixture', entity_id: 'light.new', managed: true, zone_ids: ['desk']};
  await runtime.syncCatalog('home', [], [catalog]);
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  const manual = await runtime.setManualMode('home', 'fixture', 'forced_off', 'manual-before-rebind');
  await runtime.syncCatalog('home', [], [{...catalog, entity_id: off.entityId}]);
  const current = store.light('home', 'fixture');
  assert.equal(current?.overrideMode, 'forced_off');
  assert.equal(current?.overrideId, manual.overrideId);
  assert.equal(current?.lastReason, 'manual_override');
});

test('property reads validate ownership and load only the requested live data', async t => {
  const {prepare, runtime, store, directory} = fixture(t);
  await prepare();
  const camera = runtime.camera('home', 'cam');
  assert.ok(camera);
  runtime.noteDecodedFrame(camera, 123);
  const snapshots = new AuthoredWorldService({
    root: join(directory, 'outbox'), store, runtime,
    cache: new WorldCache(join(directory, 'cache'), {fetchWorld: async () => assert.fail('unexpected network')}),
    onWorldInstalled: async () => assert.fail('unexpected install'),
    flushPending: async () => assert.fail('unexpected flush'),
  });
  const {cameras, lights, occupancy, zones, ...status} = runtime.snapshot('home');
  assert.equal(cameras[0]?.lastFrameAt, 123);
  assert.equal(zones.length, 0);
  const reads = [t.mock.method(store, 'cameras'), t.mock.method(store, 'lights'),
    t.mock.method(store, 'occupancy'), t.mock.method(store, 'zones')];
  const counts = () => reads.map(read => read.mock.callCount());
  for (const query of [
    () => runtime.homeStatus('other'), () => snapshots.metadata('other'),
    () => runtime.cameras('other'), () => runtime.lights('other'), () => runtime.occupancy('other'),
  ]) assert.throws(query, /Unknown home|not paired/u);
  assert.deepEqual(runtime.homeStatus('home'), status);
  assert.deepEqual(snapshots.metadata('home'), {worldRevision: status.home.worldRevision,
    digest: store.worldDigest('home'), previousDigest: store.previousWorldDigest('home')});
  assert.deepEqual(counts(), [0, 0, 0, 0]);
  assert.deepEqual(runtime.cameras('home'), cameras);
  assert.deepEqual(counts(), [1, 0, 0, 0]);
  const result = runtime.lights('home');
  assert.deepEqual(result, lights);
  assert.deepEqual(counts(), [1, 1, 0, 0]);
  assert.deepEqual(runtime.occupancy('home'), occupancy);
  assert.deepEqual(counts(), [1, 1, 1, 0]);

  result.length = 0;
  assert.deepEqual(runtime.lights('home'), lights);
  runtime.noteDecodedFrame(camera, 456);
  assert.equal(runtime.cameras('home')[0]?.lastFrameAt, 456);
  runtime.setLifecycle('home', 'active', 3);
  await runtime.pauseLocally('home', 4, 'metadata-pause');
  const paused = runtime.homeStatus('home');
  assert.equal(paused.appliedLifecycle, 'shadow');
  assert.equal(paused.appliedConfigRevision, 5);
  assert.equal(paused.lifecycleStatus, 'local_pause');
  assert.equal(paused.activeLease, true);
  runtime.stop();
  assert.equal(runtime.homeStatus('home').activeLease, false);
});

test('promotion reconciles an unchanged demand exactly once and recovers an unreported HA command', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  await runtime.applyZoneDemand('home', demand);
  await runtime.reconcileLights();
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  runtime.setLifecycle('home', 'active', 3);
  assert.deepEqual(commands, [], 'shadow demand cannot actuate before a fresh frame');
  runtime.applyCoreFrame('home', [], demand, {}, 'missing');
  assert.deepEqual(commands, [], 'a missing sensor tick cannot arm physical control');
  for (let i = 0; i < 10; ++i) await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [true]);
  await runtime.reconcileLights();
  assert.equal(store.light('home', 'fixture')?.reportedState, 'off');
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  t.mock.timers.tick(5_000); await settle();
  assert.deepEqual(commands, [true, true], 'a service receipt without a state observation needs a bounded retry');
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  t.mock.timers.tick(31_000); await settle();
  assert.deepEqual(commands, [true, true], 'a real state acknowledgement cancels retry');
  await runtime.observeLightState({...off, observedAt: 3});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
  await runtime.applyZoneDemand('home', demand);
  await runtime.setManualMode('home', 'fixture', 'auto', 'resume-automatic');
  assert.deepEqual(commands, [true, true], 'resume never replays the previous off command');
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [true, true, true]);
  runtime.setLifecycle('home', 'shadow', 4);
  t.mock.timers.tick(31_000); await settle();
  assert.equal(commands.length, 3);
});

test('a rejected native override stays uncommitted and adapter commands name authored fixture IDs', async t => {
  const {runtime, store, commands, prepare} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  assert.equal(runtime.authoredCameraId('home', 'cam'), 'camera-logical');
  assert.throws(() => runtime.authoredCameraId('home', 'missing'), /unique authored source/u);
  const ids: string[] = [];
  runtime.attachCore({
    mode: async fixture => {ids.push(fixture); throw new Error('Native refused mode');},
    reported: async fixture => {ids.push(fixture);},
    clear: async () => {}, reconcile: async () => {},
  });
  const before = runtime.snapshot('home');
  await assert.rejects(runtime.setManualMode('home', 'fixture', 'forced_on', 'mode-rejected'), /Native refused/u);
  assert.deepEqual(runtime.snapshot('home'), before);
  assert.equal(store.commandResult('mode-rejected'), undefined);
  assert.deepEqual(commands, []);
  await runtime.reconcileLights();
  assert.deepEqual(ids, ['lamp', 'lamp']);
});

test('readiness visits topology in proportion to the world and its assignments', async t => {
  const {prepare, runtime, store} = fixture(t);
  await prepare();
  const first = store.light('home', 'fixture');
  assert.ok(first);
  const count = 64;
  let zonesRead = 0;
  let sectionsRead = 0;
  let portalsRead = 0;
  const ids = Array.from({length: count}, (_, i) => String(i));
  const fixtures = ids.map((id, i) => ({
    id: 'lamp-' + id, entityBindingId: i ? 'light.lamp_' + id : first.entityId,
    managed: true, location: 'indoor', zoneIds: ['zone-' + id],
  }));
  store.transaction(() => {
    for (const [i, lamp] of fixtures.entries()) {
      store.upsertLight({...first, id: i ? lamp.id : first.id, entityId: lamp.entityBindingId, zoneIds: lamp.zoneIds});
    }
  });
  runtime.setWorldConfiguration('home', {...world, fixtures,
    sections: ids.map(id => ({
      get id() { ++sectionsRead; return 'section-' + id; },
      confirmed: true, coverage: 'blind', occupancyPolicy: 'infer_from_portals',
    })),
    zones: ids.map(id => ({
      get id() { ++zonesRead; return 'zone-' + id; },
      sectionId: 'section-' + id, confirmed: true, fixtureIds: ['lamp-' + id],
    })),
    portals: ids.map((id, i) => ({
      id: 'portal-' + id, confirmed: true, expectedCameraIds: ['camera-logical'],
      get fromSectionId() { ++portalsRead; return 'section-' + id; },
      toSectionId: 'section-' + ((i + 1) % count),
    })),
  });
  assert.deepEqual(runtime.activationBlockers('home'), []);
  // Count input visits instead of relying on CPU speed or CI scheduling.
  for (const visits of [zonesRead, sectionsRead, portalsRead]) {
    assert.ok(visits <= 8 * count, `unexpected repeated topology scans (${visits} reads)`);
  }
});

test('portal coverage requires every incident portal and uses authored camera IDs', async t => {
  const {prepare, runtime} = fixture(t);
  await prepare();
  const inferred = {id: 'blind', confirmed: true, coverage: 'blind', occupancyPolicy: 'infer_from_portals'};
  const valid = {id: 'in', fromSectionId: 'hall', toSectionId: 'blind', confirmed: true,
    expectedCameraIds: ['camera-logical']};
  const reverse = {...valid, id: 'out', fromSectionId: 'blind', toSectionId: 'hall'};
  const check = (portals: ActiveWorldConfiguration['portals'], covered: boolean) => {
    runtime.setWorldConfiguration('home', {...world, sections: [...world.sections, inferred], portals});
    assert.deepEqual(runtime.activationBlockers('home'),
      covered ? [] : ['inferred_section_portal_coverage_incomplete']);
  };
  check([], false);
  check([valid], true);
  check([reverse], true);
  check([{...reverse, confirmed: false}, valid], false);
  check([valid, {...reverse, expectedCameraIds: []}], false);
  check([{...valid, expectedCameraIds: ['camera-logical', 'cam']}], false);
  check([valid, reverse], true);
});

test('candidate fixture indexes stay separate from current bindings and reject incomplete mappings', async t => {
  const {prepare, runtime, store} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  const lamp = world.fixtures[0];
  const desk = world.zones[0];
  assert.ok(lamp && desk);
  const rejects = (candidate: ActiveWorldConfiguration, blockers: string[]) => {
    assert.throws(() => runtime.assertWorldPublication('home', candidate), {name: 'ActivationReadinessError', blockers});
    runtime.assertWorldPublication('home', world);
  };
  rejects({...world, zones: [{...desk, sectionId: 'missing', confirmed: false, fixtureIds: []}]},
    ['authored_zone_unconfirmed', 'fixture_zone_mapping_mismatch', 'zone_section_unconfirmed']);
  rejects({...world, zones: []}, ['authored_zone_missing']);
  rejects({...world, fixtures: [{...lamp, zoneIds: []}]}, ['fixture_zone_mapping_mismatch']);
  rejects({...world, fixtures: [{...lamp, zoneIds: ['desk', 'missing']}]}, ['fixture_zone_mapping_mismatch']);
  rejects({...world, fixtures: [lamp, {...lamp, id: 'second'}]},
    ['fixture_binding_ambiguous', 'managed_fixture_not_selected']);
  rejects({...world, fixtures: [{...lamp, id: 'fixture', entityBindingId: 'light.other'}],
    zones: [{...desk, fixtureIds: ['fixture']}]}, ['fixture_binding_mismatch', 'managed_fixture_not_selected']);
  const selected = store.light('home', 'fixture');
  assert.ok(selected);
  store.upsertLight({...selected, connected: false});
  assert.deepEqual(runtime.activationBlockers('home'), ['managed_fixture_unavailable', 'shadow_review_required']);
  store.upsertLight(selected);
  await assert.rejects(runtime.updateLight('home', 'fixture', {zoneIds: ['missing']}, 'wrong-zone', 4),
    {name: 'LightTopologyError', blockers: ['authored_zone_missing', 'fixture_zone_mapping_mismatch']});
  assert.deepEqual(store.light('home', 'fixture'), selected);
});

test('active publication rejects invalid candidates and missing camera credentials without committing', async t => {
  const {directory, prepare, runtime, store, secrets} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  const camera = world.cameras[0];
  const lamp = world.fixtures[0];
  assert.ok(camera && lamp);
  const invalid = [
    {...world, propertyBoundaryConfirmed: false},
    {...world, cameras: [camera, {...camera, id: 'duplicate'}]},
    {...world, fixtures: [lamp, {...lamp, id: 'other'}]},
    {...world, fixtures: [{...lamp, zoneIds: ['desk', 'missing']}]},
    {...world, zones: [{id: 'desk', confirmed: false, sectionId: 'hall', fixtureIds: ['lamp']}]},
  ];
  const source = join(directory, 'initial');
  mkdirSync(source);
  writeFileSync(join(source, 'marker'), 'original');
  const active = await materializeActiveWorld(directory, 'home', source);
  writeFileSync(join(source, 'marker'), 'candidate');
  writeFileSync(join(source, 'manifest.json'), '{}');
  const bundle = join(directory, 'candidate.tar');
  await createTar({file: bundle, cwd: source}, ['manifest.json', 'marker']);
  const content = readFileSync(bundle);
  const cache = new WorldCache(join(directory, 'cache'), {fetchWorld: async () => assert.fail('unexpected network')});
  store.setWorldDigest('home', '0'.repeat(64));
  const previous = runtime.snapshot('home');
  let candidate: ActiveWorldConfiguration = world;
  const service = new AuthoredWorldService({
    root: join(directory, 'outbox'), store, runtime, cache,
    onWorldInstalled: async (homeId, path) => {
      const prepared = await prepareActiveWorld(directory, homeId, path);
      return {configuration: candidate, rollback: prepared.rollback, commit: async () => {
        runtime.setWorldConfiguration(homeId, candidate);
        await prepared.commit();
      }};
    },
    flushPending: async () => {},
  });
  const request = {homeId: 'home', expectedWorldRevision: 0, idempotencyKey: 'active-publication', content};
  for (candidate of invalid) {
    await assert.rejects(service.commit(request), /Automation activation is blocked/u);
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
    assert.deepEqual(runtime.snapshot('home'), previous);
    assert.equal(store.worldDigest('home'), '0'.repeat(64));
    assert.deepEqual(store.pendingWorldCommits(), []);
    assert.equal(store.commandResult('authored-world:["home","active-publication"]'), undefined);
  }
  candidate = world;
  const paired = store.camera('home', 'cam');
  assert.ok(paired);
  const secret = await secrets.get(paired.secretRef);
  await secrets.remove(paired.secretRef);
  await assert.rejects(service.commit(request), /camera_credentials_unavailable/u);
  assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
  assert.deepEqual(runtime.snapshot('home'), previous);
  assert.equal(store.worldDigest('home'), '0'.repeat(64));
  assert.deepEqual(store.pendingWorldCommits(), []);
  await secrets.set(paired.secretRef, secret);
  const receipt = await service.commit(request);
  assert.equal(receipt.worldRevision, 1);
  assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'candidate');
  assert.equal(store.worldDigest('home'), receipt.digest);
  assert.deepEqual(await service.commit(request), receipt);
  assert.equal(store.pendingWorldCommits().length, 1);
});

test('the emergency lease fence blocks both manual and automatic output on a cached active property', async t => {
  const {runtime, store, secrets, ha, prepare, commands} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.stop();
  assert.equal(store.activeLease(), true, 'ordinary shutdown preserves an offline lease');
  const options = {store, secrets, edgeId: 'writer', pairedHomeId: 'home', homeAssistant: ha};
  const fenced = new EdgeRuntime({...options, leaseDisabled: true});
  try {
    assert.equal(store.activeLease(), false);
    fenced.setActiveLease(true);
    fenced.applyCoreFrame('home', [], demand, {});
    await fenced.setManualMode('home', 'fixture', 'forced_on', 'blocked-hold');
    await fenced.reconcileLights();
    assert.equal(fenced.homeStatus('home').activeLease, false);
    assert.equal(store.activeLease(), false);
    assert.ok(fenced.activationBlockers('home').includes('edge_lease_inactive'));
    await assert.rejects(fenced.pauseLocally('home', 4, 'blocked-pause'), /active lease/u);
    assert.deepEqual(commands, []);
  } finally {
    fenced.stop();
  }
  const resumed = new EdgeRuntime(options);
  try {
    assert.equal(resumed.homeStatus('home').activeLease, false);
    await resumed.setManualMode('home', 'fixture', 'auto', 'resume-after-fence');
    resumed.setActiveLease(true);
    resumed.applyCoreFrame('home', [], demand, {}, 'missing');
    assert.deepEqual(commands, []);
    resumed.applyCoreFrame('home', [], demand, {});
    assert.deepEqual(commands, [true]);
  } finally {
    resumed.stop();
  }
});

test('a released writer stays fenced through ready, local retry and process restart', async t => {
  const {prepare, runtime, store, cloud, commands, path, secrets} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.setActiveLease(false);
  await runtime.applyZoneDemand('home', demand);
  assert.equal(commands.length, 0);
  runtime.setActiveLease(true);
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [true]);
  runtime.applyCoreFrame('home', [], demand, {captured_at_ms: 1, tokens: []}, 'missing');
  assert.ok(store.coreCheckpoint('home'));
  assert.throws(() => runtime.releaseAuthority('foreign'), /Unknown home/u);
  runtime.releaseAuthority('home');
  cloud.emit('edge-ready', {homes: [{home_id: 'home', expected_sequence: 1}]});
  runtime.setActiveLease(true);
  assert.equal(store.activeLease(), false);
  await runtime.applyZoneDemand('home', []);
  assert.deepEqual(commands, [true]);
  const reopened = new EdgeStore(path);
  const same = new EdgeRuntime({edgeId: 'writer', store: reopened, secrets});
  try {
    reopened.acceptPairing('writer', 'home');
    same.setActiveLease(true);
    assert.equal(same.snapshot('home').activeLease, false);
    assert.throws(() => reopened.acceptPairing('other', 'foreign'), /own local edge/u);
    const detached = reopened.acceptPairing('fresh-claim', 'home');
    assert.equal(detached.length, 1);
    assert.equal(reopened.home('home')?.eventSequence, 0);
    assert.deepEqual(reopened.cameras('home'), []);
    assert.deepEqual(reopened.lights('home'), []);
    assert.equal(reopened.coreCheckpoint('home'), undefined);
    assert.equal(reopened.calibration('home', 'cam'), undefined);
    assert.equal(reopened.commandResult('survey-camera'), undefined);
    assert.deepEqual(reopened.acceptPairing('fresh-claim', 'home'), []);
    same.setActiveLease(true);
    assert.equal(same.authorityReleased, true);
    assert.throws(() => reopened.acceptPairing('writer', 'home'), /Release the current property writer/u);
    assert.equal(reopened.home('home')?.lifecycle, 'shadow');
    assert.equal(reopened.activeLease(), false, 'a fresh pairing must still receive a lease');
  } finally {same.stop(); reopened.close();}
});

test('promotion rechecks local credentials even after successful calibration and readiness', async t => {
  const {directory, prepare, runtime, store, secrets, commands, send} = fixture(t);
  await prepare();
  const paired = store.camera('home', 'cam');
  assert.ok(paired);
  const original = await secrets.get(paired.secretRef);
  const promote = () => send('lifecycle.set', 'after-source-loss', 3, {lifecycle: 'active'});
  for (const problem of ['missing', 'damaged', 'wrong source']) {
    if (problem === 'missing') await secrets.remove(paired.secretRef);
    if (problem === 'damaged') writeFileSync(join(directory, 'secrets', paired.secretRef + '.secret'), '{');
    if (problem === 'wrong source') await secrets.set(paired.secretRef, JSON.stringify({stream_uri: 'file:///local'}));
    assert.deepEqual(runtime.activationBlockers('home'), ['camera_credentials_unavailable']);
    const rejected = await promote();
    assert.equal(rejected.ok, false, problem);
    const receipt = JSON.stringify(rejected);
    assert.match(receipt, /camera_credentials_unavailable/u);
    assert.doesNotMatch(receipt, /private-query|private-camera|file:|ENOENT|SyntaxError/u);
    assert.ok(!receipt.includes(paired.secretRef));
    assert.equal(store.home('home')?.lifecycle, 'shadow');
    assert.equal(store.home('home')?.configRevision, 3);
    assert.deepEqual(commands, []);
  }
  await secrets.set(paired.secretRef, original);
  assert.deepEqual(runtime.activationBlockers('home'), []);
  assert.equal((await promote()).ok, true);
  assert.equal(store.home('home')?.configRevision, 4);
  await secrets.remove(paired.secretRef);
  assert.equal((await promote()).ok, true, 'replay must report the previously applied transition');
  assert.equal(store.home('home')?.configRevision, 4);
  runtime.setLifecycle('home', 'shadow', 4);
  assert.equal(store.home('home')?.lifecycle, 'shadow', 'pausing must not require working cameras');
  assert.deepEqual(commands, []);
});

test('adding another catalog camera preserves the real RTSP binding and calibration across restart', async t => {
  const {bind, runtime, path, secrets} = fixture(t);
  const first = await bind();
  await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'fitted-survey', 0);
  const fit = runtime.calibration('home', 'cam');
  assert.ok(fit?.vertical);
  const catalog = [
    {id: 'cam', source_kind: 'rtsp', profile: 'manual', calibrated: true},
    {id: 'other', source_kind: 'onvif', profile: 'T', calibrated: true},
  ];
  for (const entries of [catalog, catalog.toReversed()]) {
    await runtime.syncCatalog('home', entries, []);
    assert.deepEqual(runtime.calibration('home', 'cam'), fit);
    assert.equal(runtime.camera('home', 'cam')?.secretRef, first.secretRef);
    assert.equal(runtime.camera('home', 'cam')?.profileToken, undefined);
    assert.equal(runtime.camera('home', 'other')?.profileToken, undefined);
    assert.equal(runtime.camera('home', 'other')?.calibrated, false);
  }
  const reopened = new EdgeStore(path);
  const restored = new EdgeRuntime({edgeId: 'writer', store: reopened, secrets});
  try {
    assert.deepEqual(restored.calibration('home', 'cam'), fit);
  } finally {restored.stop(); reopened.close();}
});

test('catalog labels cannot replace the selected ONVIF token or transfer a fit to another source kind', async t => {
  const {runtime} = fixture(t);
  t.mock.method(OnvifClient.prototype, 'profiles', async () => [
    {token: 'hardware-stream-3', name: 'Low resolution', profile: 'T'},
  ]);
  await runtime.connectCamera('home', {
    cameraId: 'cam', name: 'Camera', kind: 'onvif', address: 'https://camera.invalid/onvif',
    username: 'fixture', password: 'local', profileToken: 'hardware-stream-3',
  }, 'online-binding', 0);
  await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'fitted-survey', 0);
  const fit = runtime.calibration('home', 'cam');
  assert.ok(fit?.vertical);
  await runtime.syncCatalog('home', [{id: 'cam', source_kind: 'onvif', profile: 'T', calibrated: true}], []);
  assert.equal(runtime.camera('home', 'cam')?.profileToken, 'hardware-stream-3');
  assert.deepEqual(runtime.calibration('home', 'cam'), fit);
  await runtime.syncCatalog('home', [{id: 'cam', source_kind: 'rtsp', profile: 'manual', calibrated: true}], []);
  assert.equal(runtime.camera('home', 'cam')?.profileToken, undefined);
  assert.equal(runtime.calibration('home', 'cam'), undefined);
  assert.ok(runtime.activationBlockers('home').includes('camera_calibration_incomplete'));
});

test('calibration requires a local binding, a matching source generation and measured height for active sight', async t => {
  const {runtime, bind, store, secrets} = fixture(t);
  const catalog = [{id: 'cam', source_kind: 'rtsp', calibrated: true, state: 'online'}];
  await runtime.syncCatalog('home', catalog, []);
  assert.equal(runtime.camera('home', 'cam')?.state, 'offline');
  const calibrate = () => runtime.calibrateCamera('home', 'cam', markers.slice(0, 4), 0, [0, 0, 1], 'calibrate-plane', 0);
  await assert.rejects(calibrate(), /Pair the camera/u);
  assert.equal(store.home('home')?.configRevision, 0);
  const paired = await bind();
  const first = await calibrate();
  assert.equal(first.calibrated, true);
  assert.equal(first.eyeCalibrated, false);
  assert.ok(runtime.activationBlockers('home').includes('eye_calibration_required'));
  const floorOnly = runtime.activationReadiness('home');
  assert.ok('affected' in floorOnly && floorOnly.affected?.some(row =>
    row.code === 'eye_calibration_required' && row.kind === 'camera' && row.id === 'cam'));
  const replacement = await runtime.connectCamera('home', {...source, address: 'rtsp://replacement.invalid/live'},
    'replacement-source', 1);
  assert.notEqual(paired.secretRef, replacement.secretRef);
  assert.equal(store.calibration('home', 'cam'), undefined);
  await runtime.syncCatalog('home', catalog, []);
  assert.equal(runtime.camera('home', 'cam')?.calibrated, false);
  assert.equal(runtime.calibration('home', 'cam'), undefined);
  assert.ok(runtime.activationBlockers('home').includes('camera_calibration_incomplete'));
  const unbound = runtime.activationReadiness('home');
  assert.ok(!('affected' in unbound) || !unbound.affected?.some(row => row.code === 'eye_calibration_required'));
  await secrets.remove(replacement.secretRef);
  await assert.rejects(runtime.calibrateCamera('home', 'cam', markers, 0, [0, 0, 1], 'missing-secret', 1),
    /credentials are unavailable/u);
  assert.equal(store.home('home')?.configRevision, 1);
});

test('recalibration clears a missing fit without claiming the stream has recovered', async t => {
  const {runtime, bind} = fixture(t);
  await bind();
  await runtime.updateCameraState('home', 'cam', 'degraded', {healthIssue: 'calibration_missing'});
  const first = await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'initial-fit', 0);
  assert.equal(first.healthIssue, null);
  await runtime.updateCameraState('home', 'cam', 'degraded', {healthIssue: 'no_frames'});
  const second = await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'revised-fit', 1);
  assert.equal(second.healthIssue, 'no_frames');
  assert.equal(second.state, 'degraded');
  await runtime.updateCameraState('home', 'cam', 'online');
  assert.equal(runtime.camera('home', 'cam')?.healthIssue, null);
});

test('retiring one selection survives catalog retries and a returning HA entity without touching another light', async t => {
  const {runtime, send, commands, store} = fixture(t);
  const kept = {id: 'fixture', entity_id: off.entityId, display_name: 'Desk',
    classification: 'indoor', zone_ids: ['desk'], managed: true};
  const old = {id: 'old', entity_id: 'light.spare', display_name: 'Unused',
    classification: 'indoor', zone_ids: [], managed: false};
  const sync = (revision: number, key: string, lights: typeof kept[]) => send('home.sync', key, revision, {
    home: {id: 'home', name: 'Property', lifecycle: 'shadow', config_revision: revision, world_revision: 0},
    cameras: [], lights,
  });
  assert.equal((await sync(1, 'catalog-before-retirement', [kept, old])).ok, true);
  const previous = store.lights('home').find(light => light.id === kept.id);
  assert.ok(previous);
  assert.equal(store.lights('home').length, 2);
  const retire = () => sync(2, 'retire-unused-selection', [kept]);
  const result = await retire();
  assert.equal(result.ok, true);
  assert.equal(result.config_revision, 2);
  assert.deepEqual(await retire(), result);
  await runtime.observeLightState({...off, entityId: old.entity_id, reportedState: 'on', observedAt: 42});
  await sync(1, 'late-old-catalog', [kept, old]);
  assert.deepEqual(store.lights('home'), [previous]);
  assert.deepEqual(commands, []);
  assert.equal((await sync(3, 'explicit-new-selection', [kept, {...old, id: 'replacement'}])).ok, true);
  assert.deepEqual(store.lights('home').map(light => light.id).sort(), ['fixture', 'replacement']);
  assert.deepEqual(commands, []);
});

test('a queued catalog snapshot preserves a fit applied before its receipt reached the coordinator', async t => {
  const {bind, runtime, send} = fixture(t);
  await bind();
  const queued = {source_kind: 'rtsp', profile: 'manual', calibrated: false, calibration_status: 'queued'};
  const snapshot = {
    home: {id: 'home', name: 'Property', lifecycle: 'shadow', config_revision: 2, world_revision: 0},
    cameras: [{id: 'cam', ...queued}, {id: 'other', ...queued}],
    lights: [],
  };
  const solved = await send('camera.calibrate', 'apply-local-fit', 0, calibrationCommand);
  assert.equal(solved.ok, true);
  const fit = runtime.calibration('home', 'cam');
  assert.ok(fit?.vertical);
  for (let attempt = 0; attempt < 2; ++attempt) {
    const result = await send('home.sync', 'queued-camera-catalog', 2, snapshot);
    assert.equal(result.ok, true);
    assert.equal(result.config_revision, 2);
    assert.deepEqual(runtime.calibration('home', 'cam'), fit);
    assert.equal(runtime.camera('home', 'cam')?.eyeCalibrated, true);
    assert.equal(runtime.calibration('home', 'other'), undefined);
  }
  await runtime.connectCamera('home', {...source, address: 'rtsp://replacement.invalid/live'},
    'replace-camera-source', 2);
  await runtime.syncCatalog('home', snapshot.cameras, []);
  assert.equal(runtime.calibration('home', 'cam'), undefined);
  assert.equal(runtime.camera('home', 'cam')?.calibrated, false);
});

test('an explicit uncalibrated catalog still clears a previous fit', async t => {
  const {bind, runtime} = fixture(t);
  await bind();
  await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'survey-camera', 0);
  assert.ok(runtime.calibration('home', 'cam'));
  await runtime.syncCatalog('home', [{id: 'cam', source_kind: 'rtsp', calibrated: false}], []);
  assert.equal(runtime.calibration('home', 'cam'), undefined);
  assert.equal(runtime.camera('home', 'cam')?.calibrated, false);
});

test('cloud receipt projections protect new and replayed camera records and reconcile one failed revision', async t => {
  const {bind, send, store, runtime} = fixture(t);
  const camera = await bind();
  const calibration = calibrationCommand;
  const solved = await send('camera.calibrate', 'cloud-calibrate', 0, calibration);
  assert.equal(solved.ok, true);
  assert.equal(solved.config_revision, 1);
  assert.ok('result' in solved);
  assert.deepEqual(solved.result, {calibrated: true, eye_calibrated: true,
    reprojection_error: runtime.calibration('home', 'cam')?.reprojectionErrorPixels});
  const consent = {camera_id: 'cam', enabled: true};
  const enabled = await send('camera.cloud_inference', 'cloud-enable', 1, consent);
  assert.ok('result' in enabled);
  assert.deepEqual(enabled.result, {enabled: true});
  assert.deepEqual(await send('camera.calibrate', 'cloud-calibrate', 0, calibration),
    {...solved, event_sequence: store.home('home')?.eventSequence},
    'replay retains the committed config revision and reports the current event cursor');
  assert.deepEqual(await send('camera.cloud_inference', 'cloud-enable', 1, consent), enabled);
  const wire = JSON.stringify([solved, enabled, store.pendingEvents()]);
  assert.equal(wire.includes(camera.secretRef), false);
  assert.doesNotMatch(wire, /private-query|private-camera|rtsp:|secretRef|secret_ref|sourceAddress|source_address/u);
  const previous = runtime.calibration('home', 'cam');
  const rejectedKey = 'rejected-camera-fit';
  const invalid = await send('camera.calibrate', rejectedKey, 2, {...calibration, correspondences: []});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.config_revision, 2);
  assert.deepEqual(runtime.calibration('home', 'cam'), previous);
  const reconcile = async (key: string, target: number) => await send('config.reconcile',
    'config-reconcile:' + createHash('sha256').update(key).digest('hex'), 2,
    {reason: 'calibration_rejected', config_revision: target, rejected_command_key: key});
  assert.equal((await reconcile('wrong-rejection', 3)).ok, false);
  assert.equal((await reconcile(rejectedKey, 4)).ok, false);
  assert.equal(store.home('home')?.configRevision, 2);
  const accepted = await reconcile(rejectedKey, 3);
  assert.equal(accepted.ok, true);
  assert.deepEqual(await reconcile(rejectedKey, 3), accepted);
  assert.equal(store.home('home')?.configRevision, 3);
  assert.deepEqual(runtime.calibration('home', 'cam'), previous);
});

test('reviewed activation checks the installed world at delivery and replays completed commands', async t => {
  const {runtime, prepare, store, send} = fixture(t);
  await prepare();
  runtime.syncWorldRevision('home', 8);
  const activate = (key: string, expected: unknown) => send('lifecycle.set', key, 3,
    {lifecycle: 'active', expected_world_revision: expected});
  for (const revision of [7, 9, '8', null, 8.5]) {
    const rejected = await activate('activate-' + String(revision), revision);
    assert.equal(rejected.ok, false);
    assert.equal(store.home('home')?.lifecycle, 'shadow');
    assert.equal(store.home('home')?.configRevision, 3);
  }
  const accepted = await activate('activate-once', 8);
  assert.equal(accepted.ok, true);
  assert.equal(store.home('home')?.lifecycle, 'active');
  runtime.syncWorldRevision('home', 9);
  assert.deepEqual(await activate('activate-once', 8), accepted);
  assert.equal((await activate('activate-once', 9)).ok, false, 'a changed review requires a fresh key');
  assert.equal(store.home('home')?.configRevision, 4);
});

test('a full sync cannot promote an unreviewed pending local world', async t => {
  const {runtime, prepare, store, send} = fixture(t);
  await prepare();
  runtime.syncWorldRevision('home', 8);
  const sync = (key: string, lifecycle: string) => send('home.sync', key, 4, {
    home: {id: 'home', name: 'House', world_revision: 7, config_revision: 4, lifecycle},
  });
  const before = store.home('home');
  assert.equal((await sync('stale-activation', 'active')).ok, false);
  assert.deepEqual(store.home('home'), before);
  assert.equal((await sync('safety-sync', 'shadow')).ok, true);
  assert.equal(store.home('home')?.lifecycle, 'shadow');
  assert.equal(store.home('home')?.worldRevision, 8);
});

test('reviewed occupancy checks local evidence before correcting and keeps exact retries idempotent', async t => {
  const {runtime, send} = fixture(t);
  const calls: [string, number][] = [];
  runtime.attachCore({mode: async () => {}, reported: async () => {}, clear: async () => {},
    reconcile: async (section, count) => { calls.push([section, count]); }});
  const report = (count: number) => runtime.checkpointOccupancy({homeId: 'home', sectionId: 'hall',
    name: 'Hall', count, confidence: 'confirmed', outdoor: false, lastEvidenceMonotonicMs: 0});
  const correct = (key: string, worldRevision: number, expected: unknown) => send('occupancy.reconcile', key, 0,
    {section_id: 'hall', count: 0, expected_world_revision: worldRevision, expected_count: expected});
  assert.equal((await correct('no-observation', 0, 0)).ok, false);
  report(2);
  assert.equal((await correct('stale-count', 0, 1)).ok, false);
  assert.equal((await correct('malformed-count', 0, '2')).ok, false);
  runtime.syncWorldRevision('home', 1);
  assert.equal((await correct('stale-section', 0, 2)).ok, false);
  assert.deepEqual(calls, []);
  const accepted = await correct('correct-once', 1, 2);
  assert.equal(accepted.ok, true);
  report(3);
  runtime.syncWorldRevision('home', 2);
  assert.equal((await correct('correct-once', 1, 2)).ok, true);
  assert.deepEqual(calls, [['hall', 0]]);
  assert.equal((await send('occupancy.reconcile', 'legacy-count', 0, {section_id: 'hall', count: 1})).ok, true);
  report(0);
  assert.equal((await send('occupancy.reconcile', 'reviewed-zero', 0,
    {section_id: 'hall', count: 3, expected_world_revision: 2, expected_count: 0})).ok, true);
  assert.deepEqual(calls, [['hall', 0], ['hall', 1], ['hall', 3]]);
});

test('reviewed activation waits for an in-progress installation and checks its committed world', async t => {
  const {runtime, prepare, store, send} = fixture(t);
  await prepare();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const installation = store.serializeWorldMutation('home', async () => {
    entered.resolve();
    await release.promise;
    runtime.syncWorldRevision('home', 1);
  });
  await entered.promise;
  const pending = send('lifecycle.set', 'during-installation', 3,
    {lifecycle: 'active', expected_world_revision: 0});
  release.resolve();
  await installation;
  assert.equal((await pending).ok, false);
  assert.equal(store.home('home')?.lifecycle, 'shadow');
  assert.equal(store.home('home')?.worldRevision, 1);
  assert.equal(store.home('home')?.configRevision, 3);
  assert.equal((await send('lifecycle.set', 'after-installation', 3,
    {lifecycle: 'active', expected_world_revision: 1})).ok, true);
});

test('a local pause survives restart, stale activation and full-sync replay until explicitly acknowledged', async t => {
  const {runtime, prepare, store, send, path, secrets, commands} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', demand);
  const pause = await runtime.pauseLocally('home', 4, 'operator-local-pause');
  assert.equal(pause.lifecycle, 'shadow');
  assert.equal(pause.configRevision, 5);
  assert.deepEqual(await runtime.pauseLocally('home', 4, 'operator-local-pause'), pause);
  assert.equal(store.localPauseRevision('home'), 5);
  const event = store.pendingEvents().at(-1);
  assert.ok(event);
  assert.equal(event.kind, 'home_lifecycle');
  assert.deepEqual(JSON.parse(event.payload), {lifecycle: 'shadow', configRevision: 5, origin: 'local'});
  const reopened = new EdgeStore(path);
  const restored = new EdgeRuntime({edgeId: 'writer', store: reopened, secrets});
  try {
    const state = restored.snapshot('home');
    assert.equal(state.appliedLifecycle, 'shadow');
    assert.equal(state.lifecycleStatus, 'local_pause');
    assert.equal(state.appliedConfigRevision, 5);
  } finally {restored.stop(); reopened.close();}
  assert.equal((await send('home.sync', 'stale-server-active', 6, {
    home: {id: 'home', name: 'House', world_revision: 0, config_revision: 6, lifecycle: 'active'},
  })).ok, false);
  assert.equal(store.home('home')?.configRevision, 5);
  for (const [key, payload] of [
    ['request-stale', {lifecycle: 'active'}],
    ['request-wrong', {lifecycle: 'active', acknowledged_local_pause_revision: 4}],
  ] as const) {
    assert.equal((await send('lifecycle.set', key, 5, payload)).ok, false);
    assert.equal(store.home('home')?.lifecycle, 'shadow');
  }
  await runtime.applyZoneDemand('home', []);
  assert.deepEqual(commands, [true]);
  const resume = {lifecycle: 'active', acknowledged_local_pause_revision: 5};
  const accepted = await send('lifecycle.set', 'acknowledge-pause', 5, resume);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.config_revision, 6);
  assert.deepEqual(await send('lifecycle.set', 'acknowledge-pause', 5, resume), accepted);
  assert.equal(store.localPauseRevision('home'), undefined);
  assert.equal(runtime.snapshot('home').lifecycleStatus, undefined);
  assert.equal(store.home('home')?.lifecycle, 'active');
  const resumed = runtime.snapshot('home');
  await assert.rejects(runtime.pauseLocally('home', 4, 'operator-local-pause'), /revision conflict/u);
  assert.deepEqual(runtime.snapshot('home'), resumed);
  assert.equal((await runtime.pauseLocally('home', 6, 'reviewed-local-pause')).configRevision, 7);
});

test('a local pause requires the current lease for both new writes and retries', async t => {
  const {runtime, prepare, store, commands} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.setActiveLease(false);
  await assert.rejects(runtime.pauseLocally('home', 4, 'pending-pause'), /lease/u);
  assert.equal(store.commandResult('pending-pause'), undefined);
  runtime.setActiveLease(true);
  const receipt = await runtime.pauseLocally('home', 4, 'pending-pause');
  assert.equal(receipt.lifecycle, 'shadow');
  runtime.releaseAuthority('home');
  await assert.rejects(runtime.pauseLocally('home', 4, 'pending-pause'), /lease/u);
  await assert.rejects(runtime.pauseLocally('home', 5, 'released-pause'), /lease/u);
  assert.deepEqual(store.home('home'), receipt);
  assert.deepEqual(commands, []);
});

test('transferred forced modes keep their targets independent of HA readings and wait for activation', async t => {
  const {runtime, ha, store, bind, commands} = fixture(t);
  await bind();
  await runtime.calibrateCamera('home', 'cam', markers, 0, [1, 0, 0], 'survey-camera', 0);
  const input = {id: 'fixture', entity_id: off.entityId, managed: true, zone_ids: ['desk'],
    override_mode: 'forced_off', desired_on: false};
  const cameras = [{id: 'cam', source_kind: 'rtsp', calibrated: true}];
  t.mock.method(ha, 'lightCandidates', async () => [{...off, reportedState: 'on'}]);
  await runtime.syncCatalog('home', cameras, [input]);
  const light = store.light('home', 'fixture');
  assert.equal(light?.overrideMode, 'forced_off');
  assert.equal(light?.reportedState, 'on');
  assert.equal(light?.desiredOn, false);
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, []);
  runtime.setLifecycle('home', 'active', 1);
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [false]);
  await runtime.observeLightState({...off, observedAt: 2});
  await runtime.setManualMode('home', 'fixture', 'auto', 'release-choice');
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [false, true]);
});

test('an unsuccessful HA send marks the fixture unavailable without making the last report newer', async t => {
  const {runtime, prepare, store, ha} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  t.mock.method(ha, 'setLight', async () => {throw new Error('HA unreachable');});
  await runtime.setManualMode('home', 'fixture', 'forced_on', 'force-on-transport-failure');
  const failed = store.light('home', 'fixture');
  assert.equal(failed?.reportedState, 'unavailable');
  assert.equal(failed?.connected, false);
  assert.equal(failed?.desiredOn, true);
  assert.equal(failed?.observedAt, off.observedAt);
});

test('initial catalog with no HA observation leaves age unknown and still preserves forced targets', async t => {
  const {runtime, ha, store, commands} = fixture(t);
  t.mock.method(ha, 'lightCandidates', async () => {throw new Error('offline');});
  const input = {id: 'fixture', entity_id: off.entityId, managed: true, zone_ids: ['desk'],
    override_mode: 'forced_on', desired_on: false};
  await runtime.syncCatalog('home', [], [input]);
  const light = store.light('home', 'fixture');
  assert.equal(light?.overrideMode, 'forced_on');
  assert.equal(light?.desiredOn, true);
  assert.equal(light?.reportedState, 'unknown');
  assert.equal(light?.observedAt, 0);
  await runtime.observeLightState({...off, observedAt: 10});
  await runtime.syncCatalog('home', [], [{...input, override_mode: 'auto'}]);
  assert.equal(store.light('home', 'fixture')?.observedAt, 10);
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'forced_on');
  assert.deepEqual(commands, []);
});

test('assignment, demand, force and Resume Auto publish changes without refreshing old HA observations', async t => {
  const {runtime, store, prepare, commands} = fixture(t);
  await prepare();
  assert.equal(store.light('home', 'fixture')?.observedAt, off.observedAt);
  const sequence = runtime.homeStatus('home').home.eventSequence;
  await runtime.applyZoneDemand('home', demand);
  const demandLight = store.light('home', 'fixture');
  assert.equal(demandLight?.desiredOn, true);
  assert.equal(demandLight?.reportedState, 'off');
  assert.equal(demandLight?.observedAt, off.observedAt);
  await runtime.setManualMode('home', 'fixture', 'forced_off', 'stay-off');
  await runtime.setManualMode('home', 'fixture', 'auto', 'use-auto');
  const updates = store.pendingEvents().filter(event => event.kind === 'light_runtime' && event.sequence > sequence)
    .map(event => {
      const item: unknown = JSON.parse(event.payload);
      assert.ok(item && typeof item === 'object' && 'overrideMode' in item && 'desiredOn' in item && 'observedAt' in item);
      return [item.overrideMode, item.desiredOn, item.observedAt];
    });
  assert.deepEqual(updates,
    [['auto', true, 1], ['forced_off', false, 1], ['auto', false, 1]]);
  await runtime.observeLightState({...off, observedAt: 20});
  assert.equal(store.light('home', 'fixture')?.observedAt, 20);
  assert.deepEqual(commands, []);
});

test('cache pruning protects active, rollback and queued data across homes without leaking rejected candidates', async t => {
  const {store, directory} = fixture(t);
  const cache = new WorldCache(join(directory, 'worlds'), {fetchWorld: async () => assert.fail('unexpected download')});
  store.manageWorldCache(cache);
  store.upsertHome({id: 'other', name: 'Other', lifecycle: 'draft', worldRevision: 0, configRevision: 0, eventSequence: 0});
  const pack = async (revision: number) => {
    const file = join(directory, 'project.tar');
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify({revision}));
    await createTar({file, cwd: directory}, ['manifest.json']);
    const content = readFileSync(file);
    return {content, digest: createHash('sha256').update(content).digest('hex')};
  };
  const installed: string[] = [];
  let upload = 0;
  for (let revision = 1; revision <= 12; ++revision) {
    const {digest, content} = await pack(revision);
    await store.serializeWorldMutation('home', async () => {
      await cache.installContent(digest, content);
      if (revision === 1) store.setWorldDigest('other', digest);
      if (revision === 2) {
        const path = join(directory, 'queued.lumenworld');
        writeFileSync(path, content);
        upload = store.enqueueWorldCommit({homeId: 'home', baseRevision: 1, worldRevision: 2,
          archivePath: path, archiveBytes: content.length, archiveDigest: digest}).id;
      }
      store.setWorldDigest('home', digest);
      installed.push(digest);
    });
  }
  const [other, queued, discarded] = installed;
  assert.ok(other && queued && discarded);
  assert.ok(await cache.cached(other));
  assert.ok(await cache.bundle(queued));
  assert.equal(await cache.cached(queued), undefined);
  assert.equal(await cache.bundle(discarded), undefined);
  for (const digest of installed.slice(-2)) {
    assert.ok(await cache.cached(digest));
    assert.ok(await cache.bundle(digest));
  }
  const staged = await pack(13);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const rejected = store.serializeWorldMutation('home', async () => {
    await cache.installContent(staged.digest, staged.content);
    entered.resolve();
    await release.promise;
    throw new Error('candidate rejected');
  });
  try {
    await entered.promise;
    await store.serializeWorldMutation('other', async () => {});
    assert.ok(await cache.cached(staged.digest), 'another property cannot remove an in-flight world');
  } finally {
    release.resolve();
    await assert.rejects(rejected, /candidate rejected/u);
  }
  assert.equal(await cache.cached(staged.digest), undefined);
  assert.equal(await cache.bundle(staged.digest), undefined);
  assert.ok(readFileSync(join(directory, 'queued.lumenworld')).length);
  store.acknowledgeWorldCommit(upload);
  await store.maintainWorldCache();
  assert.equal(await cache.bundle(queued), undefined);
  assert.ok(await cache.cached(other));
});

test('an offline upload budget refuses new worlds before installation and preserves outstanding uploads', async t => {
  const {runtime, directory, store} = fixture(t);
  const cache = new WorldCache(join(directory, 'worlds'), {fetchWorld: async () => assert.fail('unexpected download')});
  const installer = t.mock.method(cache, 'installContent');
  const service = new AuthoredWorldService({
    root: join(directory, 'outbox'), runtime, store, cache,
    onWorldInstalled: async () => assert.fail('queue must be checked before activation'),
    flushPending: async () => {},
  });
  for (let revision = 1; revision <= 4; ++revision) {
    store.enqueueWorldCommit({homeId: 'home', baseRevision: revision - 1, worldRevision: revision,
      archivePath: join(directory, 'pending-' + revision), archiveBytes: 64 * 1024 * 1024});
  }
  const pending = store.pendingWorldCommits();
  const before = runtime.snapshot('home');
  await assert.rejects(service.commit({homeId: 'home', expectedWorldRevision: 0,
    idempotencyKey: 'outbox-pressure', content: Buffer.from('new world')}), /upload queue is full/u);
  assert.equal(installer.mock.callCount(), 0);
  assert.deepEqual(runtime.snapshot('home'), before);
  assert.deepEqual(store.pendingWorldCommits(), pending);
  for (const row of pending) store.acknowledgeWorldCommit(row.id);
  for (let revision = 1; revision <= 32; ++revision) {
    store.enqueueWorldCommit({homeId: 'home', baseRevision: revision - 1, worldRevision: revision,
      archivePath: join(directory, 'tiny-' + revision), archiveBytes: 1});
  }
  assert.throws(() => store.assertWorldCapacity(1), /upload queue is full/u);
  const first = store.pendingWorldCommits()[0];
  assert.ok(first);
  store.acknowledgeWorldCommit(first.id);
  store.assertWorldCapacity(1);
});

test('a missing HA event refreshes the lamp before retrying and a late refresh cannot cross pause', async t => {
  const {prepare, runtime, commands, store, ha} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  runtime.setLifecycle('home', 'active', 3);
  const read = t.mock.method(ha, 'lightCandidates', async () => [
    {...off, reportedState: 'on', observedAt: 2},
  ]);
  await runtime.applyZoneDemand('home', demand);
  t.mock.timers.tick(5_000); await settle();
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(commands, [true]);
  assert.equal(store.light('home', 'fixture')?.reportedState, 'on');
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  const late = Promise.withResolvers<Array<typeof off>>();
  read.mock.mockImplementation(async () => late.promise);
  await runtime.applyZoneDemand('home', []);
  t.mock.timers.tick(5_000); await settle();
  assert.equal(read.mock.callCount(), 2);
  runtime.setLifecycle('home', 'shadow', 4);
  late.resolve([{...off, observedAt: 3}]);
  await settle();
  assert.equal(store.light('home', 'fixture')?.reportedState, 'on');
  t.mock.timers.tick(60_000); await settle();
  assert.deepEqual(commands, [true, false]);
});

test('a paired writer ignores foreign lease state, coalesces resync and keeps offline authority until revoked', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-ready-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 3).toString('base64'));
  store.acceptPairing('new-writer', 'home');
  assert.throws(() => store.acceptPairing('new-writer', 'foreign'), /own local edge/u);
  const runtime = new EdgeRuntime({store, secrets, pairedHomeId: 'home', edgeId: 'new-writer'});
  t.after(() => {runtime.stop(); store.close(); rmSync(directory, {recursive: true, force: true});});
  const cloud = new CloudLink(store, {endpoint: 'wss://control.invalid/api/v2/events',
    edgeId: 'new-writer', sessionToken: 'test-only'});
  let sent = 0;
  cloud.sendRuntimeSnapshot = async () => {++sent;};
  new EdgeCommandRouter(cloud, runtime, store);
  assert.throws(() => runtime.upsertHome({id: 'foreign', name: 'Foreign'}), /not paired/u);
  assert.equal(store.home('foreign'), undefined);
  const home = runtime.upsertHome({id: 'home', name: 'Local'});
  const ready = (id: string, sequence: number) => cloud.emit('edge-ready',
    {homes: [{home_id: id, expected_sequence: sequence}]});
  ready('foreign', 1);
  assert.equal(store.activeLease(), false);
  ready('home', home.eventSequence + 1);
  ready('home', home.eventSequence + 2);
  assert.equal(store.activeLease(), true);
  assert.equal(sent, 0, 'reset waits for the coordinator resync request');
  for (let i = 0; i < 4; i++) cloud.emit('resync-required', 'home');
  assert.equal(sent, 1);
  cloud.emit('runtime-snapshot-ack', 'home');
  assert.equal(sent, 2);
  cloud.emit('disconnected');
  cloud.emit('lease-revoked', 'foreign');
  assert.equal(store.activeLease(), true);
  cloud.emit('lease-revoked', 'home');
  ready('home', 1);
  assert.equal(store.activeLease(), false);
  assert.equal(sent, 2);
});

test('a late command report during automatic reversal keeps the current retry and Auto mode', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const reports: boolean[] = [];
  runtime.attachCore({
    mode: async () => {}, clear: async () => {}, reconcile: async () => {},
    reported: async (_fixture, _state, _time, causedByLumen) => {reports.push(causedByLumen);},
  });
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', demand);
  await runtime.applyZoneDemand('home', []);
  assert.deepEqual(commands, [true, false]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  const late = store.light('home', 'fixture');
  assert.equal(late?.reportedState, 'on');
  assert.equal(late?.desiredOn, false);
  assert.equal(late?.overrideMode, 'auto');
  await runtime.observeLightState({...off, observedAt: 3});
  t.mock.timers.tick(31_000); await settle();
  assert.deepEqual(commands, [true, false]);
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [true, false, true]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 4});
  await runtime.observeLightState({...off, observedAt: 5});
  assert.deepEqual(reports, [true, true, true, false]);
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [true, false, true]);
});

test('ON/OFF/ON reports arriving after all three commands settle Auto in order', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', demand);
  await runtime.applyZoneDemand('home', []);
  await runtime.applyZoneDemand('home', demand);
  assert.deepEqual(commands, [true, false, true]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  await runtime.observeLightState({...off, observedAt: 3});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  assert.equal(store.light('home', 'fixture')?.desiredOn, true);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 4});
  t.mock.timers.tick(31_000); await settle();
  assert.deepEqual(commands, [true, false, true]);
  await runtime.observeLightState({...off, observedAt: 5});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
});

test('a confirmation read resolves coalesced ON/OFF/ON events before the next manual change', async t => {
  const {prepare, runtime, commands, store, ha} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', demand);
  await runtime.applyZoneDemand('home', []);
  await runtime.applyZoneDemand('home', demand);
  const read = t.mock.method(ha, 'lightCandidates', async () => [
    {...off, reportedState: 'on', observedAt: 2},
  ]);
  t.mock.timers.tick(5_000); await settle();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(store.light('home', 'fixture')?.reportedState, 'on');
  await runtime.observeLightState({...off, observedAt: 3});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
  t.mock.timers.tick(60_000); await settle();
  assert.deepEqual(commands, [true, false, true]);
});

for (const result of ['opposite', 'unavailable'] as const) {
  test(`an ${result} confirmation read cannot use the pre-reversal state as proof`, async t => {
    const {prepare, runtime, commands, ha, store} = fixture(t);
    await prepare();
    t.mock.timers.enable({apis: ['setTimeout', 'Date']});
    runtime.setLifecycle('home', 'active', 3);
    await runtime.applyZoneDemand('home', demand);
    await runtime.applyZoneDemand('home', []);
    const read = t.mock.method(ha, 'lightCandidates', async () => {
      if (result === 'unavailable') throw new Error('Synthetic catalog outage');
      return [{...off, reportedState: 'on', observedAt: 2}];
    });
    t.mock.timers.tick(5_000); await settle();
    assert.equal(read.mock.callCount(), 1);
    assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
    if (result === 'opposite') assert.equal(store.light('home', 'fixture')?.reportedState, 'on');
    assert.deepEqual(commands, [true, false, false]);
    if (result === 'unavailable') {
      await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
      assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
    }
    await runtime.observeLightState({...off, observedAt: 3});
    t.mock.timers.tick(30_000); await settle();
    assert.deepEqual(commands, [true, false, false]);
  });
}

test('resuming Auto after a forced command retains attribution until a fresh compensating decision', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', []);
  await runtime.setManualMode('home', 'fixture', 'forced_on', 'manual-before-auto');
  await runtime.setManualMode('home', 'fixture', 'auto', 'resume-before-report');
  assert.deepEqual(commands, [true]);
  runtime.applyCoreFrame('home', [], [], {}, 'missing');
  assert.deepEqual(commands, [true], 'a missing tick cannot decide the resumed mode');
  runtime.applyCoreFrame('home', [], [], {});
  assert.deepEqual(commands, [true, false]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  runtime.releaseAuthority('home');
  t.mock.timers.tick(60_000); await settle();
  assert.deepEqual(commands, [true, false], 'revocation cancels even a compensating retry');
});

test('Resume Auto defers a timed-out forced change until fresh evidence can compensate', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  runtime.setLifecycle('home', 'active', 3);
  await runtime.applyZoneDemand('home', []);
  await runtime.setManualMode('home', 'fixture', 'forced_on', 'force-before-timeout');
  await runtime.setManualMode('home', 'fixture', 'auto', 'resume-before-timeout');
  t.mock.timers.tick(5_000); await settle();
  await runtime.reconcileLights();
  assert.deepEqual(commands, [true]);
  runtime.applyCoreFrame('home', [], [], {});
  assert.deepEqual(commands, [true, false]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  assert.equal(store.light('home', 'fixture')?.overrideMode, 'auto');
  await runtime.observeLightState({...off, observedAt: 3});
  t.mock.timers.tick(60_000); await settle();
  assert.deepEqual(commands, [true, false]);
});

const holding = [{zoneId: 'desk', reason: 'direct_visibility' as const, active: true,
  transition: 'pending_off' as const, sight: {zoneId: 'desk', state: 'uncertain' as const}}];

for (const target of [true, false]) {
  test(`a recovered Auto lamp waits for fresh eligible demand (target=${target})`, async t => {
    const {prepare, runtime, commands, store, ha} = fixture(t);
    await prepare();
    runtime.setLifecycle('home', 'active', 3);
    const zones = target ? demand : [];
    runtime.applyCoreFrame('home', [], zones, {});
    const confirmed = {...off, reportedState: target ? 'on' as const : 'off' as const, observedAt: 2};
    await runtime.observeLightState(confirmed);
    const initial = [...commands];
    await runtime.observeLightState({...off, reportedState: 'unavailable', connected: false, observedAt: 3});
    const returned = {...off, reportedState: target ? 'off' as const : 'on' as const, observedAt: 4};
    ha.emit('light-state', returned);
    await settle();
    await runtime.observeLightState({...returned, observedAt: 5});
    runtime.applyCoreFrame('home', [], zones, {}, 'missing');
    runtime.applyCoreFrame('home', [], zones, {}, 'reconcile');
    assert.deepEqual(commands, initial);
    for (let i = 0; i < 100; i++) runtime.applyCoreFrame('home', [], zones, {});
    assert.deepEqual(commands, [...initial, target]);
    assert.equal(store.light('home', 'fixture')?.reportedState, returned.reportedState);
    await runtime.observeLightState({...confirmed, observedAt: 6});
    await runtime.observeLightState({...returned, observedAt: 7});
    assert.equal(store.light('home', 'fixture')?.overrideMode, 'external_override');
    runtime.applyCoreFrame('home', [], zones, {});
    assert.deepEqual(commands, [...initial, target], 'an intentional wall change wins');
  });

  test(`a recovered forced lamp reconciles once without waiting for cameras (target=${target})`, async t => {
    const {prepare, runtime, commands, store} = fixture(t);
    await prepare();
    runtime.setLifecycle('home', 'active', 3);
    const mode = target ? 'forced_on' : 'forced_off';
    await runtime.setManualMode('home', 'fixture', mode, 'hold-across-outage');
    const confirmed = {...off, reportedState: target ? 'on' as const : 'off' as const, observedAt: 2};
    await runtime.observeLightState(confirmed);
    const initial = [...commands];
    await runtime.observeLightState({...off, reportedState: 'unknown', observedAt: 3});
    const returned = {...off, reportedState: target ? 'off' as const : 'on' as const, observedAt: 4};
    await runtime.observeLightState(returned);
    await runtime.observeLightState({...returned, observedAt: 5});
    assert.deepEqual(commands, [...initial, target]);
    assert.equal(store.light('home', 'fixture')?.overrideMode, mode);
    assert.equal(store.light('home', 'fixture')?.reportedState, returned.reportedState);
    await runtime.observeLightState({...confirmed, observedAt: 6});
    await runtime.observeLightState({...off, reportedState: 'unavailable', connected: false, observedAt: 7});
    runtime.setLifecycle('home', 'shadow', 4);
    await runtime.observeLightState({...returned, observedAt: 8});
    await runtime.reconcileLights();
    assert.deepEqual(commands, [...initial, target]);
  });
}

test('individual lamp recovery leaves other targets alone', async t => {
  const {prepare, runtime, store, ha} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.applyCoreFrame('home', [], demand, {});
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  const lamp = store.light('home', 'fixture');
  assert.ok(lamp);
  store.upsertLight({...lamp, id: 'other', entityId: 'light.other', overrideMode: 'forced_off', desiredOn: false});
  const requests: string[] = [];
  ha.setLight = async id => {requests.push(id);};
  await runtime.observeLightState({...off, reportedState: 'unavailable', connected: false, observedAt: 3});
  await runtime.observeLightState({...off, observedAt: 4});
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(requests, [off.entityId]);
});

test('a lamp lost again before fresh evidence cannot use its earlier recovery', async t => {
  const {prepare, runtime, commands} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.applyCoreFrame('home', [], demand, {});
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  const unavailable = {...off, reportedState: 'unavailable' as const, connected: false, observedAt: 3};
  await runtime.observeLightState(unavailable);
  await runtime.observeLightState({...off, observedAt: 4});
  await runtime.reconcileLights();
  assert.deepEqual(commands, [true], 'a concurrent catalog read cannot bypass the fresh frame');
  await runtime.observeLightState({...unavailable, observedAt: 5});
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(commands, [true]);
  await runtime.observeLightState({...off, observedAt: 6});
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(commands, [true, true]);
});

test('individual lamp recovery respects a pending-off hold and revoked authority', async t => {
  const {prepare, runtime, commands} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.applyCoreFrame('home', [], demand, {});
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  await runtime.observeLightState({...off, reportedState: 'unavailable', connected: false, observedAt: 3});
  await runtime.observeLightState({...off, observedAt: 4});
  runtime.applyCoreFrame('home', [], holding, {});
  await runtime.reconcileLights();
  assert.deepEqual(commands, [true]);
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(commands, [true, true]);
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 5});
  await runtime.observeLightState({...off, reportedState: 'unavailable', connected: false, observedAt: 6});
  await runtime.observeLightState({...off, observedAt: 7});
  runtime.releaseAuthority('home');
  runtime.applyCoreFrame('home', [], demand, {});
  await runtime.reconcileLights();
  assert.deepEqual(commands, [true, true]);
});

test('idle checkpoint reuse respects promotion, pending-off holds and physical retries', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  runtime.setLifecycle('home', 'active', 3);
  const missing = (at: number, expired = false) => runtime.applyCoreFrame('home', [],
    expired ? [{zoneId: 'desk', active: false, reason: 'none'}] : holding,
    {captured_at_ms: at, tokens: []}, 'missing');
  missing(1);
  missing(2);
  assert.deepEqual(commands, [], 'missing frames cannot arm control');
  assert.deepEqual(store.coreCheckpoint('home')?.value, {captured_at_ms: 1, tokens: []});
  runtime.applyCoreFrame('home', [], demand, {captured_at_ms: 3, tokens: []});
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  missing(4);
  missing(5);
  assert.deepEqual(store.coreCheckpoint('home')?.value, {captured_at_ms: 4, tokens: []});
  assert.deepEqual(commands, [true]);
  missing(6, true);
  missing(7, true);
  assert.deepEqual(store.coreCheckpoint('home')?.value, {captured_at_ms: 6, tokens: []});
  assert.deepEqual(commands, [true, false]);
  await settle();
  t.mock.timers.tick(5_000); await settle();
  assert.deepEqual(commands, [true, false], 'readback of the reported off state confirms the command');
  assert.equal(store.light('home', 'fixture')?.reportedState, 'off');
});

test('a Shadow hold cannot turn on a lamp after promotion, reconnect or re-lease', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  runtime.applyCoreFrame('home', [], demand, {});
  runtime.setLifecycle('home', 'active', 3);
  runtime.applyCoreFrame('home', [], holding, {});
  await runtime.reconcileLights();
  runtime.applyCoreFrame('home', [], holding, {});
  assert.deepEqual(commands, []);
  assert.equal(store.zones('home')[0]?.transition, 'pending_off');
  assert.equal(store.light('home', 'fixture')?.reportedState, 'off');
  assert.equal(store.light('home', 'fixture')?.desiredOn, true, 'the mapped zone is still active');
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(commands, [true]);
  runtime.setActiveLease(false);
  runtime.setActiveLease(true);
  runtime.applyCoreFrame('home', [], holding, {});
  await runtime.reconcileLights();
  assert.deepEqual(commands, [true]);
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(commands, [true, true]);
});

test('an already-on lamp keeps its normal off delay and a held zone never suppresses another live zone', async t => {
  const {prepare, runtime, commands, store} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  runtime.applyCoreFrame('home', [], demand, {});
  await runtime.observeLightState({...off, reportedState: 'on', observedAt: 2});
  runtime.applyCoreFrame('home', [], holding, {});
  assert.deepEqual(commands, [true]);
  runtime.applyCoreFrame('home', [], [], {});
  assert.deepEqual(commands, [true, false]);
  await runtime.observeLightState({...off, observedAt: 3});
  const lamp = store.light('home', 'fixture');
  assert.ok(lamp);
  store.upsertLight({...lamp, zoneIds: ['desk', 'reading']});
  runtime.applyCoreFrame('home', [], [...holding, {zoneId: 'reading', reason: 'direct_visibility', active: true}], {});
  assert.deepEqual(commands, [true, false, true]);
});

test('resumed automation waits for new evidence even when a held zone stays active', async t => {
  const {prepare, runtime, commands} = fixture(t);
  await prepare();
  runtime.setLifecycle('home', 'active', 3);
  await runtime.setManualMode('home', 'fixture', 'forced_off', 'manual-before-loss');
  runtime.applyCoreFrame('home', [], demand, {});
  await runtime.setManualMode('home', 'fixture', 'auto', 'resume-during-loss');
  runtime.applyCoreFrame('home', [], holding, {});
  assert.deepEqual(commands, []);
  runtime.applyCoreFrame('home', [], demand, {});
  assert.deepEqual(commands, [true]);
});
