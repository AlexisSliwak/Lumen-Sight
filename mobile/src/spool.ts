import {Buffer} from 'buffer';
import {
  checkedBase64,
  decode,
  type EncodedChunk,
  encode,
  hashEncoded,
  randomId,
  utf8,
  type Platform,
} from './platform';
import {
  choice,
  integer,
  list,
  object,
  Serial,
  string,
  type Json,
} from './validation';
export class CaptureIntegrityError extends Error {}
export interface Chunk {
  file: string;
  sealed_sha256: string;
  plain_sha256: string;
  plain_bytes: number;
}
export interface Frame {
  frame_id: string;
  sequence: number;
  byte_count: number;
  cipher_version: string;
  metadata: Json;
  chunks: Chunk[];
}
export interface Pass {
  capture_id: string;
  home_id: string;
  coordinator?: string;
  state: 'active' | 'finished' | 'interrupted';
  next_sequence: number;
  created_at: string;
  frames: Frame[];
  acknowledged: string[];
}
export type PassSummary = Omit<Pass, 'frames' | 'acknowledged'> & {
  pending_frames: number;
};
const ROOT = 'capture-spool/',
  MANIFEST = ROOT + 'spool.json';
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
export function journal(value: unknown): Pass[] {
  const root = object(value);
  if (root.schema !== 2) throw new Error('Unsupported capture journal.');
  const ids = new Set<string>(),
    files = new Set<string>();
  return list(root.passes).map((raw) => {
    const p = object(raw),
      id = string(p.capture_id);
    if (!safeId.test(id) || ids.has(id))
      throw new Error('Invalid capture identity.');
    ids.add(id);
    const next = integer(p.next_sequence),
      frameIds = new Set<string>();
    let previous = -1;
    const frames = list(p.frames).map((rawFrame) => {
      const f = object(rawFrame),
        frameId = string(f.frame_id),
        sequence = integer(f.sequence);
      if (
        !safeId.test(frameId) ||
        frameIds.has(frameId) ||
        sequence <= previous ||
        sequence >= next
      )
        throw new Error('Invalid frame identity or ordering.');
      frameIds.add(frameId);
      previous = sequence;
      const chunks = list(f.chunks).map((rawChunk, index) => {
        const c = object(rawChunk),
          file = string(c.file),
          sealed = string(c.sealed_sha256),
          plain = string(c.plain_sha256);
        if (
          file !== `${id}-${frameId}-${index}.sealed` ||
          files.has(file) ||
          !digest.test(sealed) ||
          !digest.test(plain)
        )
          throw new Error('Invalid chunk.');
        files.add(file);
        return {
          file,
          sealed_sha256: sealed,
          plain_sha256: plain,
          plain_bytes: integer(c.plain_bytes),
        };
      });
      const count = integer(f.byte_count);
      if (
        !chunks.length ||
        chunks.reduce((n, c) => n + c.plain_bytes, 0) !== count
      )
        throw new Error('Invalid chunk sizes.');
      return {
        frame_id: frameId,
        sequence,
        byte_count: count,
        cipher_version: string(f.cipher_version),
        metadata: object(f.metadata),
        chunks,
      };
    });
    const created = string(p.created_at);
    if (!Number.isFinite(Date.parse(created)))
      throw new Error('Invalid capture date.');
    return {
      capture_id: id,
      home_id: string(p.home_id),
      ...(p.coordinator === undefined ? {} : {coordinator: string(p.coordinator)}),
      state: choice(p.state, ['active', 'finished', 'interrupted']),
      next_sequence: next,
      created_at: created,
      frames,
      acknowledged: list(p.acknowledged ?? []).map(string),
    };
  });
}
interface Segment {
  file: string;
  sha256: string;
  frames: Frame[];
}
function encodeRecord(record: Json): string {
  return Buffer.from(JSON.stringify(record), 'utf8').toString('base64');
}
function decodeRecord(encoded: string): Json {
  return object(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as unknown);
}
const segmentName = /^segment-[a-f0-9]{32}\.json$/;
// iOS atomic writes use a UUID temporary name without the Android .tmp suffix.
const interruptedIosWrite = /^\.rn-pending-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const segmentSize = 64;
export class Spool {
  private records: Pass[] = [];
  private segments = new Map<string, Segment>();
  private serial = new Serial();
  private opening?: Promise<void>;
  constructor(
    private native: Platform,
    private limit = 512 * 1024 * 1024,
    private chunkSize = 512 * 1024,
  ) {
    if (
      !Number.isSafeInteger(limit) ||
      !Number.isSafeInteger(chunkSize) ||
      limit <= 0 ||
      chunkSize <= 0
    )
      throw new Error('Spool limits must be positive integers.');
  }
  get passes(): Pass[] {
    return journal(
      JSON.parse(JSON.stringify({schema: 2, passes: this.records})) as unknown,
    );
  }
  get summaries(): PassSummary[] {
    return this.records.map((p) => ({
      capture_id: p.capture_id,
      home_id: p.home_id,
      coordinator: p.coordinator,
      state: p.state,
      next_sequence: p.next_sequence,
      created_at: p.created_at,
      pending_frames: p.frames.length,
    }));
  }
  nextFrame(captureId: string): Frame | undefined {
    const frame = this.records.find((p) => p.capture_id === captureId)
      ?.frames[0];
    // Copy only the frame being uploaded, rather than serializing the backlog
    // on every chunk/acknowledgement. The copy cannot mutate journal ownership.
    return frame
      ? {
          ...frame,
          metadata: object(
            JSON.parse(JSON.stringify(frame.metadata)) as unknown,
          ),
          chunks: frame.chunks.map((c) => ({...c})),
        }
      : undefined;
  }
  get pending(): number {
    return this.pendingFor();
  }
  pendingFor(home?: string): number {
    return this.records.reduce(
      (total, pass) => total + (home === undefined || pass.home_id === home ? pass.frames.length : 0),
      0,
    );
  }
  private async readEncoded(path: string): Promise<string | null> {
    const v = await this.native.invoke('filesystem.read', {path});
    return v === null ? null : checkedBase64(v);
  }
  private async writeEncoded(path: string, data: string): Promise<void> {
    await this.native.invoke('filesystem.write', {path, data});
  }
  private async remove(path: string): Promise<void> {
    await this.native.invoke('filesystem.delete', {path});
  }
  private async persist(): Promise<void> {
    const next = new Map<string, Segment>();
    const passes = [];
    const written: string[] = [];
    try {
      for (const pass of this.records) {
        const groups = new Map<number, Frame[]>();
        for (const frame of pass.frames) {
          const bucket = Math.floor(frame.sequence / segmentSize);
          const frames = groups.get(bucket) ?? [];
          frames.push(frame);
          groups.set(bucket, frames);
        }
        const refs = [];
        for (const [bucket, frames] of groups) {
          const key = JSON.stringify([pass.capture_id, bucket]);
          let segment = this.segments.get(key);
          if (
            !segment ||
            segment.frames.length !== frames.length ||
            segment.frames.some((frame, index) => frame !== frames[index])
          ) {
            const data = encodeRecord({frames});
            const file = `segment-${await randomId(this.native)}.json`;
            // A collision must never overwrite a segment owned by the old root.
            if ((await this.readEncoded(ROOT + file)) !== null)
              throw new Error('Capture segment identity collision.');
            const sha256 = await hashEncoded(this.native, data);
            await this.writeEncoded(ROOT + file, data);
            written.push(file);
            segment = {file, sha256, frames};
          }
          next.set(key, segment);
          refs.push({
            file: segment.file,
            sha256: segment.sha256,
            count: frames.length,
          });
        }
        passes.push({
          capture_id: pass.capture_id,
          home_id: pass.home_id,
          coordinator: pass.coordinator,
          state: pass.state,
          next_sequence: pass.next_sequence,
          created_at: pass.created_at,
          acknowledged: pass.acknowledged,
          segments: refs,
        });
      }
      await this.writeEncoded(MANIFEST, encodeRecord({schema: 3, passes}));
    } catch (error) {
      for (const file of written) {
        try {
          await this.remove(ROOT + file);
        } catch {
          /* Recovery owns orphans. */
        }
      }
      throw error;
    }
    const previous = this.segments;
    this.segments = next;
    const referenced = new Set([...next.values()].map((segment) => segment.file));
    // The root has committed. Cleanup failure must never roll back ownership.
    for (const segment of previous.values()) {
      if (!referenced.has(segment.file)) {
        try {
          await this.remove(ROOT + segment.file);
        } catch {
          /* Retry on open. */
        }
      }
    }
  }
  open(): Promise<void> {
    // The account screen and Map share a device journal, even across coordinators.
    this.opening ??= this.serial.run(() => this.restore()).catch(error => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }
  private async restore(): Promise<void> {
    await this.native.invoke('filesystem.mkdir', {path: 'capture-spool'});
    const main = await this.readEncoded(MANIFEST);
    const backup = main === null ? await this.readEncoded(MANIFEST + '.bak') : null;
    const data = main ?? backup;
    const root = data === null ? {schema: 2, passes: []} : decodeRecord(data);
    const loaded = new Map<string, Segment>();
    let records: Pass[];
    if (root.schema === 3) {
      const files = new Set<string>();
      const expanded = [];
      for (const raw of list(root.passes)) {
        const pass = object(raw);
        const frames: Frame[] = [];
        for (const rawRef of list(pass.segments)) {
          const ref = object(rawRef),
            file = string(ref.file),
            sha256 = string(ref.sha256);
          if (
            !segmentName.test(file) || files.has(file) || !digest.test(sha256)
          )
            throw new Error('Invalid capture segment reference.');
          files.add(file);
          const encoded = await this.readEncoded(ROOT + file);
          if (encoded === null || (await hashEncoded(this.native, encoded)) !== sha256)
            throw new Error('Capture segment missing or corrupt; recovery stopped.');
          const entries = list(decodeRecord(encoded).frames);
          if (
            !entries.length || entries.length > segmentSize ||
            entries.length !== integer(ref.count)
          )
            throw new Error('Invalid capture segment size.');
          const validated = journal({
            schema: 2, passes: [{...pass, frames: entries}],
          })[0];
          const first = validated?.frames[0];
          if (!validated || !first) throw new Error('Invalid capture segment.');
          const bucket = Math.floor(first.sequence / segmentSize);
          const key = JSON.stringify([validated.capture_id, bucket]);
          if (
            loaded.has(key) || validated.frames.some(
              (frame) => Math.floor(frame.sequence / segmentSize) !== bucket,
            )
          )
            throw new Error('Invalid capture segment ordering.');
          loaded.set(key, {file, sha256, frames: validated.frames});
          frames.push(...validated.frames);
        }
        expanded.push({...pass, frames});
      }
      records = journal({schema: 2, passes: expanded});
      // Reuse validated frame identities so unchanged segments need no rewrite.
      for (const segment of loaded.values()) segment.frames = [];
      for (const pass of records) {
        for (const frame of pass.frames) {
          const key = JSON.stringify([
            pass.capture_id, Math.floor(frame.sequence / segmentSize),
          ]);
          loaded.get(key)?.frames.push(frame);
        }
      }
    } else {
      records = journal(root);
    }
    // The uploader only drains from the head. A missing interior or trailing
    // frame cannot be interpreted as an acknowledgement during recovery.
    for (const p of records) {
      const prefix = p.next_sequence - p.frames.length;
      if (p.frames.some((f, index) => f.sequence !== prefix + index))
        throw new Error('Capture journal contains a gap. Encrypted frames were retained.');
    }
    // Validate every referenced file before any cleanup, migration, or write.
    for (const p of records)
      for (const f of p.frames)
        for (const c of f.chunks) {
          // Recovery only needs the digest. Leave ciphertext off the JS bridge.
          const actual = await this.native.invoke('filesystem.sealedDigest', {path: ROOT + c.file});
          if (actual !== c.sealed_sha256)
            throw new Error('Capture chunk missing or corrupt; recovery stopped.');
        }
    const names = list(
      await this.native.invoke('filesystem.list', {path: 'capture-spool'}),
    )
      .map((entry) => string(entry).replaceAll('\\', '/').split('/').pop())
      .filter((name): name is string => Boolean(name));
    if (
      data === null && names.some((name) => name.endsWith('.sealed') || segmentName.test(name))
    )
      throw new Error('Capture journal missing; recovery stopped.');
    if (root.schema === 2) {
      // Retire legacy fallback before committing schema3, preventing resurrection.
      if (backup !== null) await this.writeEncoded(MANIFEST, backup);
      await this.remove(MANIFEST + '.bak');
    }
    this.records = records.map((p) => ({
      ...p, state: p.state === 'active' ? 'interrupted' : p.state,
    }));
    this.segments = loaded;
    if (root.schema === 2 || backup !== null || records.some(p => p.state === 'active'))
      await this.persist();
    if (root.schema === 3 && names.includes('spool.json.bak'))
      await this.remove(MANIFEST + '.bak');
    const referenced = new Set([
      ...records.flatMap((p) => p.frames.flatMap((f) => f.chunks.map((c) => c.file))),
      ...[...this.segments.values()].map((segment) => segment.file),
    ]);
    for (const name of names) {
      if (
        ((name.endsWith('.sealed') || segmentName.test(name)) && !referenced.has(name)) ||
        name.endsWith('.tmp') || interruptedIosWrite.test(name)
      )
        await this.remove(ROOT + name);
    }
  }
  start(home: string, coordinator?: string): Promise<Pass> {
    return this.serial.run(async () => {
      string(home);
      const p: Pass = {
        capture_id: await randomId(this.native),
        home_id: home,
        ...(coordinator ? {coordinator} : {}),
        state: 'active',
        next_sequence: 0,
        created_at: new Date().toISOString(),
        frames: [],
        acknowledged: [],
      };
      if (this.records.some((pass) => pass.capture_id === p.capture_id))
        throw new Error('Capture identity collision.');
      this.records.push(p);
      try {
        await this.persist();
      } catch (e) {
        this.records.pop();
        throw e;
      }
      return {...p, frames: [], acknowledged: []};
    });
  }
  append(
    id: string,
    frameId: string,
    sequence: number,
    payload: Uint8Array,
    metadata: Json,
  ): Promise<void> {
    return this.serial.run(async () => {
      const p = this.records.find((v) => v.capture_id === id);
      if (
        !p ||
        p.state !== 'active' ||
        p.next_sequence !== integer(sequence) ||
        !safeId.test(frameId) ||
        p.frames.some((f) => f.frame_id === frameId)
      )
        throw new Error('Invalid frame sequence or capture.');
      const pending = this.records.reduce(
        (n, pass) => n + pass.frames.reduce((m, f) => m + f.byte_count, 0),
        0,
      );
      const byteCount = payload.length;
      if (!byteCount || pending + byteCount > this.limit)
        throw new Error('Capture spool is full or frame is empty.');
      const chunks: Chunk[] = [],
        written: string[] = [];
      try {
        for (
          let offset = 0, index = 0;
          offset < byteCount;
          offset += this.chunkSize, index++
        ) {
          // Snapshot only this chunk. Encryption and its digest must use the
          // same bytes even if the source view changes during the native call.
          const end = Math.min(offset + this.chunkSize, byteCount);
          const chunk = payload.subarray(offset, end);
          if (chunk.length !== end - offset)
            throw new Error('Capture payload changed during storage.');
          const plain = encode(chunk);
          const sealed = checkedBase64(
            await this.native.invoke('crypto.encrypt', {
              input: plain,
              associated_data: encode(this.aad(id, frameId, sequence, index)),
            }),
          );
          if (!sealed) throw new CaptureIntegrityError('Empty encrypted capture chunk.');
          const file = `${id}-${frameId}-${index}.sealed`;
          await this.writeEncoded(ROOT + file, sealed);
          written.push(file);
          chunks.push({
            file,
            sealed_sha256: await hashEncoded(this.native, sealed),
            plain_sha256: await hashEncoded(this.native, plain),
            plain_bytes: end - offset,
          });
        }
        p.frames.push({
          frame_id: frameId,
          sequence,
          byte_count: byteCount,
          cipher_version: 'device-aes-gcm-v1',
          metadata: object(JSON.parse(JSON.stringify(metadata)) as unknown),
          chunks,
        });
        p.next_sequence++;
        try {
          await this.persist();
        } catch (e) {
          p.frames.pop();
          p.next_sequence--;
          throw e;
        }
      } catch (e) {
        for (const file of written) {
          try {
            await this.remove(ROOT + file);
          } catch {
            /* Recovery removes uncommitted files. */
          }
        }
        throw e;
      }
    });
  }
  async readChunk(
    pass: Pick<Pass, 'capture_id'>,
    frame: Frame,
    index: number,
  ): Promise<Uint8Array> {
    return decode((await this.readChunkEncoded(pass, frame, index)).base64);
  }
  readChunkEncoded(
    pass: Pick<Pass, 'capture_id'>,
    frame: Frame,
    index: number,
  ): Promise<EncodedChunk> {
    return this.serial.run(async () => {
      if (frame.cipher_version !== 'device-aes-gcm-v1')
        throw new Error('Unsupported capture encryption.');
      const c = frame.chunks[index];
      if (!c) throw new Error('Invalid capture chunk index.');
      const sealed = await this.readEncoded(ROOT + c.file);
      if (!sealed || (await hashEncoded(this.native, sealed)) !== c.sealed_sha256)
        throw new CaptureIntegrityError('Encrypted capture integrity failure.');
      const base64 = checkedBase64(
        await this.native.invoke('crypto.decrypt', {
          input: sealed,
          associated_data: encode(
            this.aad(pass.capture_id, frame.frame_id, frame.sequence, index),
          ),
        }),
      );
      // The HTTP bridge accepts this same canonical encoding. Check its
      // decoded length without allocating and re-encoding an entire chunk.
      const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
      if (
        base64.length / 4 * 3 - padding !== c.plain_bytes ||
        (await hashEncoded(this.native, base64)) !== c.plain_sha256
      )
        throw new CaptureIntegrityError('Capture integrity failure.');
      return {base64};
    });
  }
  acknowledge(
    pass: Pick<Pass, 'home_id' | 'capture_id' | 'coordinator'>,
    sent: Pick<Frame, 'frame_id' | 'sequence'>,
    value: unknown,
  ): Promise<void> {
    return this.serial.run(async () => {
      const ack = object(value);
      if (
        ack.accepted !== true || ack.capture_id !== pass.capture_id ||
        ack.home_id !== pass.home_id || ack.frame_id !== sent.frame_id ||
        (ack.sequence ?? ack.frame_sequence) !== sent.sequence
      )
        throw new Error('Capture acknowledgement does not match the uploaded frame.');
      const p = this.records.find(
        (record) => record.capture_id === pass.capture_id && record.home_id === pass.home_id &&
          record.coordinator === pass.coordinator,
      );
      if (!p) throw new Error('Capture acknowledgement rejected.');
      const hashes = list(ack.chunk_hashes ?? ack.chunk_sha256).map(string);
      const index = p.frames.findIndex(
          (f) => f.frame_id === sent.frame_id && f.sequence === sent.sequence,
        ),
        frame = p.frames[index];
      if (
        index !== 0 || !frame ||
        frame.chunks.length !== hashes.length ||
        frame.chunks.some((c, i) => c.plain_sha256 !== hashes[i])
      )
        throw new Error('Capture acknowledgement does not match.');
      p.frames.splice(index, 1);
      try {
        await this.persist();
      } catch (e) {
        p.frames.splice(index, 0, frame);
        throw e;
      }
      for (const c of frame.chunks) await this.remove(ROOT + c.file);
    });
  }
  finish(id: string, state: 'finished' | 'interrupted' = 'finished'): Promise<void> {
    return this.serial.run(async () => {
      const index = this.records.findIndex(p => p.capture_id === id);
      const p = this.records[index];
      if (!p || p.state === 'finished' || p.state === state) return;
      if (!p.next_sequence) this.records.splice(index, 1);
      else p.state = state;
      try {
        await this.persist();
      } catch (e) {
        // The camera has already stopped. A restart also treats the old
        // active journal as interrupted and keeps all committed frames.
        if (p.next_sequence) p.state = 'interrupted';
        throw e;
      }
    });
  }
  removePass(
    pass: Pick<Pass, 'capture_id' | 'home_id' | 'coordinator'>,
    cancel = false,
    current: () => boolean = () => true,
  ): Promise<void> {
    return this.serial.run(async () => {
      const index = this.records.findIndex((p) => p.capture_id === pass.capture_id),
        p = this.records[index];
      if (!p) return;
      if (p.home_id !== pass.home_id || p.coordinator !== pass.coordinator || !current())
        throw new Error('Capture ownership changed. Encrypted frames were retained.');
      if (!cancel && (p.state === 'active' || p.frames.length))
        throw new Error('Capture is not drained.');
      this.records.splice(index, 1);
      try {
        await this.persist();
      } catch (e) {
        if (p.state === 'active') p.state = 'interrupted';
        this.records.splice(index, 0, p);
        throw e;
      }
      for (const f of p.frames)
        for (const c of f.chunks) await this.remove(ROOT + c.file);
    });
  }
  private aad(
    capture: string,
    frame: string,
    sequence: number,
    chunk: number,
  ): Uint8Array {
    return utf8(`lumen-spool-v2|${capture}|${frame}|${sequence}|${chunk}`);
  }
}
