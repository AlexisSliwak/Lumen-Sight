import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';
import {MappingReconstructionService} from '../services/reconstruction.js';
import {EdgeStore} from '../services/store.js';

test('reader holds are home-scoped, reference counted and do not block explicit cleanup', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-retention-'));
  const spool = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'), {retentionMs: 1000});
  try {
    const now = Date.now();
    spool.start('capture', 'home', now);
    assert.throws(() => spool.retain('capture', 'foreign'), /another home/u);
    const first = spool.retain('capture', 'home');
    const second = spool.retain('capture', 'home');
    first(); first();
    assert.equal(spool.prune(now + 1001), 0);
    second();
    assert.equal(spool.prune(now + 1001), 1);
    spool.start('capture', 'home', now);
    const release = spool.retain('capture', 'home');
    assert.equal(spool.cancel('capture', now).state, 'cancelled');
    spool.purgeCompleted('capture');
    assert.throws(() => spool.start('capture', 'foreign', now), /still in use/u);
    release();
    assert.equal(spool.start('capture', 'foreign', now).homeId, 'foreign');
  } finally {spool.close(); rmSync(directory, {recursive: true, force: true});}
});

test('queued and deduplicated reconstruction holds payload until failure releases its reader', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-retention-queue-'));
  const captures = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'), {retentionMs: 1000});
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const gate = Promise.withResolvers<void>();
  try {
    const now = Date.now();
    captures.start('capture', 'home', now); captures.finish('capture', now);
    const service = new MappingReconstructionService({captures, store, executable: 'must-not-run', workingDirectory: join(directory, 'work')});
    await assert.rejects(service.finish('foreign', 'capture'), /another home/u);
    const blocker = store.serializeWorldMutation('home', () => gate.promise);
    const first = service.finish('home', 'capture');
    const second = service.finish('home', 'capture');
    assert.equal(captures.prune(now + 1001), 0);
    gate.resolve(); await blocker;
    const outcomes = await Promise.allSettled([first, second]);
    assert.ok(outcomes.every((outcome) => outcome.status === 'rejected' && /No active world/u.test(String(outcome.reason))));
    assert.equal(captures.prune(now + 1001), 1);
  } finally {gate.resolve(); captures.close(); store.close(); rmSync(directory, {recursive: true, force: true});}
});

for (const fail of [false, true]) {
test(`active result publication retains capture and releases on completion (failure=${fail})`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-retention-active-'));
  const captures = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'), {retentionMs: 1000});
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  try {
    const now = Date.now();
    captures.start('capture', 'home', now); captures.finish('capture', now);
    store.setActiveLease(true);
    store.upsertHome({id: 'home', name: 'Home', lifecycle: 'draft', worldRevision: 0, configRevision: 0, eventSequence: 0});
    let publications = 0;
    const service = new MappingReconstructionService({captures, store, executable: 'must-not-run', workingDirectory: join(directory, 'work'),
      onResult: async () => {
        publications += 1;
        await Promise.resolve();
        if (publications === 1) assert.equal(captures.prune(now + 1001), 0);
        if (fail && publications === 1) throw new Error('publication failed');
      }});
    mkdirSync(join(directory, 'world')); service.setWorld('home', join(directory, 'world'));
    if (fail) {
      await assert.rejects(service.finish('home', 'capture'), /publication failed/u);
      assert.equal(captures.prune(now + 1001), 1);
    } else {
      assert.equal((await service.finish('home', 'capture')).decision, 'pending');
      assert.throws(() => captures.session('capture'), /Unknown/u);
    }
    // Receipt replay must neither retain nor purge a different home's new pass.
    captures.start('capture', 'foreign');
    assert.equal((await service.finish('home', 'capture')).decision, 'pending');
    assert.equal(captures.session('capture').homeId, 'foreign');
    assert.equal(captures.prune(Date.now() + 1001), 1);
  } finally {captures.close(); store.close(); rmSync(directory, {recursive: true, force: true});}
});
}
