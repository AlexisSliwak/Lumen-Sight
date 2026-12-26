import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';

const original = Buffer.from('ORIGINAL');
function chunk(captureId: string, frameId = 'Frame', frameSequence = 0, data = original) {
  return {captureId, frameId, frameSequence, chunkIndex: 0, chunkCount: 1,
    data, sha256: createHash('sha256').update(data).digest('hex')};
}

test('case aliases cannot overwrite or delete acknowledged capture and frame payloads', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-capture-identities-'));
  const path = join(root, 'db'), frames = join(root, 'frames');
  let spool = new CaptureSpool(path, frames);
  try {
    spool.start('Capture', 'first');
    spool.acceptChunk(chunk('Capture'));
    assert.throws(() => spool.start('CAPTURE', 'second'), /directory name conflicts/);
    assert.throws(() => spool.acceptChunk(chunk('Capture', 'FRAME', 1, Buffer.from('REPLACED'))),
      /directory name conflicts/);
    assert.deepEqual(spool.readFrame('Capture', 'Frame'), original);
    assert.deepEqual(spool.resume('Capture').acknowledged,
      [{frameId: 'Frame', frameSequence: 0, chunkIndexes: [0]}]);
    assert.throws(() => spool.cancel('CAPTURE'), /Unknown capture/);
    spool.purgeCompleted('CAPTURE');
    assert.deepEqual(spool.readFrame('Capture', 'Frame'), original);
    spool.close(); spool = new CaptureSpool(path, frames);
    assert.equal(spool.acceptChunk(chunk('Capture')).duplicate, true);
    assert.deepEqual(spool.readFrame('Capture', 'Frame'), original);
    spool.cancel('Capture'); spool.purgeCompleted('Capture');
    assert.equal(spool.start('CAPTURE', 'second').homeId, 'second');
    spool.acceptChunk(chunk('CAPTURE', 'frame'));
    assert.deepEqual(spool.readFrame('CAPTURE', 'frame'), original);
  } finally {spool.close(); rmSync(root, {recursive: true, force: true});}
});

for (const legacy of ['capture-alias', 'frame-alias'] as const) {
  test(`legacy ${legacy} fails before queued cleanup can remove acknowledged payloads`, () => {
    const root = mkdtempSync(join(tmpdir(), 'lumen-capture-legacy-identity-'));
    const path = join(root, 'db'), frames = join(root, 'frames');
    const spool = new CaptureSpool(path, frames);
    spool.start('Capture', 'home'); spool.acceptChunk(chunk('Capture')); spool.close();
    const db = new DatabaseSync(path);
    try {
      db.exec('DROP INDEX capture_directory_identity; DROP INDEX capture_frame_directory_identity');
      if (legacy === 'capture-alias') {
        db.prepare(`INSERT INTO capture_sessions(capture_id,home_id,state,created_at,updated_at)
          VALUES (?,'foreign','open',0,0)`).run('CAPTURE');
      } else {
        db.prepare(`INSERT INTO capture_frames(capture_id,frame_id,frame_sequence,chunk_count)
          VALUES ('Capture',?,1,1)`).run('FRAME');
      }
      db.exec("INSERT INTO capture_cleanup(capture_id,remove_session) VALUES ('Capture',1)");
      assert.throws(() => new CaptureSpool(path, frames), /conflicting directory identities/);
      assert.deepEqual(readFileSync(join(frames, 'Capture', 'Frame', '000000.chunk')), original);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM capture_cleanup').get()?.count, 1);
      // Constructor failure released its write lock and connection.
      db.exec('BEGIN EXCLUSIVE; ROLLBACK');
    } finally {db.close(); rmSync(root, {recursive: true, force: true});}
  });
}

test('safe legacy mixed-case names reopen without renaming paths or changing acknowledgements', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-capture-safe-legacy-'));
  const path = join(root, 'db'), frames = join(root, 'frames');
  let spool = new CaptureSpool(path, frames);
  try {
    spool.start('Capture', 'home'); spool.acceptChunk(chunk('Capture')); spool.close();
    const db = new DatabaseSync(path);
    try {db.exec('DROP INDEX capture_directory_identity; DROP INDEX capture_frame_directory_identity');}
    finally {db.close();}
    spool = new CaptureSpool(path, frames);
    assert.equal(spool.acceptChunk(chunk('Capture')).duplicate, true);
    assert.deepEqual(spool.readFrame('Capture', 'Frame'), original);
    assert.equal(existsSync(join(frames, 'Capture', 'Frame', '000000.chunk')), true);
  } finally {spool.close(); rmSync(root, {recursive: true, force: true});}
});
