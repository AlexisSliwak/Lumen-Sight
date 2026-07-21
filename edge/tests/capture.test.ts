import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';

test('capture spool returns exact durable acknowledgements and resumes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-'));
  const spool = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  try {
    spool.start('capture-1', 'home-1', 100);
    const first = Buffer.from('depth-');
    const second = Buffer.from('frame');
    const hash = (value: Buffer): string =>
      createHash('sha256').update(value).digest('hex');
    const ack0 = spool.acceptChunk({
      captureId: 'capture-1',
      frameId: 'frame-1',
      frameSequence: 7,
      chunkIndex: 0,
      chunkCount: 2,
      sha256: hash(first),
      data: first,
    }, 101);
    assert.equal(ack0.frameComplete, false);
    assert.equal(ack0.sha256, hash(first));
    const duplicate = spool.acceptChunk({
      captureId: 'capture-1',
      frameId: 'frame-1',
      frameSequence: 7,
      chunkIndex: 0,
      chunkCount: 2,
      sha256: hash(first),
      data: first,
    }, 102);
    assert.equal(duplicate.duplicate, true);
    const ack1 = spool.acceptChunk({
      captureId: 'capture-1',
      frameId: 'frame-1',
      frameSequence: 7,
      chunkIndex: 1,
      chunkCount: 2,
      sha256: hash(second),
      data: second,
    }, 103);
    assert.equal(ack1.frameComplete, true);
    assert.deepEqual(spool.readFrame('capture-1', 'frame-1'), Buffer.from('depth-frame'));
    assert.deepEqual(spool.resume('capture-1').acknowledged, [{
      frameId: 'frame-1',
      frameSequence: 7,
      chunkIndexes: [0, 1],
    }]);
    assert.equal(spool.finish('capture-1', 104).state, 'complete');
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('capture spool rejects a mismatched hash before acknowledging', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-'));
  const spool = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  try {
    spool.start('capture-2', 'home-1');
    assert.throws(() => spool.acceptChunk({
      captureId: 'capture-2',
      frameId: 'frame-1',
      frameSequence: 0,
      chunkIndex: 0,
      chunkCount: 1,
      sha256: '0'.repeat(64),
      data: Buffer.from('not-the-declared-hash'),
    }), /hash mismatch/i);
    assert.deepEqual(spool.resume('capture-2').acknowledged, []);
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('mobile chunks are finalized only after the exact ordered hash list', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-'));
  const spool = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  try {
    spool.start('capture-mobile', 'home-1');
    const bytes = Buffer.from('encrypted-mobile-frame');
    const hash = createHash('sha256').update(bytes).digest('hex');
    spool.acceptChunk({
      captureId: 'capture-mobile',
      frameId: 'frame-mobile',
      frameSequence: 4,
      chunkIndex: 0,
      sha256: hash,
      data: bytes,
    });
    assert.throws(
      () => spool.completeFrame({
        captureId: 'capture-mobile',
        frameId: 'frame-mobile',
        frameSequence: 4,
        chunkSha256: ['0'.repeat(64)],
      }),
      /exactly match/,
    );
    const acknowledgement = spool.completeFrame({
      captureId: 'capture-mobile',
      frameId: 'frame-mobile',
      frameSequence: 4,
      chunkSha256: [hash],
      metadata: {
        metric_depth: false,
        payload_format: 'lumen.capture-frame.v2',
      },
    });
    assert.equal(acknowledgement.accepted, true);
    assert.deepEqual(acknowledgement.chunkSha256, [hash]);
    assert.equal(spool.finish('capture-mobile').state, 'complete');
    assert.deepEqual(spool.completedFrames('capture-mobile'), [{
      frameId: 'frame-mobile',
      frameSequence: 4,
      metadata: {
        metric_depth: false,
        payload_format: 'lumen.capture-frame.v2',
      },
    }]);
    spool.purgeCompleted('capture-mobile');
    assert.throws(
      () => spool.resume('capture-mobile'),
      /unknown capture/iu,
    );
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('cancelling a capture atomically removes indexed chunks and payload files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-'));
  const frames = join(directory, 'frames');
  const spool = new CaptureSpool(join(directory, 'capture.sqlite'), frames);
  try {
    spool.start('capture-cancel', 'home-1', 100);
    const bytes = Buffer.from('private-mapping-frame');
    spool.acceptChunk({
      captureId: 'capture-cancel',
      frameId: 'frame-1',
      frameSequence: 0,
      chunkIndex: 0,
      chunkCount: 1,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      data: bytes,
    }, 101);
    assert.equal(existsSync(join(frames, 'capture-cancel')), true);

    const cancelled = spool.cancel('capture-cancel', 102);
    assert.equal(cancelled.state, 'cancelled');
    assert.deepEqual(cancelled.acknowledged, []);
    assert.equal(existsSync(join(frames, 'capture-cancel')), false);
    assert.throws(
      () => spool.readFrame('capture-cancel', 'frame-1'),
      /not complete/iu,
    );
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('capture spool enforces per-capture and total byte quotas before writing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-'));
  const frames = join(directory, 'frames');
  const spool = new CaptureSpool(
    join(directory, 'capture.sqlite'),
    frames,
    {
      maxCaptureBytes: 5,
      maxTotalBytes: 7,
      maxSessions: 4,
      retentionMs: 1_000,
    },
  );
  const accept = (
    captureId: string,
    frameId: string,
    value: string,
    now: number,
  ): void => {
    const bytes = Buffer.from(value);
    spool.acceptChunk({
      captureId,
      frameId,
      frameSequence: 0,
      chunkIndex: 0,
      chunkCount: 1,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      data: bytes,
    }, now);
  };
  try {
    spool.start('capture-a', 'home-1', 100);
    spool.start('capture-b', 'home-1', 100);
    accept('capture-a', 'frame-a', '1234', 101);
    assert.throws(
      () => accept('capture-a', 'frame-b', '67', 102),
      /capture byte quota/iu,
    );
    assert.equal(existsSync(join(frames, 'capture-a', 'frame-b')), false);

    accept('capture-b', 'frame-b', '567', 103);
    assert.throws(
      () => accept('capture-b', 'frame-c', '8', 104),
      /total byte quota/iu,
    );
    assert.equal(existsSync(join(frames, 'capture-b', 'frame-c')), false);
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('capture spool bounds sessions and prunes expired payloads', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-'));
  const frames = join(directory, 'frames');
  const spool = new CaptureSpool(
    join(directory, 'capture.sqlite'),
    frames,
    {
      maxCaptureBytes: 16,
      maxTotalBytes: 16,
      maxSessions: 1,
      retentionMs: 50,
    },
  );
  try {
    spool.start('capture-old', 'home-1', 100);
    const bytes = Buffer.from('old');
    spool.acceptChunk({
      captureId: 'capture-old',
      frameId: 'frame-old',
      frameSequence: 0,
      chunkIndex: 0,
      chunkCount: 1,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      data: bytes,
    }, 101);
    assert.throws(
      () => spool.start('capture-new', 'home-1', 120),
      /session quota/iu,
    );

    assert.equal(spool.prune(152), 1);
    assert.equal(existsSync(join(frames, 'capture-old')), false);
    assert.throws(() => spool.resume('capture-old'), /unknown capture/iu);
    assert.equal(spool.start('capture-new', 'home-1', 152).state, 'open');
  } finally {
    spool.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
