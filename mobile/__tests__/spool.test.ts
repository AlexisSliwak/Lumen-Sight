jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {},
}));
import {Buffer} from 'buffer';
import {Spool, journal, type Pass, type Frame} from '../src/spool';
import {nativeFixture} from './helpers';
const payload = new Uint8Array([1, 2, 3, 4, 5]);
async function readFrame(spool: Spool, pass: Pass, frame: Frame): Promise<Buffer> {
  return Buffer.concat(await Promise.all(
    frame.chunks.map((_, index) => spool.readChunk(pass, frame, index)),
  ));
}
async function fixture() {
  const f = nativeFixture();
  const spool = new Spool(f.native, 20, 2);
  await spool.open();
  const pass = await spool.start('home');
  return {...f, spool, pass};
}
test.each([0, -1, 0.5, NaN, Infinity])(
  'rejects invalid chunk size %p',
  (size) => {
    expect(() => new Spool(nativeFixture().native, 10, size)).toThrow();
  },
);
test('opening a finished pass checks each sealed file locally without transferring or rewriting it', async () => {
  const f = await fixture(), original = f.native.invoke;
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  await f.spool.finish(f.pass.capture_id);
  const checked: string[] = [];
  const before = new Map(f.files);
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write') throw new Error('read-only storage');
    if (op === 'filesystem.read' && String(args?.path).endsWith('.sealed'))
      throw new Error('sealed bytes crossed the bridge');
    if (op === 'filesystem.sealedDigest') checked.push(String(args?.path));
    return original(op, args);
  };
  const recovered = new Spool(f.native);
  await Promise.all([recovered.open(), recovered.open()]);
  expect(checked).toEqual([...before.keys()].filter(path => path.endsWith('.sealed')));
  expect(recovered.summaries).toMatchObject([{state: 'finished', pending_frames: 1}]);
  expect(f.files).toEqual(before);
});

test.each([null, '', true, 'f'.repeat(64)])('an invalid native sealed digest %p preserves recovery data for retry', async value => {
  const f = await fixture(), original = f.native.invoke;
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  f.files.set('capture-spool/orphan.tmp', 'AA==');
  const before = new Map(f.files);
  f.native.invoke = (op, args) =>
    op === 'filesystem.sealedDigest' ? Promise.resolve(value) : original(op, args);
  const recovered = new Spool(f.native);
  await expect(recovered.open()).rejects.toThrow('missing or corrupt');
  expect(f.files).toEqual(before);
  expect(recovered.pending).toBe(0);
  f.native.invoke = original;
  await recovered.open();
  expect(recovered.summaries).toMatchObject([{state: 'interrupted', pending_frames: 1}]);
  expect(f.files.has('capture-spool/orphan.tmp')).toBe(false);
});

test('active state and a backup-only root are committed once before cleanup', async () => {
  const f = await fixture(), original = f.native.invoke;
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const writes: string[] = [];
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write') writes.push(String(args?.path));
    return original(op, args);
  };
  await new Spool(f.native).open();
  expect(writes).toEqual([manifestPath]);
  const interrupted = f.files.get(manifestPath);
  if (!interrupted) throw new Error('missing interrupted manifest');
  f.files.set(manifestPath + '.bak', interrupted);
  f.files.delete(manifestPath);
  await new Spool(f.native).open();
  expect(f.files.get(manifestPath)).toEqual(interrupted);
  expect(f.files.has(manifestPath + '.bak')).toBe(false);
  await new Spool(f.native).open();
  expect(writes).toEqual([manifestPath, manifestPath]);
});

test('round trips chunks across restart and preserves next sequence', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {real: true});
  const restarted = new Spool(f.native);
  await restarted.open();
  const pass = restarted.passes[0];
  expect(pass).toMatchObject({state: 'interrupted', next_sequence: 1});
  if (!pass?.frames[0]) throw new Error('missing frame');
  expect(await readFrame(restarted, pass, pass.frames[0])).toEqual(Buffer.from(payload));
});
test.each([1, 2, 3, 4, 5])(
  'preserves an offset view of length %i when the current chunk changes during encryption',
  async (length) => {
    const f = await fixture(), original = f.native.invoke;
    const backing = Buffer.from([255, ...payload, 254]);
    const view = backing.subarray(1, 1 + length);
    const expected = Buffer.from(view);
    let offset = 0;
    f.native.invoke = async (op, args) => {
      if (op === 'crypto.encrypt') {
        // A native operation has received this chunk. Later chunks still
        // belong to the caller until their own encryption starts.
        view.fill(0, offset, Math.min(offset + 2, length));
        offset += 2;
      }
      return original(op, args);
    };
    await f.spool.append(f.pass.capture_id, 'frame', 0, view, {});
    const restarted = new Spool(f.native);
    await restarted.open();
    const pass = restarted.passes[0], frame = pass?.frames[0];
    if (!pass || !frame) throw new Error('missing frame');
    expect(frame.byte_count).toBe(length);
    expect(frame.chunks.map((chunk) => chunk.plain_bytes)).toEqual(
      Array.from({length: Math.ceil(length / 2)}, (_, i) => Math.min(2, length - 2 * i)),
    );
    expect(await readFrame(restarted, pass, frame)).toEqual(expected);
  },
);
test('empty input and invalid native encodings leave the sequence retryable', async () => {
  const f = await fixture(), original = f.native.invoke;
  const before = new Map(f.files);
  await expect(f.spool.append(f.pass.capture_id, 'frame', 0, new Uint8Array(), {}))
    .rejects.toThrow('Capture spool is full or frame is empty.');
  let encrypted = 0;
  f.native.invoke = async (op, args) =>
    op === 'crypto.encrypt' && ++encrypted === 2 ? 'YR==' : original(op, args);
  await expect(f.spool.append(f.pass.capture_id, 'frame', 0, payload, {}))
    .rejects.toThrow('Invalid binary encoding.');
  expect(f.files).toEqual(before);
  f.native.invoke = async (op, args) =>
    op === 'crypto.sha256' ? 'bad digest' : original(op, args);
  await expect(f.spool.append(f.pass.capture_id, 'frame', 0, payload, {}))
    .rejects.toThrow('Invalid SHA-256 digest.');
  expect(f.files).toEqual(before);
  f.native.invoke = original;
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const frame = f.spool.nextFrame(f.pass.capture_id);
  if (!frame) throw new Error('missing frame');
  expect(await readFrame(f.spool, f.pass, frame)).toEqual(Buffer.from(payload));
});
test('an empty encryption result rolls back earlier chunks and preserves the frame sequence', async () => {
  const f = await fixture(), original = f.native.invoke;
  const before = new Map(f.files);
  let calls = 0;
  f.native.invoke = async (op, args) =>
    op === 'crypto.encrypt' && ++calls === 2 ? '' : original(op, args);
  await expect(f.spool.append(f.pass.capture_id, 'frame', 0, payload, {}))
    .rejects.toThrow('Empty encrypted capture chunk.');
  expect(f.files).toEqual(before);
  expect(f.spool.pending).toBe(0);
  f.native.invoke = original;
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const frame = f.spool.nextFrame(f.pass.capture_id);
  if (!frame) throw new Error('missing frame');
  expect(await readFrame(f.spool, f.pass, frame)).toEqual(Buffer.from(payload));
});

test('a matching hash cannot make an empty encrypted file valid on restart', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const passes = f.spool.passes;
  const frame = passes[0]?.frames[0], chunk = frame?.chunks[0];
  if (!frame || !chunk) throw new Error('missing chunk');
  const digest = await f.native.invoke('crypto.sha256', {input: ''});
  if (typeof digest !== 'string') throw new Error('missing digest');
  chunk.sealed_sha256 = digest;
  f.files.set('capture-spool/' + chunk.file, '');
  f.files.set('capture-spool/spool.json',
    Buffer.from(JSON.stringify({schema: 2, passes})).toString('base64'));
  const before = new Map(f.files);
  await expect(f.spool.readChunk(f.pass, frame, 0))
    .rejects.toThrow('Encrypted capture integrity failure.');
  await expect(new Spool(f.native).open()).rejects.toThrow('missing or corrupt');
  expect(f.files).toEqual(before);
});

test('corruption after a successful read blocks upload and restart until repaired', async () => {
  const f = await fixture(), original = f.native.invoke;
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const frame = f.spool.nextFrame(f.pass.capture_id), chunk = frame?.chunks[0];
  if (!frame || !chunk) throw new Error('missing chunk');
  const path = 'capture-spool/' + chunk.file, sealed = f.files.get(path);
  if (!sealed) throw new Error('missing ciphertext');
  const read = () => f.spool.readChunk(f.pass, frame, 0);
  const expected = await read();
  expect(expected.byteOffset).toBe(0);
  expect(expected.buffer.byteLength).toBe(expected.byteLength);
  expect(await f.spool.readChunkEncoded(f.pass, frame, 0)).toEqual({base64: 'AQI='});
  const before = new Map(f.files);
  f.files.set(path, 'YR==');
  await expect(read()).rejects.toThrow('Invalid binary encoding.');
  await expect(new Spool(f.native).open()).rejects.toThrow('Invalid binary encoding.');
  f.files.set(path, '');
  await expect(read()).rejects.toThrow('Encrypted capture integrity failure.');
  f.files.set(path, sealed);
  for (const invalid of ['YR==', '', 'YQ==', 'BwA=']) {
    f.native.invoke = async (op, args) =>
      op === 'crypto.decrypt' ? invalid : original(op, args);
    await expect(read()).rejects.toThrow(
      invalid === 'YR==' ? 'Invalid binary encoding.' : 'Capture integrity failure.',
    );
  }
  f.native.invoke = original;
  expect(f.files).toEqual(before);
  expect(await read()).toEqual(expected);
  const recovered = new Spool(f.native);
  await recovered.open();
  expect(await readFrame(recovered, f.pass, frame)).toEqual(Buffer.from(payload));
});
test('an empty manifest cannot fall back to a stale backup', async () => {
  const f = await fixture();
  f.files.set(manifestPath + '.bak', Buffer.from('{"schema":2,"passes":[]}').toString('base64'));
  f.files.set(manifestPath, '');
  const before = new Map(f.files);
  await expect(new Spool(f.native).open()).rejects.toThrow(SyntaxError);
  expect(f.files).toEqual(before);
});
test('an empty segment is occupied and cannot be overwritten during append', async () => {
  const f = await fixture(), original = f.native.invoke;
  const id = Buffer.alloc(16, 123);
  f.files.set(`capture-spool/segment-${id.toString('hex')}.json`, '');
  const before = new Map(f.files);
  f.native.invoke = async (op, args) =>
    op === 'crypto.randomBytes' ? id.toString('base64') : original(op, args);
  await expect(f.spool.append(f.pass.capture_id, 'frame', 0, payload, {}))
    .rejects.toThrow('Capture segment identity collision.');
  expect(f.files).toEqual(before);
  expect(f.spool.summaries[0]?.next_sequence).toBe(0);
});
test('starting a capture returns independent state and leaves older passes intact', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {real: true});
  await f.spool.finish(f.pass.capture_id);
  const second = await f.spool.start('other');
  const first = f.spool.nextFrame(f.pass.capture_id);
  if (!first) throw new Error('Missing pending frame');
  second.frames.push(first);
  second.acknowledged.push('unrelated');
  second.home_id = 'changed';
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.passes[0]).toMatchObject({state: 'finished', frames: [{frame_id: 'first'}]});
  expect(f.spool.passes[1]).toMatchObject({home_id: 'other', frames: [], acknowledged: []});
  expect(restarted.passes[1]).toMatchObject({home_id: 'other', frames: [], acknowledged: []});
});

test('a repeated capture ID leaves the committed journal available after restart', async () => {
  const f = await fixture(), original = f.native.invoke;
  f.native.invoke = async (op, args) => op === 'crypto.randomBytes'
    ? Buffer.from(f.pass.capture_id, 'hex').toString('base64') : original(op, args);
  const before = new Map(f.files);
  await expect(f.spool.start('other')).rejects.toThrow(/collision/);
  expect(f.files).toEqual(before);
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.summaries).toMatchObject([{home_id: 'home', capture_id: f.pass.capture_id}]);
});

test('failed capture start restores memory and preserves the previous durable pass', async () => {
  const f = await fixture(), original = f.native.invoke;
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  const previous = f.spool.summaries;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write' && args?.path === manifestPath)
      throw new Error('disk full');
    return original(op, args);
  };
  await expect(f.spool.start('other')).rejects.toThrow('disk full');
  expect(f.spool.summaries).toEqual(previous);
  f.native.invoke = original;
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.summaries).toMatchObject([{capture_id: f.pass.capture_id, pending_frames: 1}]);
  await expect(restarted.start('other')).resolves.toMatchObject({home_id: 'other', frames: []});
});

test('snapshot getters do not expose journal ownership', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {
    nested: {value: 1},
  });
  const frame = f.spool.passes[0]?.frames[0];
  if (!frame) throw new Error('missing frame');
  frame.metadata.nested = null;
  frame.chunks.length = 0;
  expect(f.spool.passes[0]?.frames[0]?.chunks).toHaveLength(3);
  expect(f.spool.passes[0]?.frames[0]?.metadata.nested).toEqual({value: 1});
});

test('upload reads isolate the next frame without copying backlog metadata', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {
    nested: {value: 1},
  });
  await f.spool.append(f.pass.capture_id, 'second', 1, payload, {});
  expect(f.spool.summaries[0]).toMatchObject({
    pending_frames: 2,
    next_sequence: 2,
  });
  const frame = f.spool.nextFrame(f.pass.capture_id);
  if (!frame) throw new Error('missing');
  frame.chunks.length = 0;
  frame.metadata.nested = null;
  expect(f.spool.nextFrame(f.pass.capture_id)?.chunks).toHaveLength(3);
  expect(f.spool.nextFrame(f.pass.capture_id)?.metadata.nested).toEqual({
    value: 1,
  });
});
test('acknowledgement must match exact home, sequence and ordered plaintext hashes', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const frame = f.spool.passes[0]?.frames[0];
  if (!frame) throw new Error('missing');
  const ack = {
    accepted: true,
    home_id: 'home',
    capture_id: f.pass.capture_id,
    frame_id: 'frame',
    sequence: 0,
    chunk_hashes: frame.chunks.map((c) => c.plain_sha256),
  };
  for (const invalid of [
    {accepted: false},
    {home_id: 'other'},
    {sequence: 1},
    {chunk_hashes: [...ack.chunk_hashes].reverse()},
  ]) {
    await expect(f.spool.acknowledge(f.pass, frame, {...ack, ...invalid})).rejects.toThrow();
    expect(f.spool.pending).toBe(1);
  }
  await f.spool.acknowledge(f.pass, frame, ack);
  expect(f.spool.pending).toBe(0);
  expect([...f.files.keys()].filter((k) => k.endsWith('.sealed'))).toEqual([]);
});
test('journal write failure rolls back sequence and removes uncommitted chunks', async () => {
  const f = await fixture(),
    original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write' && args?.path === 'capture-spool/spool.json')
      throw new Error('disk full');
    return original(op, args);
  };
  await expect(
    f.spool.append(f.pass.capture_id, 'frame', 0, payload, {}),
  ).rejects.toThrow('disk full');
  expect(f.spool.pending).toBe(0);
  expect(f.spool.passes[0]?.next_sequence).toBe(0);
  expect([...f.files.keys()].filter((k) => k.endsWith('.sealed'))).toHaveLength(
    0,
  );
});
test('failed chunk hash cleanup is recovered on restart without deleting committed files', async () => {
  const f = await fixture(),
    original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'crypto.sha256') throw new Error('hash unavailable');
    if (op === 'filesystem.delete') throw new Error('delete unavailable');
    return original(op, args);
  };
  await expect(
    f.spool.append(f.pass.capture_id, 'frame', 0, payload, {}),
  ).rejects.toThrow('hash unavailable');
  expect([...f.files.keys()].some((k) => k.endsWith('.sealed'))).toBe(true);
  f.native.invoke = original;
  const recovered = new Spool(f.native);
  await recovered.open();
  expect([...f.files.keys()].some((k) => k.endsWith('.sealed'))).toBe(false);
});
test('corrupt journal or referenced ciphertext fails before any cleanup', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const sealed = [...f.files.keys()].find((k) => k.endsWith('.sealed'));
  if (!sealed) throw new Error('missing');
  f.files.set(sealed, Buffer.from('corrupt').toString('base64'));
  f.files.set('capture-spool/orphan.sealed', 'YQ==');
  f.files.set('capture-spool/.rn-pending-01234567-89AB-4CDE-8FAB-0123456789AB', 'YQ==');
  const before = new Map(f.files);
  await expect(new Spool(f.native).open()).rejects.toThrow('corrupt');
  expect(f.files).toEqual(before);
});

test('restart removes native iOS interrupted writes without touching committed or unrelated files', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const abandoned = [
    'capture-spool/.rn-pending-01234567-89AB-4CDE-8FAB-0123456789AB',
    'capture-spool/.rn-pending-01234567-89ab-4cde-8fab-0123456789ab',
    'capture-spool/.lumen-123.tmp',
  ];
  const unrelated = [
    'capture-spool/.rn-pending-not-a-uuid',
    'capture-spool/.rn-pending-01234567-89ab-4cde-8fab-0123456789ab.notes',
    'capture-spool/operator-notes.txt',
  ];
  for (const path of [...abandoned, ...unrelated]) f.files.set(path, 'YQ==');
  for (let attempt = 0; attempt < 2; attempt++) {
    const recovered = new Spool(f.native);
    await recovered.open();
    for (const path of abandoned) expect(f.files.has(path)).toBe(false);
    for (const path of unrelated) expect(f.files.get(path)).toBe('YQ==');
    const pass = recovered.passes[0], frame = pass?.frames[0];
    if (!pass || !frame) throw new Error('missing committed frame');
    expect(await readFrame(recovered, pass, frame)).toEqual(Buffer.from(payload));
    expect(pass.next_sequence).toBe(1);
  }
});
test('rejects duplicate and traversal journal identities', () => {
  const pass = {
    capture_id: 'capture',
    home_id: 'home',
    state: 'active',
    created_at: new Date().toISOString(),
    next_sequence: 0,
    frames: [],
  };
  expect(() => journal({schema: 2, passes: [pass, pass]})).toThrow();
  expect(() =>
    journal({schema: 2, passes: [{...pass, capture_id: '../unsafe'}]}),
  ).toThrow();
});
test('ack commit failure preserves frame and ciphertext', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const frame = f.spool.passes[0]?.frames[0];
  if (!frame) throw new Error('missing');
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write') throw new Error('full');
    return original(op, args);
  };
  await expect(
    f.spool.acknowledge(f.pass, frame, {
      accepted: true,
      home_id: 'home',
      capture_id: f.pass.capture_id,
      frame_id: 'frame',
      sequence: 0,
      chunk_hashes: frame.chunks.map((c) => c.plain_sha256),
    }),
  ).rejects.toThrow('full');
  expect(f.spool.pending).toBe(1);
});
test('serial appends enforce sequence and capacity without gaps', async () => {
  const f = await fixture();
  await Promise.all([
    f.spool.append(f.pass.capture_id, 'a', 0, payload, {}),
    f.spool.append(f.pass.capture_id, 'b', 1, payload, {}),
  ]);
  await expect(
    f.spool.append(f.pass.capture_id, 'c', 1, payload, {}),
  ).rejects.toThrow();
  await expect(
    f.spool.append(f.pass.capture_id, 'd', 2, new Uint8Array(11), {}),
  ).rejects.toThrow();
  expect(f.spool.passes[0]?.next_sequence).toBe(2);
});

const manifestPath = 'capture-spool/spool.json';
const segmentFiles = (files: Map<string, string>) =>
  [...files.keys()].filter((file) => /segment-[a-f0-9]{32}\.json$/.test(file));
const acknowledgeFirst = (spool: Spool) => {
  const pass = spool.passes[0], frame = pass?.frames[0];
  if (!pass || !frame) throw new Error('missing');
  return spool.acknowledge(pass, frame, {accepted: true, home_id: pass.home_id, capture_id: pass.capture_id,
    frame_id: frame.frame_id, sequence: frame.sequence,
    chunk_hashes: frame.chunks.map((chunk) => chunk.plain_sha256)});
};
test('bounded segments survive boundary append, partial ACK, and restart', async () => {
  const f = nativeFixture(), spool = new Spool(f.native);
  await spool.open();
  const pass = await spool.start('home');
  for (let n = 0; n < 65; n++) await spool.append(pass.capture_id, `f-${n}`, n, payload, {});
  expect(segmentFiles(f.files)).toHaveLength(2);
  for (let n = 0; n < 64; n++) await acknowledgeFirst(spool);
  expect(segmentFiles(f.files)).toHaveLength(1);
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.pending).toBe(1);
  expect(restarted.nextFrame(pass.capture_id)?.sequence).toBe(64);
  await acknowledgeFirst(restarted);
  expect(segmentFiles(f.files)).toHaveLength(0);
});
test.each(['missing', 'corrupt'] as const)('a %s referenced segment stops before cleanup', async (failure) => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'frame', 0, payload, {});
  const file = segmentFiles(f.files)[0];
  if (!file) throw new Error('missing');
  if (failure === 'missing') f.files.delete(file);
  else f.files.set(file, 'e30=');
  f.files.set('capture-spool/orphan.sealed', 'YQ==');
  const before = new Map(f.files);
  await expect(new Spool(f.native).open()).rejects.toThrow('segment missing or corrupt');
  expect(f.files).toEqual(before);
});
test.each(['segment', 'root'] as const)('ACK %s write failure preserves original ownership on restart', async (phase) => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  await f.spool.append(f.pass.capture_id, 'second', 1, payload, {});
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write' && (phase === 'root' ? args?.path === manifestPath : String(args?.path).includes('segment-')))
      throw new Error('disk full');
    return original(op, args);
  };
  await expect(acknowledgeFirst(f.spool)).rejects.toThrow('disk full');
  f.native.invoke = original;
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.pending).toBe(2);
  expect(segmentFiles(f.files)).toHaveLength(1);
});
test('postcommit segment and ciphertext cleanup failure cannot resurrect ACK', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  await f.spool.append(f.pass.capture_id, 'second', 1, payload, {});
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.delete') throw new Error('busy');
    return original(op, args);
  };
  await expect(acknowledgeFirst(f.spool)).rejects.toThrow('busy');
  expect(f.spool.pending).toBe(1);
  f.native.invoke = original;
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.nextFrame(f.pass.capture_id)?.frame_id).toBe('second');
  expect(segmentFiles(f.files)).toHaveLength(1);
});
test.each(['main', 'backup'] as const)('migrates legacy %s without stale fallback or ciphertext changes', async (source) => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  const legacy = Buffer.from(JSON.stringify({schema: 2, passes: f.spool.passes})).toString('base64');
  for (const file of segmentFiles(f.files)) f.files.delete(file);
  f.files.set(manifestPath + '.bak', legacy);
  if (source === 'main') f.files.set(manifestPath, legacy);
  else f.files.delete(manifestPath);
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(f.files.has(manifestPath + '.bak')).toBe(false);
  expect(segmentFiles(f.files)).toHaveLength(1);
  const pass = restarted.passes[0], frame = pass?.frames[0];
  if (!pass || !frame) throw new Error('missing');
  expect(await readFrame(restarted, pass, frame)).toEqual(Buffer.from(payload));
});
test.each(['segment', 'root', 'backup-delete'] as const)('interrupted migration at %s leaves legacy recovery authoritative', async (phase) => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  const legacy = Buffer.from(JSON.stringify({schema: 2, passes: f.spool.passes})).toString('base64');
  for (const file of segmentFiles(f.files)) f.files.delete(file);
  f.files.delete(manifestPath);
  f.files.set(manifestPath + '.bak', legacy);
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if ((phase === 'segment' && op === 'filesystem.write' && String(args?.path).includes('segment-')) ||
        (phase === 'root' && op === 'filesystem.write' && args?.path === manifestPath && args.data !== legacy) ||
        (phase === 'backup-delete' && op === 'filesystem.delete' && args?.path === manifestPath + '.bak'))
      throw new Error('migration interrupted');
    return original(op, args);
  };
  await expect(new Spool(f.native).open()).rejects.toThrow('migration interrupted');
  expect(f.files.get(manifestPath)).toBe(legacy);
  f.native.invoke = original;
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.pending).toBe(1);
});
test('missing journal fails closed instead of deleting orphaned capture', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  f.files.delete(manifestPath);
  const before = new Map(f.files);
  await expect(new Spool(f.native).open()).rejects.toThrow('journal missing');
  expect(f.files).toEqual(before);
});

test('appending never rewrites more than one bounded segment', async () => {
  const f = nativeFixture(), spool = new Spool(f.native);
  await spool.open();
  const pass = await spool.start('home'), original = f.native.invoke;
  let maximumFrames = 0, metadataBytes = 0;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write' && String(args?.path).endsWith('.json')) {
      const text = Buffer.from(String(args?.data), 'base64').toString('utf8');
      metadataBytes += Buffer.byteLength(text);
      maximumFrames = Math.max(maximumFrames, (text.match(/"frame_id"/g) ?? []).length);
    }
    return original(op, args);
  };
  for (let n = 0; n < 130; n++) await spool.append(pass.capture_id, `f-${n}`, n, payload, {detail: 'x'.repeat(1000)});
  expect(maximumFrames).toBeLessThanOrEqual(64);
  expect(metadataBytes).toBeLessThan(7_000_000);
  expect(spool.pending).toBe(130);
});
test.each(['segment', 'root'] as const)('append %s failure retains previous segment and payload', async (phase) => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'filesystem.write' && (phase === 'root' ? args?.path === manifestPath : String(args?.path).includes('segment-')))
      throw new Error('disk full');
    return original(op, args);
  };
  await expect(f.spool.append(f.pass.capture_id, 'second', 1, payload, {})).rejects.toThrow('disk full');
  f.native.invoke = original;
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.pending).toBe(1);
  expect(restarted.passes[0]?.next_sequence).toBe(1);
  expect(segmentFiles(f.files)).toHaveLength(1);
});
test.each(['root', 'cleanup'] as const)('cancel %s failure preserves committed restart ownership', async (phase) => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id, 'first', 0, payload, {});
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if ((phase === 'root' && op === 'filesystem.write' && args?.path === manifestPath) ||
        (phase === 'cleanup' && op === 'filesystem.delete')) throw new Error('disk unavailable');
    return original(op, args);
  };
  await expect(f.spool.removePass(f.pass, true)).rejects.toThrow('disk unavailable');
  f.native.invoke = original;
  const restarted = new Spool(f.native);
  await restarted.open();
  expect(restarted.pending).toBe(phase === 'root' ? 1 : 0);
  expect(segmentFiles(f.files)).toHaveLength(phase === 'root' ? 1 : 0);
});

test('destructive cleanup rechecks the coordinator, property and current operation inside the queue', async () => {
  const f = await fixture();
  await f.spool.append(f.pass.capture_id,'frame',0,payload,{});
  const before = new Map(f.files);
  for (const wrong of [{home_id:'other'},{coordinator:'https://other.test'}]) {
    await expect(f.spool.removePass({...f.pass,...wrong},true)).rejects.toThrow('ownership');
  }
  let current = true;
  const removing = f.spool.removePass(f.pass,true,() => current);
  current = false;
  await expect(removing).rejects.toThrow('ownership');
  expect(f.files).toEqual(before);
  expect(f.spool.pending).toBe(1);
});

test('even an exact receipt cannot delete a later frame before the contiguous head', async () => {
  const f = await fixture();
  for (let i=0; i<2; ++i) await f.spool.append(f.pass.capture_id,'frame'+i,i,payload,{});
  const frames = f.spool.passes[0]?.frames;
  const head = frames?.[0], later = frames?.[1];
  if (!head || !later) throw new Error('Missing frames');
  const ack = (frame: Frame) => ({accepted:true,home_id:'home',capture_id:f.pass.capture_id,
    frame_id:frame.frame_id,sequence:frame.sequence,chunk_hashes:frame.chunks.map(c=>c.plain_sha256)});
  await expect(f.spool.acknowledge(f.pass,later,ack(later))).rejects.toThrow('acknowledgement');
  await expect(f.spool.acknowledge({...f.pass,coordinator:'https://other.test'},head,ack(head)))
    .rejects.toThrow('acknowledgement');
  expect(f.spool.pending).toBe(2);
  await acknowledgeFirst(f.spool);
  await f.spool.acknowledge(f.pass,later,ack(later));
  expect(f.spool.pending).toBe(0);
});

test.each([1,2])('an interrupted journal missing frame %d cannot be recovered as a valid prefix', async missing => {
  const f = await fixture();
  for (let i=0; i<3; ++i) await f.spool.append(f.pass.capture_id,'f'+i,i,payload,{});
  const pass = f.spool.passes[0];
  if (!pass) throw new Error('Missing capture');
  pass.frames.splice(missing,1);
  f.files.set(manifestPath,Buffer.from(JSON.stringify({schema:2,passes:[pass]})).toString('base64'));
  const before = new Map(f.files);
  await expect(new Spool(f.native).open()).rejects.toThrow('gap');
  expect(f.files).toEqual(before);
});
