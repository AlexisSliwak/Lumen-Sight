import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {isCameraAuthenticationDiagnostic} from '../services/camera-errors.js';
import {
  privateFfmpegInput,
  sanitizeFfmpegDiagnostic,
} from '../services/rtsp.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../tests/fixtures/${name}`, import.meta.url),
    'utf8',
  );
}

test('camera credentials are handed to FFmpeg through a private descriptor', () => {
  const address =
    "rtsp://operator:p%40ss@example.test/live/cam'era\r\noption bad yes";
  const descriptor = privateFfmpegInput(address, 'tcp');

  assert.match(descriptor, /^ffconcat version 1\.0\n/u);
  assert.match(descriptor, /option rtsp_transport tcp\n$/u);
  assert.equal(descriptor.includes('\r'), false);
  assert.equal(descriptor.includes('\noption bad yes'), false);
  assert.match(descriptor, /cam'\\''eraoption bad yes/u);
});

test('recorded RTSP authentication and malformed-stream diagnostics are redacted', () => {
  const address =
    'rtsp://operator:synthetic-password@192.0.2.44/private-stream';
  const authentication = fixture('rtsp-auth-failure.stderr.txt');
  assert.equal(isCameraAuthenticationDiagnostic(authentication), true);
  const redacted = sanitizeFfmpegDiagnostic(authentication, address);
  assert.doesNotMatch(redacted, /operator|synthetic-password|private-stream/u);
  assert.match(redacted, /\[camera-stream\]/u);

  const malformed = sanitizeFfmpegDiagnostic(
    fixture('rtsp-malformed-stream.stderr.txt'),
    address,
  );
  assert.match(malformed, /bad cseq|Invalid NAL unit/u);
  assert.equal(isCameraAuthenticationDiagnostic(malformed), false);
});

test('queued decoder frames retain arrival time across a stalled consumer', async (t) => {
  const childProcess = await import('node:child_process');
  const module = await import('node:module');
  const {FfmpegDecoder} = await import('../services/rtsp.js');
  const originalSpawn = childProcess.default.spawn;
  const mocked = t.mock.method(childProcess.default, 'spawn', () => originalSpawn(
    process.execPath,
    ['-e', 'process.stdout.write(Buffer.from([1,2,3,4,5,6]));'],
    {stdio: ['ignore', 'pipe', 'pipe', 'pipe']},
  ));
  module.syncBuiltinESMExports();
  const decoder = new FfmpegDecoder('camera', 'rtsp://example.invalid/live', {width: 1, height: 1});
  const frames = decoder.frames();
  try {
    const first = await frames.next();
    assert.equal(first.done, false);
    const resumedAt = process.hrtime.bigint();
    const second = await frames.next();
    assert.equal(second.done, false);
    assert.ok(second.value);
    assert.deepEqual([...second.value.rgb], [4, 5, 6]);
    assert.ok(second.value.capturedAtMonotonicNs <= resumedAt,
      'the second frame was already decoded before its consumer resumed');
  } finally {
    await frames.return(undefined);
    mocked.mock.restore();
    module.syncBuiltinESMExports();
  }
});

test('decoder assembles fragmented frames without mutating retained frames and drops oldest queued frames', async (t) => {
  const childProcess = await import('node:child_process');
  const module = await import('node:module');
  const {FfmpegDecoder} = await import('../services/rtsp.js');
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const descriptor = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout, stderr, stdio: [null, stdout, stderr, descriptor], killed: false,
    kill() { this.killed = true; return true; },
  });
  const mocked = t.mock.method(childProcess.default, 'spawn', () => child);
  module.syncBuiltinESMExports();
  const decoder = new FfmpegDecoder('camera', 'rtsp://example.invalid/live', {
    width: 2, height: 1, queueCapacity: 2,
  });
  const frames = decoder.frames();
  try {
    const firstPending = frames.next();
    stdout.write(Buffer.from([1, 2]));
    stdout.write(Buffer.from([3, 4, 5]));
    stdout.write(Buffer.from([6, 7, 8, 9]));
    const first = await firstPending;
    assert.equal(first.done, false);
    assert.ok(first.value);
    assert.deepEqual([...first.value.rgb], [1, 2, 3, 4, 5, 6]);
    // Finish frame 2, then complete frames 3 and 4 and leave a partial tail.
    stdout.write(Buffer.from(Array.from({length: 17}, (_, i) => i + 10)));
    child.emit('close', 0);
    const second = await frames.next();
    const third = await frames.next();
    assert.ok(second.value);
    assert.ok(third.value);
    assert.deepEqual([...second.value.rgb], [13, 14, 15, 16, 17, 18]);
    assert.deepEqual([...third.value.rgb], [19, 20, 21, 22, 23, 24]);
    assert.deepEqual([...first.value.rgb], [1, 2, 3, 4, 5, 6]);
    assert.equal((await frames.next()).done, true);
  } finally {
    await frames.return(undefined);
    mocked.mock.restore();
    module.syncBuiltinESMExports();
  }
});

test('a stalled decoder recycles only dropped buffers while retaining consumer-owned frames', async (t) => {
  const childProcess = await import('node:child_process');
  const module = await import('node:module');
  const {FfmpegDecoder} = await import('../services/rtsp.js');
  const stdout = new PassThrough(), stderr = new PassThrough(), descriptor = new PassThrough();
  const child = Object.assign(new EventEmitter(), {stdout, stderr,
    stdio: [null, stdout, stderr, descriptor], killed: false,
    kill() {this.killed = true; return true;}});
  const spawn = t.mock.method(childProcess.default, 'spawn', () => child);
  const allocate = Buffer.allocUnsafe;
  let allocations = 0;
  const allocation = t.mock.method(Buffer, 'allocUnsafe', (size: number) => {
    if (size === 6) allocations++;
    return allocate(size);
  });
  module.syncBuiltinESMExports();
  const frames = new FfmpegDecoder('camera', 'rtsp://example.invalid/live', {
    width: 2, height: 1, queueCapacity: 3,
  }).frames();
  try {
    const pending = frames.next(); stdout.write(Buffer.alloc(6, 255));
    const first = await pending; assert.ok(first.value);
    for (let index = 0; index < 100; index++) stdout.write(Buffer.alloc(6, index));
    child.emit('close', 0);
    const retained = [];
    for await (const value of frames) retained.push(value.rgb[0]);
    assert.deepEqual(retained, [97, 98, 99]);
    assert.deepEqual([...first.value.rgb], [255, 255, 255, 255, 255, 255]);
    assert.ok(allocations <= 5, 'full-frame allocations must plateau during a stalled consumer');
  } finally {
    await frames.return(undefined); allocation.mock.restore(); spawn.mock.restore(); module.syncBuiltinESMExports();
  }
});

test('a waiting decoder resumes once per complete frame and exits on partial-frame shutdown', async t => {
  const childProcess = await import('node:child_process');
  const module = await import('node:module');
  const {FfmpegDecoder} = await import('../services/rtsp.js');
  const pipe = () => {
    const stdout = new PassThrough(), stderr = new PassThrough(), descriptor = new PassThrough();
    return Object.assign(new EventEmitter(), {stdout, stderr, stdio: [null, stdout, stderr, descriptor],
      killed: false, kill() {this.killed = true; return true;}});
  };
  let child: ReturnType<typeof pipe>;
  const spawn = t.mock.method(childProcess.default, 'spawn', () => child);
  module.syncBuiltinESMExports();
  const decoder = new FfmpegDecoder('camera', 'rtsp://example.invalid/live');
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    for (const ending of ['abort', 'close', 'error']) {
      child = pipe();
      const controller = new AbortController();
      // Each pass through the consumer loop checks the signal before taking a frame.
      const checks = t.mock.getter(controller.signal, 'aborted');
      const frames = decoder.frames(controller.signal);
      try {
        const pending = frames.next();
        const initial = checks.mock.callCount();
        const pixels = Buffer.alloc(640 * 640 * 3, 23);
        for (let offset = 0; offset < pixels.length; offset += 65_536) {
          child.stdout.write(pixels.subarray(offset, offset + 65_536));
          await turn();
        }
        const first = await pending;
        assert.ok(first.value);
        assert.deepEqual(first.value.rgb, pixels);
        assert.equal(checks.mock.callCount() - initial, 1, 'partial fragments must not wake the consumer');
        const next = frames.next();
        child.stdout.write(pixels.subarray(0, 31));
        await turn();
        if (ending === 'error') {
          child.emit('error', new Error('decoder failed'));
          await assert.rejects(next, /decoder failed/u);
        } else {
          if (ending === 'abort') {
            controller.abort();
            const stopped = await Promise.race([next, turn()]);
            assert.ok(stopped?.done, 'abort must release the waiting read before FFmpeg closes');
            assert.ok(child.killed);
          } else {
            child.emit('close', 0);
          }
          assert.equal((await next).done, true);
        }
      } finally {
        child.emit('close', 0);
        await frames.return(undefined);
      }
    }
  } finally {
    spawn.mock.restore();
    module.syncBuiltinESMExports();
  }
});

test('missing FFmpeg is a contained decoder failure rather than an unhandled private-pipe error', async () => {
  const {spawnSync} = await import('node:child_process');
  const source = `
    import assert from 'node:assert/strict';
    import {FfmpegDecoder} from ${JSON.stringify(new URL('../services/rtsp.js', import.meta.url).href)};
    const decoder=new FfmpegDecoder('camera','rtsp://operator:private-password@localhost/live',
      {ffmpegPath:'definitely-missing-lumen-test-ffmpeg'});
    let caught;
    try {for await(const frame of decoder.frames()) {throw new Error('Unexpected frame');}}
    catch(error){caught=error;}
    assert.ok(caught instanceof Error);
    assert.match(caught.message,/ENOENT|private input pipe/);
    assert.doesNotMatch(caught.message,/operator|private-password/);
    // Allow any deferred stream error to fire before declaring the process healthy.
    await new Promise(resolve=>setTimeout(resolve,20));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /Unhandled|operator|private-password/u);
});

test('early decoder exit contains errors from a private descriptor still being written', async () => {
  const {spawnSync} = await import('node:child_process');
  const source = `
    import assert from 'node:assert/strict';
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const spawn=cp.spawn;
    cp.spawn=()=>spawn(process.execPath,['-e','process.exit(1)'],{stdio:['ignore','pipe','pipe','pipe']});
    syncBuiltinESMExports();
    const {FfmpegDecoder}=await import(${JSON.stringify(new URL('../services/rtsp.js', import.meta.url).href)});
    const decoder=new FfmpegDecoder('camera','rtsp://operator:private-password@localhost/'+('x'.repeat(1024*1024)));
    let caught;
    try{for await(const frame of decoder.frames()){throw new Error('Unexpected frame');}}
    catch(error){caught=error;}
    assert.ok(caught instanceof Error);
    assert.match(caught.message,/decoder exited|private input pipe/);
    assert.doesNotMatch(caught.message,/operator|private-password/);
    await new Promise(resolve=>setTimeout(resolve,20));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /Unhandled|operator|private-password/u);
});
