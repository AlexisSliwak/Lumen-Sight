import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdtempSync, renameSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';

const payload = Buffer.from('acknowledged frame');
const sha256 = createHash('sha256').update(payload).digest('hex');
const options = {maxCaptureBytes: payload.length, maxTotalBytes: payload.length, retentionMs: 100};

function upload(spool: CaptureSpool, captureId = 'capture'): void {
  spool.start(captureId, 'home', 1000);
  spool.acceptChunk({captureId, frameId: 'frame', frameSequence: 0,
    chunkIndex: 0, chunkCount: 1, sha256, data: payload}, 1001);
}

test('a locked purge preserves acknowledged payloads through reopening', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-cleanup-lock-'));
  const path = join(root, 'capture.sqlite');
  const frames = join(root, 'frames');
  let spool = new CaptureSpool(path, frames, options);
  const other = new DatabaseSync(path);
  try {
    upload(spool);
    spool.finish('capture', 1002);
    other.exec('BEGIN IMMEDIATE');
    assert.throws(() => spool.purgeCompleted('capture', 1003), /locked/u);
    other.exec('ROLLBACK');
    assert.deepEqual(spool.readFrame('capture', 'frame'), payload);
    spool.close();
    spool = new CaptureSpool(path, frames, options);
    assert.deepEqual(spool.readFrame('capture', 'frame'), payload);
    assert.equal(spool.resume('capture').acknowledged.length, 1);
    spool.purgeCompleted('capture', 1004);
    assert.throws(() => spool.session('capture'), /Unknown capture/u);
  } finally {
    other.close();
    spool.close();
    rmSync(root, {recursive: true, force: true});
  }
});

for (const operation of ['cancel', 'purge', 'prune']) {
  for (const boundary of ['checkpoint', 'files']) {
    test(`${operation} resumes after process exit at the ${boundary} boundary`, () => {
      const root = mkdtempSync(join(tmpdir(), 'lumen-cleanup-crash-'));
      const path = join(root, 'capture.sqlite');
      const frames = join(root, 'frames');
      const spool = new CaptureSpool(path, frames, options);
      upload(spool);
      if (operation === 'purge') spool.finish('capture', 1002);
      spool.close();
      try {
        const script = `
          import fs from 'node:fs';
          import {syncBuiltinESMExports} from 'node:module';
          import {DatabaseSync} from 'node:sqlite';
          import {CaptureSpool} from ${JSON.stringify(new URL('../services/capture.js', import.meta.url).href)};
          const spool = new CaptureSpool(${JSON.stringify(path)}, ${JSON.stringify(frames)}, ${JSON.stringify(options)});
          const originalExec = DatabaseSync.prototype.exec;
          DatabaseSync.prototype.exec = function(sql) {
            const result = Reflect.apply(originalExec, this, [sql]);
            if (${JSON.stringify(boundary)} === 'checkpoint' && sql === 'COMMIT' &&
                this.prepare('SELECT 1 FROM capture_cleanup').get()) process.exit(71);
            return result;
          };
          const originalRemove = fs.rmSync;
          fs.rmSync = function(path, options) {
            const result = originalRemove(path, options);
            if (${JSON.stringify(boundary)} === 'files' && path === ${JSON.stringify(join(frames, 'capture'))}) process.exit(72);
            return result;
          };
          syncBuiltinESMExports();
          ${operation === 'prune' ? 'spool.prune(1102)' : operation === 'purge'
            ? "spool.purgeCompleted('capture', 1003)" : "spool.cancel('capture', 1003)"};
          spool.close();
        `;
        const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', script],
          {encoding: 'utf8', timeout: 15_000});
        assert.equal(crashed.status, boundary === 'checkpoint' ? 71 : 72, crashed.stderr);
        const recovered = new CaptureSpool(path, frames, options);
        try {
          assert.equal(existsSync(join(frames, 'capture')), false);
          if (operation === 'cancel') {
            assert.deepEqual(recovered.resume('capture'), {
              captureId: 'capture', homeId: 'home', state: 'cancelled', acknowledged: [],
            });
            assert.throws(() => recovered.readFrame('capture', 'frame'), /not complete/u);
            recovered.cancel('capture', 1004);
            recovered.purgeCompleted('capture', 1005);
          } else {
            assert.throws(() => recovered.session('capture'), /Unknown capture/u);
          }
          upload(recovered);
          assert.deepEqual(recovered.readFrame('capture', 'frame'), payload);
        } finally {
          recovered.close();
        }
      } finally {
        rmSync(root, {recursive: true, force: true});
      }
    });
  }
}

test('reopening restores acknowledged payloads stranded by the legacy rename cleanup', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-cleanup-legacy-'));
  const path = join(root, 'capture.sqlite');
  const frames = join(root, 'frames');
  const spool = new CaptureSpool(path, frames, options);
  upload(spool);
  spool.close();
  renameSync(join(frames, 'capture'), join(frames, 'capture.expired-1234-1002'));
  try {
    const recovered = new CaptureSpool(path, frames, options);
    try {
      assert.deepEqual(recovered.readFrame('capture', 'frame'), payload);
      assert.equal(recovered.resume('capture').acknowledged.length, 1);
    } finally { recovered.close(); }
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('failed cleanup hides cancelled acknowledgements and retains quota until recovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-cleanup-failure-'));
  const path = join(root, 'capture.sqlite');
  const frames = join(root, 'frames');
  const spool = new CaptureSpool(path, frames, options);
  const database = new DatabaseSync(path);
  try {
    upload(spool);
    spool.completeFrame({captureId: 'capture', frameId: 'frame', frameSequence: 0,
      chunkSha256: [sha256]}, 1002);
    database.exec(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON capture_frames
      BEGIN SELECT RAISE(ABORT, 'cleanup interrupted'); END;`);
    assert.throws(() => spool.cancel('capture', 1003), /cleanup interrupted/u);
    assert.deepEqual(spool.resume('capture').acknowledged, []);
    assert.equal(spool.session('capture').state, 'cancelled');
    assert.throws(() => spool.readFrame('capture', 'frame'), /not complete/u);
    assert.throws(() => spool.completeFrame({captureId: 'capture', frameId: 'frame',
      frameSequence: 0, chunkSha256: [sha256]}, 1004), /Cancelled/u);
    assert.throws(() => upload(spool, 'other'), /total byte quota/u);
    assert.throws(() => new CaptureSpool(path, frames, options), /cleanup interrupted/u);
    database.exec('DROP TRIGGER fail_cleanup');
    const recovered = new CaptureSpool(path, frames, options);
    try {
      upload(recovered, 'other');
      assert.deepEqual(recovered.readFrame('other', 'frame'), payload);
      assert.deepEqual(recovered.resume('capture').acknowledged, []);
    } finally { recovered.close(); }
  } finally {
    database.close();
    spool.close();
    rmSync(root, {recursive: true, force: true});
  }
});

test('ambiguous legacy cleanup preserves both payload candidates for repair', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-cleanup-ambiguous-'));
  const path = join(root, 'capture.sqlite');
  const frames = join(root, 'frames');
  const spool = new CaptureSpool(path, frames, options);
  upload(spool);
  spool.close();
  const first = join(frames, 'capture.expired-1234-1002');
  const second = join(frames, 'capture.cancelled-1234-1003');
  renameSync(join(frames, 'capture'), first);
  cpSync(first, second, {recursive: true});
  try {
    assert.throws(() => new CaptureSpool(path, frames, options), /ambiguous legacy/u);
    assert.equal(existsSync(join(first, 'frame', '000000.chunk')), true);
    assert.equal(existsSync(join(second, 'frame', '000000.chunk')), true);
    rmSync(second, {recursive: true});
    const recovered = new CaptureSpool(path, frames, options);
    try { assert.deepEqual(recovered.readFrame('capture', 'frame'), payload); }
    finally { recovered.close(); }
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('legacy recovery never takes a directory owned by another live capture', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-cleanup-live-name-'));
  const path = join(root, 'capture.sqlite');
  const frames = join(root, 'frames');
  const spool = new CaptureSpool(path, frames, {...options, maxTotalBytes: payload.length * 2});
  upload(spool);
  upload(spool, 'capture.expired-1234-1002');
  spool.close();
  rmSync(join(frames, 'capture'), {recursive: true});
  try {
    const recovered = new CaptureSpool(path, frames);
    try {
      assert.deepEqual(recovered.readFrame('capture.expired-1234-1002', 'frame'), payload);
      assert.throws(() => recovered.readFrame('capture', 'frame'), /ENOENT/u);
    } finally { recovered.close(); }
  } finally { rmSync(root, {recursive: true, force: true}); }
});
