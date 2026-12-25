import {createHash} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export type CaptureState = 'open' | 'finishing' | 'complete' | 'cancelled';

export interface CaptureSpoolOptions {
  readonly maxCaptureBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxSessions?: number;
  readonly retentionMs?: number;
}

const DEFAULT_MAX_CAPTURE_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface ChunkAcknowledgement {
  readonly captureId: string;
  readonly frameId: string;
  readonly frameSequence: number;
  readonly chunkIndex: number;
  readonly sha256: string;
  readonly duplicate: boolean;
  readonly frameComplete: boolean;
}

export interface CaptureResume {
  readonly captureId: string;
  readonly homeId: string;
  readonly state: CaptureState;
  readonly acknowledged: ReadonlyArray<{
    readonly frameId: string;
    readonly frameSequence: number;
    readonly chunkIndexes: readonly number[];
  }>;
}

export interface CompletedCaptureFrame {
  readonly frameId: string;
  readonly frameSequence: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

function safeIdentifier(value: string, label: string): string {
  if (!/^[a-zA-Z0-9._-]{1,128}$/u.test(value)) {
    throw new Error(`${label} contains unsupported characters.`);
  }
  return value;
}

function valueText(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

export class CaptureSpool {
  readonly #database: DatabaseSync;
  readonly #directory: string;
  readonly #options: Required<CaptureSpoolOptions>;

  constructor(
    databasePath: string,
    directory: string,
    options: CaptureSpoolOptions = {},
  ) {
    const absoluteDatabase = resolve(databasePath);
    this.#directory = resolve(directory);
    this.#options = {
      maxCaptureBytes: positiveLimit(
        options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES,
        'maxCaptureBytes',
      ),
      maxTotalBytes: positiveLimit(
        options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
        'maxTotalBytes',
      ),
      maxSessions: positiveLimit(
        options.maxSessions ?? DEFAULT_MAX_SESSIONS,
        'maxSessions',
      ),
      retentionMs: positiveLimit(
        options.retentionMs ?? DEFAULT_RETENTION_MS,
        'retentionMs',
      ),
    };
    if (this.#options.maxCaptureBytes > this.#options.maxTotalBytes) {
      throw new Error('maxCaptureBytes cannot exceed maxTotalBytes.');
    }
    mkdirSync(dirname(absoluteDatabase), {recursive: true, mode: 0o700});
    mkdirSync(this.#directory, {recursive: true, mode: 0o700});
    this.#database = new DatabaseSync(absoluteDatabase);
    this.#database.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS capture_sessions (
        capture_id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS capture_receipts (
        capture_id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        final_sequence INTEGER NOT NULL,
        completed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS capture_receipts_expiry ON capture_receipts(completed_at);
      CREATE TABLE IF NOT EXISTS capture_frames (
        capture_id TEXT NOT NULL REFERENCES capture_sessions(capture_id) ON DELETE CASCADE,
        frame_id TEXT NOT NULL,
        frame_sequence INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY(capture_id, frame_id),
        UNIQUE(capture_id, frame_sequence)
      );
      CREATE TABLE IF NOT EXISTS capture_chunks (
        capture_id TEXT NOT NULL,
        frame_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        path TEXT NOT NULL,
        PRIMARY KEY(capture_id, frame_id, chunk_index),
        FOREIGN KEY(capture_id, frame_id)
          REFERENCES capture_frames(capture_id, frame_id) ON DELETE CASCADE
      );
    `);
    const frameColumns = this.#database.prepare(
      'PRAGMA table_info(capture_frames)',
    ).all();
    if (!frameColumns.some((column) => valueText(column.name) === 'metadata')) {
      this.#database.exec(
        "ALTER TABLE capture_frames ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'",
      );
    }
  }

  close(): void {
    this.#database.close();
  }

  completion(captureId: string, now = Date.now()) {
    const row = this.#database.prepare(`
      SELECT home_id, final_sequence FROM capture_receipts
      WHERE capture_id=? AND completed_at >= ?
    `).get(captureId, now - this.#options.retentionMs);
    if (!row) return undefined;
    return {captureId, homeId: valueText(row.home_id), state: 'complete' as const,
      finalSequence: Number(row.final_sequence), acknowledged: []};
  }

  start(captureId: string, homeId: string, now = Date.now()): CaptureResume {
    safeIdentifier(captureId, 'capture_id');
    safeIdentifier(homeId, 'home_id');
    this.prune(now);
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const receipt = this.completion(captureId, now);
      if (receipt) {
        if (receipt.homeId !== homeId) throw new Error('capture_id is already associated with a different home.');
        this.#database.exec('COMMIT');
        return receipt;
      }
      const existing = this.#database.prepare(
        'SELECT home_id FROM capture_sessions WHERE capture_id=?',
      ).get(captureId);
      if (!existing) {
        const sessions = this.#database.prepare(
          'SELECT COUNT(*) AS count FROM capture_sessions',
        ).get();
        if (Number(sessions?.count ?? 0) >= this.#options.maxSessions) {
          throw new Error(
            `Capture spool session quota exceeded (${this.#options.maxSessions}).`,
          );
        }
      }
      this.#database.prepare(`
        INSERT INTO capture_sessions(capture_id, home_id, state, created_at, updated_at)
        VALUES (?, ?, 'open', ?, ?)
        ON CONFLICT(capture_id) DO NOTHING
      `).run(captureId, homeId, now, now);
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
    const resume = this.resume(captureId);
    if (resume.homeId !== homeId) {
      throw new Error('capture_id is already associated with a different home.');
    }
    if (resume.state === 'cancelled') {
      throw new Error(`Capture is already ${resume.state}.`);
    }
    return resume;
  }

  acceptChunk(input: {
    readonly captureId: string;
    readonly frameId: string;
    readonly frameSequence: number;
    readonly chunkIndex: number;
    readonly chunkCount?: number;
    readonly sha256: string;
    readonly data: Uint8Array;
  }, now = Date.now()): ChunkAcknowledgement {
    const captureId = safeIdentifier(input.captureId, 'capture_id');
    const frameId = safeIdentifier(input.frameId, 'frame_id');
    this.prune(now);
    if (!Number.isSafeInteger(input.frameSequence) || input.frameSequence < 0) {
      throw new Error('frame sequence must be a non-negative integer.');
    }
    if (
      !Number.isSafeInteger(input.chunkIndex) ||
      input.chunkIndex < 0 ||
      (
        input.chunkCount !== undefined &&
        (
          !Number.isSafeInteger(input.chunkCount) ||
          input.chunkCount < 1 ||
          input.chunkIndex >= input.chunkCount
        )
      )
    ) {
      throw new Error('Chunk index/count are invalid.');
    }
    if (!/^[a-f0-9]{64}$/iu.test(input.sha256)) {
      throw new Error('Chunk SHA-256 is invalid.');
    }
    const actualHash = createHash('sha256').update(input.data).digest('hex');
    if (actualHash !== input.sha256.toLowerCase()) {
      throw new Error(`Chunk hash mismatch (expected ${input.sha256}, got ${actualHash}).`);
    }
    const path = this.#chunkPath(captureId, frameId, input.chunkIndex);
    let wroteChunk = false;
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const session = this.#database.prepare(
        'SELECT state FROM capture_sessions WHERE capture_id=?',
      ).get(captureId);
      if (!session) throw new Error('Unknown capture_id.');
      if (valueText(session.state) !== 'open') {
        throw new Error(
          `Capture is ${valueText(session.state)} and cannot accept frames.`,
        );
      }

      const existing = this.#database.prepare(`
        SELECT sha256 FROM capture_chunks
        WHERE capture_id=? AND frame_id=? AND chunk_index=?
      `).get(captureId, frameId, input.chunkIndex);
      if (existing) {
        if (valueText(existing.sha256) !== actualHash) {
          throw new Error(
            'A different chunk was already acknowledged at this index.',
          );
        }
        const acknowledgement = {
          captureId,
          frameId,
          frameSequence: input.frameSequence,
          chunkIndex: input.chunkIndex,
          sha256: actualHash,
          duplicate: true,
          frameComplete: this.#frameComplete(captureId, frameId),
        };
        this.#database.exec('COMMIT');
        return acknowledgement;
      }

      const captureUsage = this.#database.prepare(`
        SELECT COALESCE(SUM(size), 0) AS bytes
        FROM capture_chunks WHERE capture_id=?
      `).get(captureId);
      const totalUsage = this.#database.prepare(`
        SELECT COALESCE(SUM(size), 0) AS bytes FROM capture_chunks
      `).get();
      const captureBytes = Number(captureUsage?.bytes ?? 0);
      const totalBytes = Number(totalUsage?.bytes ?? 0);
      if (captureBytes + input.data.byteLength > this.#options.maxCaptureBytes) {
        throw new Error(
          `Capture byte quota exceeded (${this.#options.maxCaptureBytes}).`,
        );
      }
      if (totalBytes + input.data.byteLength > this.#options.maxTotalBytes) {
        throw new Error(
          `Capture spool total byte quota exceeded (${this.#options.maxTotalBytes}).`,
        );
      }

      mkdirSync(dirname(path), {recursive: true, mode: 0o700});
      writeFileSync(path, input.data, {mode: 0o600});
      wroteChunk = true;
      this.#database.prepare(`
        INSERT INTO capture_frames(capture_id, frame_id, frame_sequence, chunk_count)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(capture_id, frame_id) DO NOTHING
      `).run(captureId, frameId, input.frameSequence, input.chunkCount ?? 0);
      const frame = this.#database.prepare(`
        SELECT frame_sequence, chunk_count FROM capture_frames
        WHERE capture_id=? AND frame_id=?
      `).get(captureId, frameId);
      if (
        Number(frame?.frame_sequence) !== input.frameSequence ||
        (
          input.chunkCount !== undefined &&
          Number(frame?.chunk_count) !== input.chunkCount
        )
      ) {
        throw new Error('Frame metadata conflicts with a prior upload.');
      }
      this.#database.prepare(`
        INSERT INTO capture_chunks(capture_id, frame_id, chunk_index, sha256, size, path)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(captureId, frameId, input.chunkIndex, actualHash, input.data.length, path);
      this.#database.prepare(
        'UPDATE capture_sessions SET updated_at=? WHERE capture_id=?',
      ).run(now, captureId);
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      if (wroteChunk) rmSync(path, {force: true});
      throw error;
    }
    return {
      captureId,
      frameId,
      frameSequence: input.frameSequence,
      chunkIndex: input.chunkIndex,
      sha256: actualHash,
      duplicate: false,
      frameComplete: this.#frameComplete(captureId, frameId),
    };
  }

  finish(captureId: string, now = Date.now()): CaptureResume {
    const resume = this.resume(captureId);
    if (resume.state === 'cancelled') throw new Error('Cancelled capture cannot be finished.');
    const incomplete = this.#database.prepare(`
      SELECT COUNT(*) AS count
      FROM capture_frames f
      WHERE f.capture_id=?
        AND f.chunk_count != (
          SELECT COUNT(*) FROM capture_chunks c
          WHERE c.capture_id=f.capture_id AND c.frame_id=f.frame_id
        )
    `).get(captureId);
    if (Number(incomplete?.count ?? 0) !== 0) {
      throw new Error('Capture has incomplete frames.');
    }
    this.#database.prepare(`
      UPDATE capture_sessions SET state='complete', updated_at=?
      WHERE capture_id=? AND state IN ('open', 'finishing', 'complete')
    `).run(now, captureId);
    return this.resume(captureId);
  }

  completeFrame(input: {
    readonly captureId: string;
    readonly frameId: string;
    readonly frameSequence: number;
    readonly chunkSha256: readonly string[];
    readonly metadata?: Readonly<Record<string, unknown>>;
  }, now = Date.now()): {
    readonly captureId: string;
    readonly frameId: string;
    readonly frameSequence: number;
    readonly accepted: true;
    readonly chunkSha256: readonly string[];
  } {
    const captureId = safeIdentifier(input.captureId, 'capture_id');
    const frameId = safeIdentifier(input.frameId, 'frame_id');
    const metadata = captureMetadata(input.metadata ?? {});
    if (input.chunkSha256.length === 0) {
      throw new Error('Frame completion requires at least one exact chunk hash.');
    }
    if (input.chunkSha256.some((hash) => !/^[a-f0-9]{64}$/iu.test(hash))) {
      throw new Error('Frame completion contains an invalid chunk hash.');
    }
    const frame = this.#database.prepare(`
      SELECT frame_sequence, chunk_count FROM capture_frames
      WHERE capture_id=? AND frame_id=?
    `).get(captureId, frameId);
    if (!frame || Number(frame.frame_sequence) !== input.frameSequence) {
      throw new Error('Frame sequence does not match the uploaded chunks.');
    }
    const priorCount = Number(frame.chunk_count);
    if (priorCount !== 0 && priorCount !== input.chunkSha256.length) {
      throw new Error('Frame chunk count conflicts with the uploaded frame metadata.');
    }
    const chunks = this.#database.prepare(`
      SELECT chunk_index, sha256 FROM capture_chunks
      WHERE capture_id=? AND frame_id=? ORDER BY chunk_index
    `).all(captureId, frameId);
    if (chunks.length !== input.chunkSha256.length) {
      throw new Error('Frame completion is missing one or more chunks.');
    }
    for (let index = 0; index < chunks.length; index += 1) {
      const row = chunks[index];
      if (
        Number(row?.chunk_index) !== index ||
        valueText(row?.sha256).toLowerCase() !== input.chunkSha256[index]?.toLowerCase()
      ) {
        throw new Error('Frame completion hash list does not exactly match uploaded chunks.');
      }
    }
    this.#database.prepare(`
      UPDATE capture_frames SET chunk_count=?, metadata=?
      WHERE capture_id=? AND frame_id=?
    `).run(
      input.chunkSha256.length,
      JSON.stringify(metadata),
      captureId,
      frameId,
    );
    this.#database.prepare(`
      UPDATE capture_sessions SET updated_at=? WHERE capture_id=?
    `).run(now, captureId);
    return {
      captureId,
      frameId,
      frameSequence: input.frameSequence,
      accepted: true,
      chunkSha256: input.chunkSha256.map((hash) => hash.toLowerCase()),
    };
  }

  cancel(captureId: string, now = Date.now()): CaptureResume {
    let staged:
      | {readonly original: string; readonly staged?: string}
      | undefined;
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.resume(captureId);
      if (prior.state === 'complete') {
        throw new Error('Completed capture cannot be cancelled.');
      }
      staged = this.#stageCaptureDirectory(captureId, 'cancelled', now);
      this.#database.prepare(`
        DELETE FROM capture_chunks WHERE capture_id=?
      `).run(captureId);
      this.#database.prepare(`
        DELETE FROM capture_frames WHERE capture_id=?
      `).run(captureId);
      this.#database.prepare(`
        UPDATE capture_sessions SET state='cancelled', updated_at=?
        WHERE capture_id=?
      `).run(now, captureId);
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      if (staged) this.#restoreStagedDirectory(staged);
      throw error;
    }
    if (staged) this.#deleteStagedDirectory(staged);
    return this.resume(captureId);
  }

  prune(now = Date.now()): number {
    const cutoff = now - this.#options.retentionMs;
    this.#database.prepare('DELETE FROM capture_receipts WHERE completed_at < ?').run(cutoff);
    const expired = this.#database.prepare(`
      SELECT capture_id FROM capture_sessions
      WHERE updated_at < ? ORDER BY updated_at, capture_id
    `).all(cutoff);
    let removed = 0;
    for (const row of expired) {
      const captureId = safeIdentifier(valueText(row.capture_id), 'capture_id');
      let staged:
        | {readonly original: string; readonly staged?: string}
        | undefined;
      this.#database.exec('BEGIN IMMEDIATE');
      try {
        const current = this.#database.prepare(`
          SELECT updated_at FROM capture_sessions WHERE capture_id=?
        `).get(captureId);
        if (!current || Number(current.updated_at) >= cutoff) {
          this.#database.exec('COMMIT');
          continue;
        }
        staged = this.#stageCaptureDirectory(captureId, 'expired', now);
        const result = this.#database.prepare(
          'DELETE FROM capture_sessions WHERE capture_id=? AND updated_at < ?',
        ).run(captureId, cutoff);
        this.#database.exec('COMMIT');
        if (Number(result.changes) === 1) removed += 1;
        else if (staged) this.#restoreStagedDirectory(staged);
      } catch (error) {
        this.#database.exec('ROLLBACK');
        if (staged) this.#restoreStagedDirectory(staged);
        throw error;
      }
      if (staged && !existsSync(this.#captureDirectory(captureId))) {
        this.#deleteStagedDirectory(staged);
      }
    }
    return removed;
  }

  resume(captureId: string): CaptureResume {
    safeIdentifier(captureId, 'capture_id');
    const session = this.#database.prepare(`
      SELECT home_id, state FROM capture_sessions WHERE capture_id=?
    `).get(captureId);
    if (!session) throw new Error('Unknown capture_id.');
    const rows = this.#database.prepare(`
      SELECT f.frame_id, f.frame_sequence, c.chunk_index
      FROM capture_frames f
      LEFT JOIN capture_chunks c
        ON c.capture_id=f.capture_id AND c.frame_id=f.frame_id
      WHERE f.capture_id=?
      ORDER BY f.frame_sequence, c.chunk_index
    `).all(captureId);
    const frames = new Map<
      string,
      {frameId: string; frameSequence: number; chunkIndexes: number[]}
    >();
    for (const row of rows) {
      const frameId = valueText(row.frame_id);
      const value = frames.get(frameId) ?? {
        frameId,
        frameSequence: Number(row.frame_sequence),
        chunkIndexes: [],
      };
      if (row.chunk_index !== null && row.chunk_index !== undefined) {
        value.chunkIndexes.push(Number(row.chunk_index));
      }
      frames.set(frameId, value);
    }
    return {
      captureId,
      homeId: valueText(session.home_id),
      state: valueText(session.state) as CaptureState,
      acknowledged: [...frames.values()],
    };
  }

  readFrame(captureId: string, frameId: string): Buffer {
    const rows = this.#database.prepare(`
      SELECT path FROM capture_chunks
      WHERE capture_id=? AND frame_id=?
      ORDER BY chunk_index
    `).all(captureId, frameId);
    if (rows.length === 0 || !this.#frameComplete(captureId, frameId)) {
      throw new Error('Frame is not complete.');
    }
    return Buffer.concat(rows.map((row) => readFileSync(valueText(row.path))));
  }

  completedFrames(captureId: string): CompletedCaptureFrame[] {
    const resume = this.resume(captureId);
    if (resume.state !== 'complete') {
      throw new Error('Capture frames are available only after finish.');
    }
    return this.#database.prepare(`
      SELECT frame_id, frame_sequence, metadata
      FROM capture_frames
      WHERE capture_id=?
      ORDER BY frame_sequence, frame_id
    `).all(captureId).map((row) => ({
      frameId: valueText(row.frame_id),
      frameSequence: Number(row.frame_sequence),
      metadata: captureMetadata(
        JSON.parse(valueText(row.metadata)) as unknown,
      ),
    }));
  }

  purgeCompleted(captureId: string, now = Date.now()): void {
    const resume = this.resume(captureId);
    if (resume.state !== 'complete' && resume.state !== 'cancelled') {
      throw new Error('Only a finished capture may be purged.');
    }
    const staged = this.#stageCaptureDirectory(captureId, 'expired', now);
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      // Persist proof of completion in the same transaction that removes
      // the last frame records. A lost HTTP response must not rerun the pass.
      if (resume.state === 'complete') {
        this.#database.prepare(`
          INSERT INTO capture_receipts(capture_id, home_id, final_sequence, completed_at)
          VALUES (?, ?, ?, ?)
        `).run(captureId, resume.homeId, resume.acknowledged.length, now);
      }
      this.#database.prepare(
        'DELETE FROM capture_sessions WHERE capture_id=?',
      ).run(captureId);
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      this.#restoreStagedDirectory(staged);
      throw error;
    }
    this.#deleteStagedDirectory(staged);
  }

  #frameComplete(captureId: string, frameId: string): boolean {
    const row = this.#database.prepare(`
      SELECT f.chunk_count AS expected, COUNT(c.chunk_index) AS actual
      FROM capture_frames f
      LEFT JOIN capture_chunks c
        ON c.capture_id=f.capture_id AND c.frame_id=f.frame_id
      WHERE f.capture_id=? AND f.frame_id=?
      GROUP BY f.chunk_count
    `).get(captureId, frameId);
    if (!row) return false;
    return Number(row.expected) === Number(row.actual);
  }

  #chunkPath(captureId: string, frameId: string, chunkIndex: number): string {
    const path = resolve(
      this.#directory,
      captureId,
      frameId,
      `${chunkIndex.toString().padStart(6, '0')}.chunk`,
    );
    if (!path.startsWith(`${this.#directory}\\`) && !path.startsWith(`${this.#directory}/`)) {
      throw new Error('Capture path escaped the spool directory.');
    }
    return path;
  }

  #captureDirectory(captureId: string): string {
    const path = resolve(this.#directory, safeIdentifier(captureId, 'capture_id'));
    if (!path.startsWith(`${this.#directory}\\`) && !path.startsWith(`${this.#directory}/`)) {
      throw new Error('Capture path escaped the spool directory.');
    }
    return path;
  }

  #stageCaptureDirectory(
    captureId: string,
    reason: 'cancelled' | 'expired',
    now: number,
  ): {readonly original: string; readonly staged?: string} {
    const original = this.#captureDirectory(captureId);
    if (!existsSync(original)) return {original};
    const staged = `${original}.${reason}-${process.pid}-${now}`;
    rmSync(staged, {recursive: true, force: true});
    renameSync(original, staged);
    return {original, staged};
  }

  #restoreStagedDirectory(value: {
    readonly original: string;
    readonly staged?: string;
  }): void {
    if (value.staged && existsSync(value.staged) && !existsSync(value.original)) {
      renameSync(value.staged, value.original);
    }
  }

  #deleteStagedDirectory(value: {readonly staged?: string}): void {
    if (value.staged) rmSync(value.staged, {recursive: true, force: true});
  }
}

function positiveLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return value;
}

function captureMetadata(
  value: unknown,
): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Capture frame metadata must be an object.');
  }
  const metadata = value as Record<string, unknown>;
  if (
    Object.keys(metadata).some((key) =>
      /password|credential|authorization|bearer|token|secret|camera_url|rtsp/iu
        .test(key),
    )
  ) {
    throw new Error('Capture frame metadata contains a forbidden secret field.');
  }
  const serialized = JSON.stringify(metadata);
  if (Buffer.byteLength(serialized, 'utf8') > 64 * 1024) {
    throw new Error('Capture frame metadata exceeds 64 KiB.');
  }
  return JSON.parse(serialized) as Readonly<Record<string, unknown>>;
}
