import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import type {CoreControlPort} from '../services/core-oracle.js';
import type {HaLightState} from '../services/home-assistant.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

function deferred<T>() {
  return Promise.withResolvers<T>();
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const core: CoreControlPort = {
  mode: async () => {}, reported: async () => {},
  clear: async () => {}, reconcile: async () => {},
};

function fixture(t: TestContext, withLight = true) {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-runtime-races-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const candidates: HaLightState[] = ['light.first', 'light.second'].map((entityId) => ({
    entityId, name: entityId, reportedState: 'off', connected: true, observedAt: 1,
  }));
  const ha = Object.assign(new EventEmitter(), {
    connected: true,
    disconnect: () => {},
    lightCandidates: async () => candidates,
    setLight: async (_entityId: string, _on: boolean) => {},
  });
  const runtime = new EdgeRuntime({edgeId: 'edge-1', store, homeAssistant: ha,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 9).toString('base64'))});
  runtime.syncHome({id: 'home-1', name: 'Home', lifecycle: 'active',
    worldRevision: 1, configRevision: 0, eventSequence: 0});
  runtime.setActiveLease(true);
  if (withLight) store.upsertLight({homeId: 'home-1', id: 'fixture-1', name: 'First',
    entityId: 'light.first', zoneIds: ['zone-1'], outside: false, allowInferredOccupancy: false,
    managed: true, desiredOn: false, reportedState: 'off', overrideMode: 'auto',
    connected: true, lastReason: 'none', observedAt: 1});
  t.after(() => {
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return {runtime, store, ha, candidates, directory};
}

test('a late Home Assistant failure cannot restore a superseded mode or retry it', async (t) => {
  const {runtime, ha} = fixture(t);
  const requests: Array<ReturnType<typeof deferred<void>> & {on: boolean}> = [];
  ha.setLight = async (_id, on) => {
    const request = {...deferred<void>(), on};
    requests.push(request);
    await request.promise;
  };
  const first = runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'old-command');
  await turn();
  const second = runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'new-command');
  await turn();
  assert.deepEqual(requests.map((request) => request.on), [true, false],
    'a pending turn-on requires a compensating turn-off even if telemetry is still off');
  const [oldRequest, currentRequest] = requests;
  assert.ok(oldRequest && currentRequest);
  currentRequest.resolve();
  await second;
  oldRequest.reject(new Error('Late transport failure'));
  await first;
  const light = runtime.snapshot('home-1').lights[0];
  assert.ok(light);
  assert.equal(light.overrideMode, 'forced_off');
  assert.equal(light.desiredOn, false);
  assert.equal(light.reportedState, 'off');
});

test('a delayed native mode reply dispatches only the latest desired state', async (t) => {
  const {runtime, ha} = fixture(t);
  const modes: Array<ReturnType<typeof deferred<void>>> = [];
  const physical: boolean[] = [];
  runtime.attachCore({...core, mode: async () => {
    const operation = deferred<void>();
    modes.push(operation);
    await operation.promise;
  }});
  ha.setLight = async (_id, on) => { physical.push(on); };
  const first = runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'old-mode-command');
  const second = runtime.setManualMode('home-1', 'fixture-1', 'forced_off', 'new-mode-command');
  const [oldMode, currentMode] = modes;
  assert.ok(oldMode && currentMode);
  currentMode.resolve();
  await second;
  oldMode.resolve();
  await first;
  assert.deepEqual(physical, []);
  assert.equal(runtime.snapshot('home-1').lights[0]?.overrideMode, 'forced_off');
});

test('outdoor occupancy only commands eligible outdoor fixtures sharing a zone', async (t) => {
  const {runtime, store, ha} = fixture(t);
  const indoor = store.lights('home-1')[0];
  assert.ok(indoor);
  for (const [id, eligible] of [['outdoor', true], ['disabled', false]] as const) {
    store.upsertLight({...indoor, id, entityId: `light.${id}`, outside: true,
      allowInferredOccupancy: eligible});
  }
  const calls: string[] = [];
  ha.setLight = async (id, on) => { calls.push(`${id}:${on}`); };
  await runtime.applyZoneDemand('home-1', [{zoneId: 'zone-1', active: true,
    reason: 'blind_occupancy', outdoorOccupancy: true}]);
  assert.deepEqual(calls, ['light.outdoor:true']);
  assert.equal(store.lights('home-1').find(light => light.id === indoor.id)?.desiredOn, false);
  await runtime.applyZoneDemand('home-1', [{zoneId: 'zone-1', active: true,
    reason: 'direct_visibility', outdoorOccupancy: true}]);
  assert.equal(store.lights('home-1').every(light => light.desiredOn), true,
    'direct visibility remains available for each mapped fixture');
  await runtime.applyZoneDemand('home-1', [{zoneId: 'zone-1', active: true,
    reason: 'blind_occupancy', outdoorOccupancy: false}]);
  assert.equal(store.lights('home-1').find(light => light.id === indoor.id)?.desiredOn, true,
    'indoor blind occupancy still activates an indoor fixture');
  assert.equal(store.lights('home-1').find(light => light.id === 'disabled')?.desiredOn, false);
});

test('slow physical acknowledgements do not block new occupancy and zone frames', async (t) => {
  const {runtime, ha} = fixture(t);
  const request = deferred<void>();
  const commands: boolean[] = [];
  ha.setLight = async (_id, on) => { commands.push(on); await request.promise; };
  let finished = false;
  const first = runtime.applyZoneDemand('home-1', [{
    zoneId: 'zone-1', active: true, reason: 'direct_visibility',
  }]).then(() => { finished = true; });
  try {
    await turn();
    assert.equal(finished, true);
    await runtime.applyZoneDemand('home-1', [{zoneId: 'zone-1', active: false, reason: 'none'}]);
    assert.deepEqual(commands, [true, false]);
    assert.equal(runtime.snapshot('home-1').lights[0]?.desiredOn, false);
  } finally {
    request.resolve();
    await first;
    await turn();
  }
});

for (const action of ['stop', 'release', 'shadow'] as const) {
  test(`${action} fences an in-flight light failure`, async (t) => {
    const {runtime, ha} = fixture(t);
    const request = deferred<void>();
    ha.setLight = async () => await request.promise;
    const pending = runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'in-flight-command');
    await turn();
    if (action === 'stop') runtime.stop();
    else if (action === 'release') runtime.setActiveLease(false);
    else runtime.setLifecycle('home-1', 'shadow');
    const before = runtime.snapshot('home-1');
    request.reject(new Error('Late transport failure'));
    await pending;
    assert.deepEqual(runtime.snapshot('home-1'), before);
  });
}

test('background Home Assistant failures stay contained and occupancy clear is acknowledged', async (t) => {
  const {runtime, ha, store} = fixture(t);
  ha.lightCandidates = async () => { throw new Error('Disconnected during bootstrap'); };
  runtime.attachCore({...core,
    reported: async () => { throw new Error('Native runtime stopped'); },
    clear: async () => { throw new Error('Native clear rejected'); },
  });
  ha.emit('connected');
  ha.emit('light-state', {entityId: 'light.first', name: 'First', reportedState: 'off',
    connected: true, observedAt: 2} satisfies HaLightState);
  await turn();
  store.upsertOccupancy({homeId: 'home-1', sectionId: 'section-1', name: 'Section',
    count: 1, confidence: 'uncertain', outdoor: false, lastEvidenceMonotonicMs: 0});
  await assert.rejects(runtime.clearOccupancy('home-1', 'section-1'), /Native clear rejected/u);
  assert.equal(runtime.snapshot('home-1').occupancy[0]?.count, 1);
});

test('an invalid light batch and a failed database write leave no partial selection', async (t) => {
  const {runtime, store} = fixture(t, false);
  await assert.rejects(runtime.addLights('home-1', [
    {entityId: 'light.first'}, {entityId: 'light.missing'},
  ], 'invalid-batch', 0), /unavailable/u);
  assert.deepEqual(store.lights('home-1'), []);
  assert.equal(store.home('home-1')?.configRevision, 0);
  assert.deepEqual(store.pendingEvents(), []);
  const upsert = store.upsertLight.bind(store);
  store.upsertLight = (light) => {
    upsert(light);
    if (light.entityId === 'light.second') throw new Error('Synthetic database failure');
  };
  await assert.rejects(runtime.addLights('home-1', [
    {entityId: 'light.first'}, {entityId: 'light.second'},
  ], 'database-batch', 0), /Synthetic database failure/u);
  assert.deepEqual(store.lights('home-1'), []);
  assert.equal(store.home('home-1')?.configRevision, 0);
  assert.equal(store.commandResult('database-batch'), undefined);
});

test('concurrent light selections recheck their revision and duplicate requests share one operation', async (t) => {
  const {runtime, store, ha, candidates} = fixture(t, false);
  const requested: Array<ReturnType<typeof deferred<HaLightState[]>>> = [];
  ha.lightCandidates = async () => {
    const request = deferred<HaLightState[]>();
    requested.push(request);
    return await request.promise;
  };
  const first = runtime.addLights('home-1', [{entityId: 'light.first'}], 'first-selection', 0);
  const duplicate = runtime.addLights('home-1', [{entityId: 'light.first'}], 'first-selection', 0);
  const second = runtime.addLights('home-1', [{entityId: 'light.second'}], 'second-selection', 0);
  assert.equal(requested.length, 2);
  const [firstRequest, secondRequest] = requested;
  assert.ok(firstRequest && secondRequest);
  firstRequest.resolve(candidates);
  assert.deepEqual(await first, await duplicate);
  secondRequest.resolve(candidates);
  await assert.rejects(second, /revision conflict/u);
  assert.equal(store.lights('home-1').length, 1);
  assert.equal(store.home('home-1')?.configRevision, 1);
});

test('Home Assistant disconnect and missing bootstrap entities invalidate cached telemetry', async (t) => {
  const {runtime, ha, store} = fixture(t);
  const before = store.lights('home-1')[0]!;
  ha.connected = false;
  ha.emit('disconnected');
  await turn();
  let light = runtime.snapshot('home-1').lights[0]!;
  assert.equal(light.connected, false);
  assert.equal(light.reportedState, 'unavailable');
  assert.equal(light.overrideMode, before.overrideMode);
  assert.equal(light.desiredOn, before.desiredOn);
  store.upsertLight(before);
  ha.lightCandidates = async () => [];
  await runtime.reconcileLights();
  light = runtime.snapshot('home-1').lights[0]!;
  assert.equal(light.connected, false);
  assert.equal(light.reportedState, 'unavailable');
  assert.equal(light.overrideMode, 'auto');
});

function forcedLights(t: TestContext, count: number) {
  const f = fixture(t);
  const first = f.store.light('home-1', 'fixture-1');
  assert.ok(first);
  f.candidates.length = 0;
  f.store.transaction(() => {
    for (let i = 1; i <= count; i++) {
      const entityId = 'light.lamp_' + i;
      f.candidates.push({entityId, name: entityId, reportedState: 'off', connected: true, observedAt: 2});
      f.store.upsertLight({...first, entityId, id: 'fixture-' + i, overrideMode: 'forced_on', desiredOn: true});
    }
  });
  return f;
}

test('a lease granted during reconnect restores forced modes but still gates automatic demand', async t => {
  const {runtime, store, ha, candidates} = forcedLights(t, 2);
  const automatic = store.light('home-1', 'fixture-2');
  assert.ok(automatic);
  store.upsertLight({...automatic, overrideMode: 'auto', lastReason: 'direct_visibility'});
  runtime.setActiveLease(false);
  const catalog = deferred<HaLightState[]>();
  ha.lightCandidates = () => catalog.promise;
  const sent: string[] = [];
  ha.setLight = async id => {sent.push(id);};
  const pending = runtime.reconcileLights();
  runtime.setActiveLease(true);
  catalog.resolve(candidates);
  await pending;
  assert.deepEqual(sent, ['light.lamp_1']);
  runtime.applyCoreFrame('home-1', [], [{zoneId: 'zone-1', active: true, reason: 'direct_visibility'}], {});
  assert.deepEqual(sent, ['light.lamp_1', 'light.lamp_2']);
});

test('reconnect makes bounded progress past a stalled fixture and waits for its receipt', async t => {
  const {runtime, ha, candidates, store} = forcedLights(t, 40);
  const first = deferred<void>();
  const rest = deferred<void>();
  const sent: string[] = [];
  ha.setLight = async (id, on) => {
    assert.equal(on, true);
    sent.push(id);
    await (sent.length === 1 ? first : rest).promise;
  };
  let done = false;
  const pending = runtime.reconcileLights().then(() => {done = true;});
  try {
    await turn();
    assert.ok(sent.length > 1 && sent.length <= 16, 'independent requests must be concurrent and bounded');
    rest.resolve();
    await turn();
    assert.deepEqual([...sent].sort(), candidates.map(c => c.entityId).sort());
    assert.equal(done, false);
    assert.ok(store.lights('home-1').every(l => l.reportedState === 'off'), 'receipts are not observations');
  } finally {
    rest.resolve();
    first.resolve();
    await pending;
  }
  assert.equal(done, true);
});

for (const interrupt of ['stop', 'lease-loss', 'new-lease', 'disconnect'] as const) {
  test(`reconnect claims no new lights after ${interrupt}`, async t => {
    const {runtime, ha} = forcedLights(t, 40);
    const hold = deferred<void>();
    const sent: string[] = [];
    ha.setLight = async id => {sent.push(id); await hold.promise;};
    const pending = runtime.reconcileLights();
    await turn();
    const started = sent.length;
    if (interrupt === 'stop') runtime.stop();
    else if (interrupt === 'disconnect') ha.emit('disconnected');
    else {
      runtime.setActiveLease(false);
      if (interrupt === 'new-lease') runtime.setActiveLease(true);
    }
    hold.resolve();
    await pending;
    await turn();
    assert.ok(started > 0 && started <= 16);
    assert.equal(sent.length, started);
  });
}

for (const source of ['fresh', 'missing'] as const) {
  test(`stable ${source} frames reuse prior staging and notice independent durable writes`, t => {
    const {runtime, store, directory} = fixture(t);
    const section = {homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 0,
      confidence: 'uncertain' as const, outdoor: false, lastEvidenceMonotonicMs: 0};
    const demand = {zoneId: 'zone-1', active: false, reason: 'none' as const};
    const session = Symbol();
    const frame = (at: number, state: 'uncertain' | 'blocked' = 'uncertain') =>
      runtime.applyCoreFrame('home-1', [section], [{...demand, sight: {zoneId: demand.zoneId, state}}],
        {captured_at_ms: at, tokens: []}, source, session);
    frame(1);
    frame(2);
    frame(3);
    const readZones = t.mock.method(store, 'zones');
    const readLights = t.mock.method(store, 'lights');
    const readOccupancy = t.mock.method(store, 'occupancyBySection');
    for (let i = 4; i <= 10; ++i) frame(i, 'blocked');
    assert.equal(readZones.mock.callCount() + readLights.mock.callCount() + readOccupancy.mock.callCount(),
      0, 'unchanged frames should not decode the catalog again');
    assert.equal(runtime.latestSight('home-1').zones[0]?.state, 'blocked');
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: source === 'fresh' ? 10 : 1, tokens: []});
    const lamp = store.light('home-1', 'fixture-1');
    assert.ok(lamp);
    store.upsertLight({...lamp, desiredOn: true});
    frame(11);
    assert.equal(store.light('home-1', lamp.id)?.desiredOn, false, 'direct writes need no event to invalidate');
    frame(12);
    frame(13);
    const other = new DatabaseSync(join(directory, 'edge.sqlite'));
    try {
      other.exec("DELETE FROM zones WHERE home_id='home-1'; DELETE FROM occupancy WHERE home_id='home-1'");
      frame(14);
      assert.equal(store.zones('home-1')[0]?.id, demand.zoneId);
      assert.deepEqual(store.sectionOccupancy('home-1', 'hall'), section);
    } finally { other.close(); }
    frame(15);
    section.count = -1;
    assert.throws(() => frame(16), /non-negative/);
    section.count = 1;
    frame(17);
    assert.equal(store.sectionOccupancy('home-1', 'hall')?.count, 1);
    frame(18);
    assert.throws(() => store.transaction(() => {
      store.clearOccupancy('home-1');
      frame(19);
      throw new Error('abort outer frame');
    }), /abort outer frame/);
    frame(20);
    assert.equal(store.sectionOccupancy('home-1', 'hall')?.count, 1);
  });
}

test('identical batches with duplicate transitions replay each change in order', t => {
  const {runtime, store} = fixture(t, false);
  const off = {zoneId: 'z', active: false, reason: 'none' as const};
  const on = {...off, active: true, reason: 'direct_visibility' as const};
  const section = {homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 0,
    confidence: 'uncertain' as const, outdoor: false, lastEvidenceMonotonicMs: 0};
  for (let i = 0; i < 4; i++) {
    runtime.applyCoreFrame('home-1', [section, {...section, count: 1}], [off, on], {});
  }
  assert.deepEqual(store.pendingEvents().map(event => event.kind),
    Array(4).fill(['section_occupancy', 'section_occupancy', 'zone_runtime', 'zone_runtime']).flat());
});

test('unchanged missing frames leave SQLite untouched but refresh live sight', t => {
  const {runtime, store, directory} = fixture(t, false);
  const reader = new DatabaseSync(join(directory, 'edge.sqlite'), {readOnly: true});
  const frame = (at: number, state: 'uncertain' | 'blocked') => runtime.applyCoreFrame('home-1',
    [{homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 0,
      confidence: 'uncertain', outdoor: false, lastEvidenceMonotonicMs: 0}],
    [{zoneId: 'desk', active: false, reason: 'none', sight: {zoneId: 'desk', state}}],
    {captured_at_ms: at, tokens: []}, 'missing');
  try {
    const version = () => reader.prepare('PRAGMA data_version').get()?.data_version;
    frame(1, 'uncertain');
    const first = store.coreCheckpoint('home-1');
    assert.deepEqual(first?.value, {captured_at_ms: 1, tokens: []});
    const initialVersion = version();
    assert.equal(typeof initialVersion, 'number');
    for (let i = 2; i <= 100; ++i) frame(i, 'blocked');
    assert.equal(version(), initialVersion);
    assert.deepEqual(store.coreCheckpoint('home-1'), first);
    assert.equal(runtime.latestSight('home-1').zones[0]?.state, 'blocked');
    assert.deepEqual(store.pendingEvents().map(event => event.kind), ['section_occupancy', 'zone_runtime']);
    runtime.applyCoreFrame('home-1', [], [], {captured_at_ms: 101, tokens: []});
    assert.notEqual(version(), initialVersion, 'fresh evidence always commits');
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: 101, tokens: []});
    assert.deepEqual(runtime.latestSight('home-1').zones, []);
  } finally {
    reader.close();
  }
});

test('idle reuse stays home-scoped and never hides a token, extension or replacement checkpoint', t => {
  const {runtime, store} = fixture(t, false);
  runtime.upsertHome({id: 'home-2', name: 'Second'});
  const empty = (at: number) => ({captured_at_ms: at, tokens: []});
  const apply = (value: unknown, homeId = 'home-1') => runtime.applyCoreFrame(homeId, [], [], value, 'missing');
  const saved = (homeId = 'home-1') => store.coreCheckpoint(homeId)?.value;
  apply(empty(1));
  apply(empty(2), 'home-2');
  apply(empty(3));
  assert.deepEqual(saved(), empty(1));
  assert.deepEqual(saved('home-2'), empty(2));
  for (const value of [
    {captured_at_ms: 4, tokens: [{id: 'occupied'}]},
    {captured_at_ms: 5, tokens: [{id: 'occupied'}]},
    empty(6),
    {...empty(7), extra: 'future restore data'},
    {...empty(8), extra: 'future restore data'},
    empty(9),
    empty(-1),
    empty(10),
    {tokens: []},
    empty(11),
    empty(0),
  ]) {
    apply(value);
    assert.deepEqual(saved(), value);
  }
  const checkpoint = store.coreCheckpoint('home-1');
  assert.ok(checkpoint);
  store.saveCoreCheckpoint('home-1', {captured_at_ms: 1, tokens: [{id: 'replacement'}]}, checkpoint.savedAtUnixMs);
  apply(empty(12));
  assert.deepEqual(saved(), empty(12));
  const home = store.home('home-1');
  assert.ok(home);
  store.upsertHome({...home, configRevision: home.configRevision + 1});
  apply(empty(13));
  assert.deepEqual(saved(), empty(13));
  runtime.syncWorldRevision('home-1', home.worldRevision + 1);
  apply(empty(14));
  assert.deepEqual(saved(), empty(14));
  runtime.setActiveLease(false);
  runtime.setActiveLease(true);
  apply(empty(15));
  assert.deepEqual(saved(), empty(15));
  runtime.stop();
  runtime.start();
  apply(empty(16));
  assert.deepEqual(saved(), empty(16));
});

test('a failed missing-frame transition rolls back and its retry commits events with the checkpoint', t => {
  const {runtime, store, directory} = fixture(t, false);
  const db = new DatabaseSync(join(directory, 'edge.sqlite'));
  const frame = (at: number, active: boolean) => runtime.applyCoreFrame('home-1', [],
    [{zoneId: 'zone', active, reason: active ? 'direct_visibility' : 'none'}],
    {captured_at_ms: at, tokens: []}, 'missing');
  try {
    frame(1, false);
    const before = store.coreCheckpoint('home-1');
    const events = store.pendingEvents();
    db.exec(`CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON core_checkpoints
      BEGIN SELECT RAISE(ABORT, 'checkpoint unavailable'); END`);
    frame(2, false);
    assert.throws(() => frame(3, true), /checkpoint unavailable/u);
    assert.deepEqual(store.coreCheckpoint('home-1'), before);
    assert.deepEqual(store.pendingEvents(), events);
    assert.equal(store.zones('home-1')[0]?.active, false);
    db.exec('DROP TRIGGER reject_checkpoint');
    frame(3, true);
    frame(4, true);
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: 3, tokens: []});
    assert.equal(store.pendingEvents().length, events.length + 1);
    assert.equal(store.zones('home-1')[0]?.active, true);
    db.exec("DELETE FROM core_checkpoints WHERE home_id='home-1'");
    frame(5, true);
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: 5, tokens: []});
  } finally {
    db.close();
  }
});

test('native frame persistence rolls back atomically before physical dispatch', async (t) => {
  const {runtime, store, ha, directory} = fixture(t);
  const verifyDurable = (): void => {
    const reopened = new EdgeStore(join(directory, 'edge.sqlite'));
    try {
      assert.deepEqual(reopened.coreCheckpoint('home-1'), store.coreCheckpoint('home-1'));
      assert.deepEqual(reopened.pendingEvents(10000), store.pendingEvents(10000));
      assert.deepEqual(reopened.occupancy('home-1'), store.occupancy('home-1'));
      assert.deepEqual(reopened.zones('home-1'), store.zones('home-1'));
      assert.deepEqual(reopened.lights('home-1'), store.lights('home-1'));
      assert.deepEqual(reopened.home('home-1'), store.home('home-1'));
    } finally { reopened.close(); }
  };
  const occupancy = [{homeId: 'home-1', sectionId: 'section-1', name: 'Room', count: 1,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 200}];
  const demands = [{zoneId: 'zone-1', active: true, reason: 'direct_visibility' as const}];
  const checkpoint = {captured_at_ms: 200, tokens: []};
  const previousCheckpoint = {captured_at_ms: 100, tokens: []};
  store.saveCoreCheckpoint('home-1', previousCheckpoint, 100);
  const before = runtime.snapshot('home-1');
  const beforeEvents = store.pendingEvents(10000);
  const beforeCheckpoint = store.coreCheckpoint('home-1');
  const calls: boolean[] = [];
  ha.setLight = async (_id, on) => {
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, checkpoint,
      'physical dispatch follows the last durable frame write');
    calls.push(on);
  };
  const write = t.mock.method(store, 'saveCoreCheckpoint', () => {
    throw new Error('Injected checkpoint failure');
  });
  assert.throws(() => runtime.applyCoreFrame('home-1', occupancy, demands, checkpoint),
    /Injected checkpoint failure/);
  await turn();
  assert.deepEqual(runtime.snapshot('home-1'), before);
  assert.deepEqual(store.pendingEvents(10000), beforeEvents);
  assert.deepEqual(store.coreCheckpoint('home-1'), beforeCheckpoint);
  assert.deepEqual(calls, [], 'rolled-back light demand never reaches Home Assistant');
  verifyDurable();
  write.mock.restore();
  runtime.applyCoreFrame('home-1', occupancy, demands, checkpoint);
  await turn();
  assert.deepEqual(calls, [true]);
  assert.equal(store.sectionOccupancy('home-1', 'section-1')?.count, 1);
  assert.equal(store.zones('home-1')[0]?.active, true);
  assert.equal(store.lights('home-1')[0]?.desiredOn, true);
  assert.deepEqual(store.pendingEvents(10000).slice(beforeEvents.length).map(event => event.kind),
    ['section_occupancy', 'zone_runtime', 'light_runtime']);
  verifyDurable();
});

test('native frame home mismatch and late invalid occupancy leave no partial state', (t) => {
  const {runtime, store} = fixture(t);
  const first = {homeId: 'home-1', sectionId: 'section-1', name: 'Room', count: 1,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 200};
  const before = runtime.snapshot('home-1');
  const events = store.pendingEvents(10000);
  assert.throws(() => runtime.applyCoreFrame('home-1', [first, {...first, homeId: 'home-2'}], [], {}),
    /another home/);
  assert.throws(() => runtime.applyCoreFrame('home-1', [first, {...first, sectionId: 'bad', count: -1}], [], {}),
    /non-negative integer/);
  assert.deepEqual(runtime.snapshot('home-1'), before);
  assert.deepEqual(store.pendingEvents(10000), events);
  assert.equal(store.coreCheckpoint('home-1'), undefined);
});

for (const mode of ['shadow', 'forced_off', 'external_override'] as const) {
  test(`native frames preserve ${mode} actuation safeguards`, async (t) => {
    const {runtime, store, ha} = fixture(t);
    const calls: boolean[] = [];
    ha.setLight = async (_id, on) => { calls.push(on); };
    if (mode === 'shadow') runtime.setLifecycle('home-1', 'shadow');
    else {
      const light = store.light('home-1', 'fixture-1');
      assert.ok(light);
      store.upsertLight({...light, overrideMode: mode});
    }
    runtime.applyCoreFrame('home-1', [], [{zoneId: 'zone-1', active: true,
      reason: 'direct_visibility'}], {captured_at_ms: 200, tokens: []});
    await turn();
    assert.deepEqual(calls, []);
    assert.equal(store.light('home-1', 'fixture-1')?.desiredOn, mode === 'shadow');
  });
}

for (const action of ['disconnect', 'live', 'stop-restart', 'new-catalog'] as const) {
  test(`HA catalog paused at a native reply cannot overwrite ${action}`, async t => {
    const {runtime, store, ha, candidates} = fixture(t);
    const first = store.light('home-1', 'fixture-1');
    assert.ok(first);
    store.upsertLight({...first, id: 'fixture-2', entityId: 'light.second'});
    const entered = deferred<void>();
    const release = deferred<void>();
    let paused = false;
    runtime.attachCore({...core, reported: async id => {
      if (id === 'fixture-1' && !paused) {
        paused = true; entered.resolve(); await release.promise;
      }
    }});
    const stale = runtime.reconcileLights();
    try {
      await entered.promise;
      if (action === 'disconnect') {ha.connected = false; ha.emit('disconnected'); await turn();}
      else if (action === 'stop-restart') {runtime.stop(); runtime.start();}
      else if (action === 'new-catalog') {
        ha.lightCandidates = async () => candidates.map(value => ({...value, reportedState: 'on', observedAt: 20}));
        await runtime.reconcileLights();
      } else {
        await runtime.observeLightState({entityId: 'light.second', name: 'Second',
          reportedState: 'on', connected: true, observedAt: 20});
      }
      const expected = store.light('home-1', 'fixture-2');
      const events = store.pendingEvents();
      release.resolve(); await stale;
      assert.deepEqual(store.light('home-1', 'fixture-2'), expected);
      assert.deepEqual(store.pendingEvents(), events, 'stale catalog emits no later state');
    } finally {release.resolve(); await stale;}
  });
}

test('live state received during catalog fetch is not marked missing', async t => {
  const {runtime, store, ha} = fixture(t);
  const catalog = deferred<HaLightState[]>();
  ha.lightCandidates = async () => await catalog.promise;
  const reconciliation = runtime.reconcileLights();
  await runtime.observeLightState({entityId: 'light.first', name: 'First',
    reportedState: 'on', connected: true, observedAt: 20});
  const expected = store.light('home-1', 'fixture-1');
  catalog.resolve([]); await reconciliation;
  assert.deepEqual(store.light('home-1', 'fixture-1'), expected);
});

for (const replacement of ['live', 'catalog'] as const) {
  test(`a newer ${replacement} fences old live observations across homes`, async t => {
    const {runtime, store, ha} = fixture(t);
    const first = store.light('home-1', 'fixture-1'); assert.ok(first);
    runtime.syncHome({id: 'home-2', name: 'Other', lifecycle: 'shadow',
      worldRevision: 1, configRevision: 0, eventSequence: 0});
    store.upsertLight({...first, homeId: 'home-2'});
    const entered = deferred<void>(); const release = deferred<void>(); let paused = false;
    runtime.attachCore({...core, reported: async () => {
      if (!paused) {paused = true; entered.resolve(); await release.promise;}
    }});
    const old = runtime.observeLightState({entityId: 'light.first', name: 'First',
      reportedState: 'off', connected: true, observedAt: 10});
    try {
      await entered.promise;
      const newer: HaLightState = {entityId: 'light.first', name: 'First',
        reportedState: 'on', connected: true, observedAt: 20};
      if (replacement === 'live') await runtime.observeLightState(newer);
      else {ha.lightCandidates = async () => [newer]; await runtime.reconcileLights();}
      const expected = store.light('home-2', 'fixture-1');
      release.resolve(); await old;
      assert.deepEqual(store.light('home-2', 'fixture-1'), expected);
      assert.equal(expected?.reportedState, 'on');
    } finally {release.resolve(); await old;}
  });
}
