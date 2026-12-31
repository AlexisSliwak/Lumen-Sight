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

test('a failed report preserves the last committed state and pending attribution until retry', async t => {
  const {runtime, store, directory} = fixture(t);
  const attribution: boolean[] = [];
  runtime.attachCore({...core, reported: async (_id, _state, _at, commanded) => {
    attribution.push(commanded);
  }});
  await runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'switch-on');
  using db = new DatabaseSync(join(directory, 'edge.sqlite'));
  const before = store.lights('home-1');
  const events = store.pendingEvents();
  const sequence = store.home('home-1')?.eventSequence;
  const report: HaLightState = {entityId: 'light.first', name: 'First', reportedState: 'on',
    connected: true, observedAt: 50};
  db.exec(`CREATE TRIGGER reject_report BEFORE INSERT ON outbox
    BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`);
  await assert.rejects(runtime.observeLightState(report), /outbox unavailable/u);
  assert.deepEqual(store.lights('home-1'), before);
  assert.deepEqual(store.pendingEvents(), events);
  assert.equal(store.home('home-1')?.eventSequence, sequence);
  assert.deepEqual(attribution, []);
  db.exec('DROP TRIGGER reject_report');
  await runtime.observeLightState(report);
  assert.deepEqual(attribution, [true]);
  assert.equal(store.light('home-1', 'fixture-1')?.reportedState, 'on');
  assert.equal(store.pendingEvents().length, events.length + 1);
  assert.equal(store.pendingEvents().at(-1)?.payload, JSON.stringify(store.lights('home-1')[0]));
});

test('a transport failure keeps its retry when the unavailable report rolls back', async t => {
  const {runtime, store, directory, ha} = fixture(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  using db = new DatabaseSync(join(directory, 'edge.sqlite'));
  const requests: boolean[] = [];
  ha.setLight = async (_id, on) => {
    requests.push(on);
    if (requests.length === 1) {
      db.exec(`CREATE TRIGGER reject_report BEFORE INSERT ON outbox
        BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`);
      throw new Error('transport failure');
    }
  };
  await assert.rejects(runtime.setManualMode('home-1', 'fixture-1', 'forced_on', 'switch-on'),
    /outbox unavailable/u);
  assert.equal(store.light('home-1', 'fixture-1')?.desiredOn, true);
  assert.equal(store.light('home-1', 'fixture-1')?.reportedState, 'off');
  db.exec('DROP TRIGGER reject_report');
  t.mock.timers.tick(1_000);
  await turn();
  assert.deepEqual(requests, [true, true]);
  await runtime.observeLightState({entityId: 'light.first', name: 'First', reportedState: 'on',
    connected: true, observedAt: 51});
  t.mock.timers.tick(30_000);
  await turn();
  assert.deepEqual(requests, [true, true]);
});

for (const rollback of [false, true]) {
  test(`a failed reversal keeps its retry and attributes the late command (rollback: ${rollback})`, async t => {
    const {runtime, store, directory, ha} = fixture(t);
    t.mock.timers.enable({apis: ['setTimeout']});
    using db = new DatabaseSync(join(directory, 'edge.sqlite'));
    const requests: boolean[] = [];
    const attribution: boolean[] = [];
    runtime.attachCore({...core, reported: async (_id, _state, _at, commanded) => {
      attribution.push(commanded);
    }});
    ha.setLight = async (_id, on) => {
      requests.push(on);
      if (requests.length === 2) {
        if (rollback) db.exec(`CREATE TRIGGER reject_report BEFORE INSERT ON outbox
          BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`);
        throw new Error('transport failure');
      }
    };
    await runtime.applyZoneDemand('home-1', [
      {zoneId: 'zone-1', active: true, reason: 'direct_visibility'},
    ]);
    await runtime.applyZoneDemand('home-1', []);
    await turn();
    const failed = store.light('home-1', 'fixture-1');
    assert.equal(failed?.desiredOn, false);
    assert.equal(failed?.reportedState, rollback ? 'off' : 'unavailable');
    if (rollback) db.exec('DROP TRIGGER reject_report');
    t.mock.timers.tick(999);
    assert.deepEqual(requests, [true, false]);
    t.mock.timers.tick(1);
    await turn();
    assert.deepEqual(requests, [true, false, false]);
    const report = {entityId: 'light.first', name: 'First', connected: true};
    await runtime.observeLightState({...report, reportedState: 'on', observedAt: 50});
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'auto');
    await runtime.observeLightState({...report, reportedState: 'off', observedAt: 51});
    t.mock.timers.tick(30_000);
    await turn();
    assert.deepEqual(requests, [true, false, false]);
    await runtime.observeLightState({...report, reportedState: 'on', observedAt: 52});
    assert.deepEqual(attribution, [true, true, false]);
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'external_override');
  });

  test(`two refused reversals retain the original request until its report (rollback: ${rollback})`, async t => {
    const {runtime, store, directory, ha} = fixture(t);
    t.mock.timers.enable({apis: ['setTimeout']});
    using db = new DatabaseSync(join(directory, 'edge.sqlite'));
    const requests: boolean[] = [];
    const attribution: boolean[] = [];
    runtime.attachCore({...core, reported: async (_id, _state, _at, commanded) => {
      attribution.push(commanded);
    }});
    ha.setLight = async (_id, on) => {
      requests.push(on);
      if (requests.length === 2 || requests.length === 3) {
        if (rollback) db.exec(`CREATE TRIGGER reject_report BEFORE INSERT ON outbox
          BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`);
        throw new Error('refused');
      }
    };
    for (const active of [true, false, true, false]) {
      await runtime.applyZoneDemand('home-1', [{zoneId: 'zone-1', active, reason: 'direct_visibility'}]);
      await turn();
      if (rollback) db.exec('DROP TRIGGER IF EXISTS reject_report');
    }
    assert.deepEqual(requests, [true, false, true, false]);
    const report = {entityId: 'light.first', name: 'First', connected: true};
    await runtime.observeLightState({...report, reportedState: 'on', observedAt: 50});
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'auto');
    await runtime.observeLightState({...report, reportedState: 'off', observedAt: 51});
    assert.deepEqual(attribution, [true, true]);
    await runtime.observeLightState({...report, reportedState: 'on', observedAt: 52});
    assert.deepEqual(attribution, [true, true, false]);
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'external_override');
    t.mock.timers.tick(31_000);
    await turn();
    assert.deepEqual(requests, [true, false, true, false]);
  });
}

for (const failures of [1, 4]) {
  test(`manual changes win after ${failures} failed automatic reversals`, async t => {
    const {runtime, store, ha} = fixture(t);
    t.mock.timers.enable({apis: ['setTimeout']});
    const requests: boolean[] = [];
    const attribution: boolean[] = [];
    runtime.attachCore({...core, reported: async (_id, _state, _at, commanded) => {
      attribution.push(commanded);
    }});
    ha.setLight = async (_id, on) => {
      requests.push(on);
      if (requests.length > 1 && requests.length <= failures + 1) throw new Error('refused');
    };
    const targets = Array.from({length: failures + 2}, (_, index) => index % 2 === 0);
    for (const active of targets) {
      await runtime.applyZoneDemand('home-1', [{zoneId: 'zone-1', active, reason: 'direct_visibility'}]);
      await turn();
    }
    assert.deepEqual(requests, targets);
    const on = targets.at(-1);
    const report = {entityId: 'light.first', name: 'First', connected: true};
    await runtime.observeLightState({...report, reportedState: on ? 'on' : 'off', observedAt: 50});
    await runtime.observeLightState({...report, reportedState: on ? 'off' : 'on', observedAt: 51});
    t.mock.timers.tick(31_000);
    await turn();
    assert.deepEqual(attribution, [true, false]);
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'external_override');
    assert.deepEqual(requests, targets);
  });
}

async function refusedTarget(t: TestContext, targets: boolean[]) {
  const {runtime, store, ha} = fixture(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  const requests: boolean[] = [];
  const attribution: boolean[] = [];
  runtime.attachCore({...core, reported: async (_id, _state, _at, commanded) => {
    attribution.push(commanded);
  }});
  ha.setLight = async (_id, on) => {
    requests.push(on);
    if (requests.length === targets.length) throw new Error('refused');
  };
  const demand = (active: boolean) => runtime.applyZoneDemand('home-1', [
    {zoneId: 'zone-1', active, reason: 'direct_visibility'},
  ]);
  for (const target of targets) {
    await demand(target);
    await turn();
  }
  assert.deepEqual(requests, targets);
  const state = (on: boolean, observedAt: number): HaLightState => ({
    entityId: 'light.first', name: 'First', connected: true, observedAt, reportedState: on ? 'on' : 'off',
  });
  return {runtime, store, ha, requests, attribution, demand, state};
}

for (const target of [false, true]) {
  test(`a reconnect cannot confirm a refused target of ${target ? 'on' : 'off'}`, async t => {
    const targets = target ? [true, false, true] : [true, false];
    const {runtime, store, ha, requests, attribution, state} = await refusedTarget(t, targets);
    if (target) await runtime.observeLightState(state(true, 50));
    ha.lightCandidates = async () => [state(target, 51)];
    await runtime.reconcileLights();
    await runtime.observeLightState(state(!target, 52));
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'auto');
    assert.deepEqual(attribution, target ? [true, false, true] : [false, true]);
    t.mock.timers.tick(1_000);
    await turn();
    assert.deepEqual(requests, [...targets, target]);
    await runtime.observeLightState(state(target, 53));
    await runtime.observeLightState(state(!target, 54));
    assert.deepEqual(attribution.slice(-2), [true, false]);
    assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'external_override');
  });
}

test('reconnecting after the last late report retries a refused target just once', async t => {
  const {runtime, ha, requests, attribution, state} = await refusedTarget(t, [true, false]);
  const receipt = deferred<void>();
  ha.lightCandidates = async () => [state(true, 50)];
  ha.setLight = async (_id, on) => {
    requests.push(on);
    await receipt.promise;
  };
  const reconnect = runtime.reconcileLights();
  await turn();
  assert.deepEqual(requests, [true, false, false]);
  t.mock.timers.tick(1_000);
  await turn();
  receipt.resolve();
  await reconnect;
  await runtime.observeLightState(state(false, 51));
  assert.deepEqual(attribution, [true, true]);
  t.mock.timers.tick(31_000);
  await turn();
  assert.deepEqual(requests, [true, false, false]);
});

test('returning to the reported state after a refused target needs no command', async t => {
  const {runtime, store, requests, attribution, demand, state} = await refusedTarget(t, [true, false]);
  await runtime.observeLightState(state(true, 50));
  await demand(true);
  t.mock.timers.tick(31_000);
  await turn();
  assert.deepEqual(requests, [true, false]);
  await runtime.observeLightState(state(false, 51));
  assert.deepEqual(attribution, [true, false]);
  assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'external_override');
});

test('a refused retry does not erase an earlier accepted reversal', async t => {
  const {runtime, store, ha} = fixture(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  const requests: boolean[] = [];
  ha.lightCandidates = async () => [];
  ha.setLight = async (_id, on) => {
    requests.push(on);
    if (requests.length === 3) throw new Error('refused');
  };
  const demand = [{zoneId: 'zone-1', active: true, reason: 'direct_visibility' as const}];
  await runtime.applyZoneDemand('home-1', demand);
  await runtime.applyZoneDemand('home-1', []);
  t.mock.timers.tick(5_000);
  await turn();
  await runtime.applyZoneDemand('home-1', demand);
  assert.deepEqual(requests, [true, false, false, true]);
  const report = {entityId: 'light.first', name: 'First', connected: true};
  await runtime.observeLightState({...report, reportedState: 'on', observedAt: 50});
  await runtime.observeLightState({...report, reportedState: 'off', observedAt: 51});
  await runtime.observeLightState({...report, reportedState: 'on', observedAt: 52});
  assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'auto');
  await runtime.observeLightState({...report, reportedState: 'off', observedAt: 53});
  assert.equal(store.light('home-1', 'fixture-1')?.overrideMode, 'external_override');
});

test('ignored writes cannot confirm a frame or advance its event sequence', t => {
  const {runtime, store, directory} = fixture(t, false);
  using db = new DatabaseSync(join(directory, 'edge.sqlite'));
  const occupancy = [{homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 1,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 10}];
  const apply = () => runtime.applyCoreFrame('home-1', occupancy,
    [{zoneId: 'z', active: true, reason: 'direct_visibility'}], {captured_at_ms: 10, tokens: []});
  assert.throws(() => store.appendEvent('other-home', 'test', {}), /Unknown home/u);
  for (const table of ['occupancy', 'zones', 'outbox', 'core_checkpoints']) {
    db.exec(`CREATE TRIGGER skip_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(apply, /not persisted/u, table);
    db.exec('DROP TRIGGER skip_write');
    assert.deepEqual(store.occupancy('home-1'), []);
    assert.deepEqual(store.zones('home-1'), []);
    assert.deepEqual(store.pendingEvents(), []);
    assert.equal(store.home('home-1')?.eventSequence, 0);
    assert.equal(store.coreCheckpoint('home-1'), undefined);
  }
  apply();
  assert.deepEqual(store.pendingEvents().map(event => event.sequence), [1, 2]);
  assert.deepEqual(store.occupancy('home-1'), occupancy);
});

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
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: source === 'fresh' ? 2 : 1, tokens: []},
      'sight-only changes keep the committed empty checkpoint');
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

test('advancing evidence, pruning and acknowledgements do not reload unchanged lighting', t => {
  const {runtime, store} = fixture(t);
  store.transaction(() => {
    for (let i = 0; i < 4096; i++) store.appendEvent('home-1', 'camera_state', {i});
  });
  const session = Symbol();
  const frame = (at: number) => runtime.applyCoreFrame('home-1', [
    {homeId: 'home-1', sectionId: 'room', name: 'Room', count: 1, confidence: 'confirmed',
      outdoor: false, lastEvidenceMonotonicMs: at},
  ], [{zoneId: 'zone-1', active: false, reason: 'none',
    sight: {zoneId: 'zone-1', state: at % 2 ? 'uncertain' : 'blocked'}}],
  {captured_at_ms: at, tokens: [{section_id: 'room', last_observed_at_ms: at}]}, 'fresh', session);
  frame(1);
  frame(2);
  frame(3);
  const zones = t.mock.method(store, 'zones');
  const lights = t.mock.method(store, 'lights');
  const sequence = store.home('home-1')?.eventSequence;
  assert.ok(sequence);
  frame(4);
  frame(5);
  const pending = store.pendingEvents(5000);
  assert.equal(pending.length, 4096);
  const latest = pending.at(-1);
  assert.ok(latest);
  store.acknowledgeEvents([latest.id, latest.id]);
  frame(6);
  assert.equal(zones.mock.callCount() + lights.mock.callCount(), 0);
  assert.equal(store.home('home-1')?.eventSequence, sequence + 3);
  assert.equal(store.sectionOccupancy('home-1', 'room')?.lastEvidenceMonotonicMs, 6);
  assert.equal(runtime.latestSight('home-1').zones[0]?.state, 'blocked');
  assert.deepEqual(store.coreCheckpoint('home-1')?.value,
    {captured_at_ms: 6, tokens: [{section_id: 'room', last_observed_at_ms: 6}]});
  assert.deepEqual(store.pendingEvents(5000).slice(-2).map(event => event.sequence),
    [sequence + 1, sequence + 3]);
  const lamp = store.light('home-1', 'fixture-1');
  assert.ok(lamp);
  store.upsertLight({...lamp, desiredOn: true});
  frame(7);
  assert.equal(store.light('home-1', lamp.id)?.desiredOn, false);
});

test('trigger writes while staging occupancy invalidate demand in the same frame', t => {
  const {runtime, store, directory} = fixture(t);
  using other = new DatabaseSync(join(directory, 'edge.sqlite'));
  other.exec(`CREATE TRIGGER touch_zone AFTER UPDATE ON occupancy
    WHEN json_extract(new.body, '$.lastEvidenceMonotonicMs')=4
    BEGIN DELETE FROM zones WHERE home_id=new.home_id; END`);
  const section = {homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 1,
    confidence: 'confirmed' as const, outdoor: false, lastEvidenceMonotonicMs: 0};
  const frame = (at: number) => runtime.applyCoreFrame('home-1',
    [{...section, lastEvidenceMonotonicMs: at}],
    [{zoneId: 'zone-1', active: false, reason: 'none'}], {captured_at_ms: at, tokens: []});
  for (let at = 1; at <= 4; at++) frame(at);
  assert.equal(store.zones('home-1')[0]?.id, 'zone-1');
  assert.deepEqual(store.pendingEvents().slice(-2).map(event => event.kind),
    ['section_occupancy', 'zone_runtime']);
  frame(5);
  store.upsertOccupancy({...section, count: 0, lastEvidenceMonotonicMs: 5});
  frame(5);
  assert.equal(store.sectionOccupancy('home-1', 'hall')?.count, 1);
});

test('duplicate occupancy updates replay even when the zone demand is stable', t => {
  const {runtime, store} = fixture(t, false);
  const section = {homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 0,
    confidence: 'uncertain' as const, outdoor: false, lastEvidenceMonotonicMs: 0};
  for (let i = 0; i < 4; i++) {
    runtime.applyCoreFrame('home-1', [section, {...section, count: 1}], [], {});
  }
  assert.equal(store.pendingEvents().length, 8);
  assert.equal(store.sectionOccupancy('home-1', 'hall')?.count, 1);
});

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

for (const source of ['fresh', 'missing'] as const) {
  test(`unchanged ${source} frames refresh sight without taking a SQLite write lock`, t => {
    const {runtime, store, directory} = fixture(t, false);
    using other = new DatabaseSync(join(directory, 'edge.sqlite'));
    const version = () => other.prepare('PRAGMA data_version').get()?.data_version;
    const frame = (at: number, state: 'clear' | 'blocked') => runtime.applyCoreFrame('home-1',
      [{homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 0, confidence: 'confirmed',
        outdoor: false, lastEvidenceMonotonicMs: 0}],
      [{zoneId: 'desk', active: false, reason: 'none', sight: {zoneId: 'desk', state}}],
      {captured_at_ms: at, tokens: []}, source);
    frame(1, 'clear');
    frame(2, 'clear');
    const saved = store.coreCheckpoint('home-1');
    const before = version();
    for (let i = 3; i < 100; i++) frame(i, 'blocked');
    assert.equal(version(), before, 'a steady frame must not write to the WAL');
    assert.deepEqual(store.coreCheckpoint('home-1'), saved);
    assert.equal(runtime.latestSight('home-1').zones[0]?.state, 'blocked');
    other.exec('BEGIN IMMEDIATE');
    try {
      frame(100, 'clear');
      assert.equal(runtime.latestSight('home-1').zones[0]?.state, 'clear');
    } finally {
      other.exec('ROLLBACK');
    }
    frame(99, 'blocked');
    assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: 99, tokens: []},
      'time moving backwards ends reuse, even across skipped ticks');
    assert.deepEqual(store.pendingEvents().map(event => event.kind), ['section_occupancy', 'zone_runtime']);
  });
}

test('a fresh checkpoint persists across session, evidence, restore data and writer changes', t => {
  const {runtime, store, directory} = fixture(t, false);
  using other = new DatabaseSync(join(directory, 'edge.sqlite'));
  let session = Symbol();
  let evidence = 0;
  const empty = (at: number) => ({captured_at_ms: at, tokens: []});
  const frame = (at: number, checkpoint: unknown = empty(at)) => runtime.applyCoreFrame('home-1',
    [{homeId: 'home-1', sectionId: 'hall', name: 'Hall', count: 0, confidence: 'confirmed',
      outdoor: false, lastEvidenceMonotonicMs: evidence}], [], checkpoint, 'fresh', session);
  const saved = () => store.coreCheckpoint('home-1')?.value;
  frame(1);
  frame(2);
  frame(3);
  assert.deepEqual(saved(), empty(2));
  session = Symbol();
  frame(4);
  assert.deepEqual(saved(), empty(4));
  for (const value of [
    {captured_at_ms: 5, tokens: [{id: 'occupied'}]},
    {captured_at_ms: 6, tokens: [{id: 'occupied'}]},
    empty(7), {...empty(8), extra: 'future state'}, {...empty(9), extra: 'future state'}, empty(10),
  ]) {
    frame(value.captured_at_ms, value);
    assert.deepEqual(saved(), value);
  }
  frame(11);
  assert.deepEqual(saved(), empty(10));
  store.saveCoreCheckpoint('home-1', {captured_at_ms: 11, tokens: [{id: 'other'}]});
  frame(12);
  assert.deepEqual(saved(), empty(12));
  other.exec("DELETE FROM core_checkpoints WHERE home_id='home-1'");
  frame(13);
  assert.deepEqual(saved(), empty(13));
  evidence = 14;
  frame(14);
  assert.deepEqual(saved(), empty(14));
  assert.equal(store.sectionOccupancy('home-1', 'hall')?.lastEvidenceMonotonicMs, 14);
  frame(15);
  assert.throws(() => store.transaction(() => {
    frame(16);
    assert.deepEqual(saved(), empty(16), 'savepoints cannot reuse a committed frame');
    throw new Error('outer rollback');
  }), /outer rollback/);
  assert.deepEqual(saved(), empty(15));
  frame(17);
  assert.deepEqual(saved(), empty(17));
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
    assert.notEqual(version(), initialVersion, 'returning to fresh evidence commits');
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

test('a reconnect skips identical light reports but still records every changed observation', async t => {
  const {runtime, store, candidates, directory} = fixture(t);
  using db = new DatabaseSync(join(directory, 'edge.sqlite'));
  // Any rewrite of the row counts, even when it leaves the same contents.
  db.exec(`CREATE TABLE light_writes(id INTEGER PRIMARY KEY);
    CREATE TRIGGER count_insert AFTER INSERT ON lights BEGIN INSERT INTO light_writes(id) VALUES (NULL); END;
    CREATE TRIGGER count_update AFTER UPDATE ON lights BEGIN INSERT INTO light_writes(id) VALUES (NULL); END;`);
  const writes = () => db.prepare('SELECT COUNT(*) AS count FROM light_writes').get()?.count;
  const reported: string[] = [];
  runtime.attachCore({...core, reported: async (_id, state) => { reported.push(state); }});
  const first = candidates[0];
  assert.ok(first);
  const events = store.pendingEvents().length;
  await runtime.reconcileLights();
  await runtime.reconcileLights();
  assert.equal(writes(), 0);
  assert.equal(store.pendingEvents().length, events);
  assert.deepEqual(reported, ['off', 'off'], 'the core still receives each authoritative readback');

  candidates[0] = {...first, observedAt: 2};
  await runtime.reconcileLights();
  assert.equal(writes(), 1, 'a newer observation of the same state is evidence');
  assert.equal(store.light('home-1', 'fixture-1')?.observedAt, 2);
  candidates[0] = {...first, reportedState: 'on', observedAt: 3};
  await runtime.reconcileLights();
  assert.equal(writes(), 2);
  assert.equal(store.light('home-1', 'fixture-1')?.reportedState, 'on');
  await runtime.reconcileLights();
  assert.equal(writes(), 2);
});
