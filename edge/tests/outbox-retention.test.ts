import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {EdgeStore} from '../services/store.js';

const runtimeKinds = ['camera_state', 'light_runtime', 'zone_runtime', 'section_occupancy'];

test('offline telemetry stays bounded while other homes and configuration events survive', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-outbox-bound-'));
  const path = join(directory, 'edge.sqlite');
  let store = new EdgeStore(path);
  try {
    for (const id of ['busy', 'quiet']) store.upsertHome({id, name: id, lifecycle: 'shadow',
      worldRevision: 0, configRevision: 0, eventSequence: 0});
    const quiet = store.appendEvent('quiet', 'section_occupancy', {count: 1});
    const configuration = store.appendEvent('busy', 'camera_cloud_inference_consent', {enabled: false});
    store.transaction(() => {
      for (let frame = 0; frame < 10_000; frame += 1) {
        const kind = runtimeKinds[frame % runtimeKinds.length];
        assert.ok(kind);
        store.appendEvent('busy', kind, {frame});
      }
    });
    const pending = store.pendingEvents(20_000);
    const telemetry = pending.filter((event) => event.homeId === 'busy' && runtimeKinds.includes(event.kind));
    assert.equal(telemetry.length, 4096);
    assert.equal(telemetry[0]?.sequence, 5906);
    assert.equal(telemetry.at(-1)?.sequence, 10_001);
    assert.deepEqual(pending.filter((event) => !telemetry.includes(event)), [quiet, configuration]);
    assert.equal(store.home('busy')?.eventSequence, 10_001);
    assert.throws(() => store.transaction(() => {
      store.appendEvent('busy', 'section_occupancy', {frame: 10_001});
      throw new Error('rollback');
    }), /rollback/u);
    assert.deepEqual(store.pendingEvents(20_000), pending);
    store.close();
    store = new EdgeStore(path);
    assert.deepEqual(store.pendingEvents(20_000), pending);
    // Delayed exact-ID acknowledgements for pruned events cannot remove newer state.
    store.acknowledgeEvents([configuration.id + 1]);
    assert.deepEqual(store.pendingEvents(20_000), pending);
    const database = new DatabaseSync(path);
    try {
      const plan = database.prepare(`EXPLAIN QUERY PLAN DELETE FROM outbox
        WHERE home_id=? AND sequence<=? AND kind IN
        ('camera_state', 'light_runtime', 'zone_runtime', 'section_occupancy')`).all('busy', 1);
      assert.match(JSON.stringify(plan), /outbox_runtime_sequence/u);
      assert.doesNotMatch(JSON.stringify(plan), /SCAN outbox/u);
    } finally { database.close(); }
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('opening an older backlog prunes only replaceable telemetry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-outbox-upgrade-'));
  const path = join(directory, 'edge.sqlite');
  let store = new EdgeStore(path);
  try {
    store.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow', worldRevision: 0,
      configRevision: 0, eventSequence: 6000});
    store.close();
    const database = new DatabaseSync(path);
    try {
      database.exec('BEGIN');
      const insert = database.prepare('INSERT INTO outbox(home_id,sequence,kind,payload,created_at) VALUES (?,?,?,?,0)');
      for (let sequence = 1; sequence <= 6000; sequence += 1) {
        insert.run('home', sequence, sequence === 1 ? 'home_updated' : 'section_occupancy', '{}');
      }
      database.exec('COMMIT');
    } finally { database.close(); }
    store = new EdgeStore(path);
    const pending = store.pendingEvents(10_000);
    assert.equal(pending.length, 4097);
    assert.equal(pending[0]?.kind, 'home_updated');
    assert.equal(pending[1]?.sequence, 1905);
    assert.equal(store.home('home')?.eventSequence, 6000);
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
