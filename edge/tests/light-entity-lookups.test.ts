import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import type {EdgeLight} from '../types.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

const light: EdgeLight = {homeId: 'first', id: 'b', name: 'Light',
  entityId: 'light.same', zoneIds: [], outside: false, allowInferredOccupancy: false,
  managed: false, desiredOn: false, reportedState: 'off', overrideMode: 'auto',
  connected: true, lastReason: 'none', observedAt: 1};

test('entity lookup is indexed, home-scoped and fresh through rollback, rebinding and migration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-entity-index-'));
  const path = join(directory, 'edge.sqlite');
  let store = new EdgeStore(path);
  try {
    for (const id of ['first', 'second']) store.upsertHome({id, name: id,
      lifecycle: 'shadow', worldRevision: 0, configRevision: 0, eventSequence: 0});
    store.upsertLight(light);
    store.upsertLight({...light, id: 'a'});
    store.upsertLight({...light, homeId: 'second', name: 'Other home'});
    assert.equal(store.lightByEntity('first', 'light.same')?.id, 'a');
    assert.equal(store.lightByEntity('second', 'light.same')?.name, 'Other home');
    assert.equal(store.lightByEntity('missing', 'light.same'), undefined);
    assert.equal(store.lightByEntity('first', 'light.missing'), undefined);
    const detached = store.lightByEntity('first', 'light.same');
    assert.ok(detached);
    Object.assign(detached, {name: 'Not persisted'});
    assert.equal(store.lightByEntity('first', 'light.same')?.name, 'Light');
    assert.throws(() => store.transaction(() => {
      store.upsertLight({...light, id: 'a', entityId: 'light.temporary'});
      throw new Error('rollback');
    }), /rollback/);
    assert.equal(store.lightByEntity('first', 'light.temporary'), undefined);
    assert.equal(store.lightByEntity('first', 'light.same')?.id, 'a');
    store.upsertLight({...light, id: 'a', entityId: 'light.rebound'});
    assert.equal(store.lightByEntity('first', 'light.same')?.id, 'b');
    assert.equal(store.lightByEntity('first', 'light.rebound')?.id, 'a');
    store.removeLight('first', 'b');
    assert.equal(store.lightByEntity('first', 'light.same'), undefined);
    store.close();
    // Simulate upgrading a populated database that predates the expression index.
    const legacy = new DatabaseSync(path);
    legacy.exec('DROP INDEX lights_home_entity');
    legacy.close();
    store = new EdgeStore(path);
    assert.equal(store.lightByEntity('first', 'light.rebound')?.id, 'a');
    const inspect = new DatabaseSync(path, {readOnly: true});
    try {
      const plan = inspect.prepare(`EXPLAIN QUERY PLAN SELECT body FROM lights
        WHERE home_id=? AND json_extract(body, '$.entityId')=? ORDER BY id LIMIT 1`)
        .all('first', 'light.rebound').map(row => String(row.detail)).join('\n');
      assert.match(plan, /SEARCH lights USING INDEX lights_home_entity/);
      assert.doesNotMatch(plan, /SCAN lights|TEMP B-TREE/);
    } finally { inspect.close(); }
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('HA reconciliation loads each catalog once and updates only matching current fixtures', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-entity-reconcile-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const ha = Object.assign(new EventEmitter(), {connected: true, disconnect: () => {},
    setLight: async () => {}, lightCandidates: async () => Array.from({length: 200}, (_, i) => ({
      entityId: `light.fixture_${i}`, name: String(i), reportedState: 'on' as const,
      connected: true, observedAt: 2,
    }))});
  const runtime = new EdgeRuntime({edgeId: 'edge', store, homeAssistant: ha,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32).toString('base64'))});
  try {
    runtime.syncHome({id: 'first', name: 'Home', lifecycle: 'shadow',
      worldRevision: 0, configRevision: 0, eventSequence: 0});
    store.transaction(() => {
      for (let i = 0; i < 201; i++) store.upsertLight({...light,
        id: String(i), entityId: `light.fixture_${i}`});
    });
    const lights = store.lights.bind(store);
    let parsedRows = 0;
    store.lights = homeId => {
      const values = lights(homeId);
      parsedRows += values.length;
      return values;
    };
    await runtime.reconcileLights();
    assert.equal(parsedRows, 201, 'observation processing must not decode a catalog per HA state');
    assert.equal(lights('first').filter(value => value.reportedState === 'on').length, 200);
    assert.equal(store.light('first', '200')?.reportedState, 'unavailable');
    store.upsertLight({...light, id: '0', entityId: 'light.rebound'});
    await runtime.observeLightState({entityId: 'light.fixture_0', name: '',
      reportedState: 'on', connected: true, observedAt: 3});
    assert.equal(store.light('first', '0')?.reportedState, 'off');
  } finally {
    runtime.stop(); store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
