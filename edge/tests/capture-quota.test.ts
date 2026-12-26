import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';

function chunk(captureId: string, frameSequence: number, size: number) {
  const data = Buffer.alloc(size, frameSequence);
  return {captureId, frameId: `frame-${frameSequence}`, frameSequence, chunkIndex: 0,
    chunkCount: 1, data, sha256: createHash('sha256').update(data).digest('hex')};
}

const limits = {maxCaptureBytes: 5, maxTotalBytes: 8, retentionMs: 1000};

test('legacy quota migration preserves exact admission across duplicate retries and restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-quota-migration-'));
  const path = join(directory, 'db');
  const frames = join(directory, 'frames');
  let spool = new CaptureSpool(path, frames, limits);
  try {
    spool.start('a', 'home', 100);
    spool.start('b', 'home', 100);
    spool.acceptChunk(chunk('a', 0, 4), 100);
    spool.acceptChunk(chunk('b', 0, 3), 100);
    spool.close();
    const legacy = new DatabaseSync(path);
    try { legacy.exec(`DROP TRIGGER capture_chunk_insert_usage;
      DROP TRIGGER capture_chunk_delete_usage;
      ALTER TABLE capture_sessions DROP COLUMN byte_count;`); }
    finally { legacy.close(); }
    spool = new CaptureSpool(path, frames, limits);
    assert.equal(spool.acceptChunk(chunk('a', 0, 4), 101).duplicate, true);
    assert.throws(() => spool.acceptChunk(chunk('a', 1, 2), 101), /Capture byte quota/u);
    assert.equal(spool.acceptChunk(chunk('a', 1, 1), 101).duplicate, false);
    assert.throws(() => spool.acceptChunk(chunk('b', 1, 1), 101), /total byte quota/u);
    spool.close();
    spool = new CaptureSpool(path, frames, limits);
    assert.equal(spool.acceptChunk(chunk('a', 1, 1), 102).duplicate, true);
    assert.throws(() => spool.acceptChunk(chunk('b', 1, 1), 102), /total byte quota/u);
  } finally { spool.close(); rmSync(directory, {recursive: true, force: true}); }
});

for (const cleanup of ['cancel', 'prune', 'purge', 'frame-cascade'] as const) {
  test(`${cleanup} releases charged capture bytes for subsequent uploads`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-quota-cleanup-'));
    const path = join(directory, 'db');
    const spool = new CaptureSpool(path, join(directory, 'frames'), limits);
    try {
      spool.start('a', 'home', 100);
      spool.acceptChunk(chunk('a', 0, 5), 100);
      spool.start('b', 'home', 200);
      spool.acceptChunk(chunk('b', 0, 3), 200);
      assert.throws(() => spool.acceptChunk(chunk('b', 1, 2), 201), /total byte quota/u);
      if (cleanup === 'cancel') spool.cancel('a', 202);
      else if (cleanup === 'prune') assert.equal(spool.prune(1101), 1);
      else if (cleanup === 'purge') { spool.finish('a', 202); spool.purgeCompleted('a', 203); }
      else {
        const db = new DatabaseSync(path);
        try { db.exec("PRAGMA foreign_keys=ON; DELETE FROM capture_frames WHERE capture_id='a'"); }
        finally { db.close(); }
      }
      assert.equal(spool.acceptChunk(chunk('b', 1, 2), 1101).frameComplete, true);
      assert.equal(spool.readFrame('b', 'frame-1').length, 2);
      assert.throws(() => spool.acceptChunk(chunk('b', 2, 1), 1101), /Capture byte quota/u);
    } finally { spool.close(); rmSync(directory, {recursive: true, force: true}); }
  });
}

test('failed chunk insertion rolls quota back and leaves a full-size retry admissible', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-quota-rollback-'));
  const path = join(directory, 'db');
  const frames = join(directory, 'frames');
  const spool = new CaptureSpool(path, frames, limits);
  const db = new DatabaseSync(path);
  try {
    spool.start('a', 'home', 100);
    // Fail the later timestamp write, after the chunk and its quota charge.
    db.exec(`CREATE TRIGGER fail_upload BEFORE UPDATE OF updated_at ON capture_sessions
      BEGIN SELECT RAISE(ABORT, 'injected upload failure'); END;`);
    assert.throws(() => spool.acceptChunk(chunk('a', 0, 5), 101), /injected upload failure/u);
    assert.deepEqual(spool.resume('a').acknowledged, []);
    assert.equal(existsSync(join(frames, 'a', 'frame-0', '000000.chunk')), false);
    db.exec('DROP TRIGGER fail_upload');
    assert.equal(spool.acceptChunk(chunk('a', 0, 5), 102).frameComplete, true);
    assert.equal(spool.readFrame('a', 'frame-0').length, 5);
  } finally { db.close(); spool.close(); rmSync(directory, {recursive: true, force: true}); }
});
