import {createHash} from 'node:crypto';
import {constants as bufferConstants} from 'node:buffer';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';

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
// Chunk uploads arrive in bursts. Scan for other expired captures at most this often.
const UPLOAD_PRUNE_INTERVAL_MS = 5000;

export interface ChunkAcknowledgement {
  readonly captureId: string;
  readonly frameId: string;
  readonly frameSequence: number;
  readonly chunkIndex: number;
  readonly sha256: string;
  readonly duplicate: boolean;
  readonly frameComplete: boolean;
}

export interface CaptureSession {
  readonly captureId: string;
  readonly homeId: string;
  readonly state: CaptureState;
}

export interface CaptureResume extends CaptureSession {
  readonly acknowledged: ReadonlyArray<{
    readonly frameId: string;
    readonly frameSequence: number;
    readonly chunkIndexes: readonly number[];
  }>;
}

export interface CaptureCheckpoint extends CaptureSession {
  /** Number of contiguous, hash- and metadata-finalized frames from zero. */
  readonly nextSequence: number;
  readonly frameCount: number;
}

export interface CompletedCaptureFrame {
  readonly frameId: string;
  readonly frameSequence: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

function safeIdentifier(value: string, label: string): string {
  if (!/^[a-zA-Z0-9._-]{1,128}$/u.test(value) || value === '.' || value === '..') {
    throw new Error(`${label} contains unsupported characters.`);
  }
  return value;
}

function valueText(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

/** Pruning expired captures may clear this rejection, so a throttled upload retries once. */
class RetentionBoundError extends Error {}

function prepareUploadStatements(db: DatabaseSync) {
  return {
    session: db.prepare('SELECT home_id, state, updated_at FROM capture_sessions WHERE capture_id=?'),
    touch: db.prepare('UPDATE capture_sessions SET updated_at=? WHERE capture_id=?'),
    expired: db.prepare(`
      SELECT capture_id FROM capture_sessions
      WHERE updated_at < ? ORDER BY updated_at, capture_id
    `),
    captureUsage: db.prepare('SELECT byte_count AS bytes FROM capture_sessions WHERE capture_id=?'),
    totalUsage: db.prepare('SELECT COALESCE(SUM(byte_count), 0) AS bytes FROM capture_sessions'),
    existingChunk: db.prepare(`
      SELECT c.sha256, f.frame_sequence, f.chunk_count
      FROM capture_chunks c JOIN capture_frames f
        ON c.capture_id=f.capture_id AND c.frame_id=f.frame_id
      WHERE c.capture_id=? AND c.frame_id=? AND c.chunk_index=?
    `),
    frame: db.prepare(`
      SELECT frame_sequence, chunk_count, metadata, metadata_finalized FROM capture_frames
      WHERE capture_id=? AND frame_id=?
    `),
    frameAlias: db.prepare(`
      SELECT frame_id FROM capture_frames
      WHERE capture_id=? AND frame_id=? COLLATE NOCASE
    `),
    insertFrame: db.prepare(`
      INSERT INTO capture_frames(capture_id, frame_id, frame_sequence, chunk_count)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(capture_id, frame_id) DO NOTHING
    `),
    insertChunk: db.prepare(`
      INSERT INTO capture_chunks(capture_id, frame_id, chunk_index, sha256, size, path)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    chunkHashes: db.prepare(`
      SELECT chunk_index, sha256 FROM capture_chunks
      WHERE capture_id=? AND frame_id=? ORDER BY chunk_index
    `),
    finalizeFrame: db.prepare(`
      UPDATE capture_frames SET chunk_count=?, metadata=?, metadata_finalized=1
      WHERE capture_id=? AND frame_id=?
    `),
    frameComplete: db.prepare(`
      SELECT f.chunk_count AS expected, COUNT(c.chunk_index) AS actual
      FROM capture_frames f
      LEFT JOIN capture_chunks c
        ON c.capture_id=f.capture_id AND c.frame_id=f.frame_id
      WHERE f.capture_id=? AND f.frame_id=?
      GROUP BY f.chunk_count
    `),
  };
}

export class CaptureSpool {
  // The edge runtime owns one spool instance. These are process-local reader
  // lifetimes, not distributed locks or persistent recovery state.
  readonly #retained = new Map<string, number>();
  readonly #database: DatabaseSync;
  readonly #uploads;
  #lastPruneAt: number | undefined;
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
    try {
      this.#initialize();
      this.#uploads = prepareUploadStatements(this.#database);
      this.#initializeDirectoryIdentities();
      this.#recoverLegacyCleanup();
      const pending = this.#database.prepare('SELECT capture_id FROM capture_cleanup').all();
      for (const row of pending) this.#completeCleanup(valueText(row.capture_id));
      this.#removeUnindexedChunks();
    } catch (error) {
      this.#database.close();
      throw error;
    }
  }

  #initialize(): void {
    // Uploaded chunks and frame receipts survive a process crash without a
    // disk sync each. Sealing and cleanup use #durable() against power loss.
    this.#database.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS capture_sessions (
        capture_id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS capture_frames (
        capture_id TEXT NOT NULL REFERENCES capture_sessions(capture_id) ON DELETE CASCADE,
        frame_id TEXT NOT NULL,
        frame_sequence INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        metadata_finalized INTEGER NOT NULL DEFAULT 0,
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
      CREATE TABLE IF NOT EXISTS capture_cleanup (
        capture_id TEXT PRIMARY KEY REFERENCES capture_sessions(capture_id) ON DELETE CASCADE,
        remove_session INTEGER NOT NULL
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
    if (!frameColumns.some((column) => valueText(column.name) === 'metadata_finalized')) {
      this.#database.exec('BEGIN IMMEDIATE');
      try {
        // Legacy complete-count frames may already have been acknowledged.
        // Freeze their existing metadata conservatively, including empty objects.
        this.#database.exec(`
          ALTER TABLE capture_frames ADD COLUMN metadata_finalized INTEGER NOT NULL DEFAULT 0;
          UPDATE capture_frames SET metadata_finalized=1
          WHERE chunk_count > 0 AND chunk_count=(
            SELECT COUNT(*) FROM capture_chunks c
            WHERE c.capture_id=capture_frames.capture_id AND c.frame_id=capture_frames.frame_id
          );
          COMMIT;
        `);
      } catch (error) {
        this.#database.exec('ROLLBACK');
        throw error;
      }
    }
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const sessionColumns = this.#database.prepare('PRAGMA table_info(capture_sessions)').all();
      if (!sessionColumns.some((column) => valueText(column.name) === 'byte_count')) {
        this.#database.exec(`
          ALTER TABLE capture_sessions ADD COLUMN byte_count INTEGER NOT NULL DEFAULT 0;
          UPDATE capture_sessions SET byte_count=(
            SELECT COALESCE(SUM(size), 0) FROM capture_chunks
            WHERE capture_chunks.capture_id=capture_sessions.capture_id
          );
        `);
      }
      // Charge immutable chunks in their own transaction, including rollback and
      // cascading cleanup. Aggregate admission then scans only bounded sessions.
      this.#database.exec(`
        CREATE TRIGGER IF NOT EXISTS capture_chunk_insert_usage
        AFTER INSERT ON capture_chunks BEGIN
          UPDATE capture_sessions SET byte_count=byte_count+NEW.size
          WHERE capture_id=NEW.capture_id;
        END;
        CREATE TRIGGER IF NOT EXISTS capture_chunk_delete_usage
        AFTER DELETE ON capture_chunks BEGIN
          UPDATE capture_sessions SET byte_count=byte_count-OLD.size
          WHERE capture_id=OLD.capture_id;
        END;
        COMMIT;
      `);
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.#database.close();
  }

  /** Commit the operation and every earlier upload to disk before returning. */
  #durable<T>(operation: () => T): T {
    this.#database.exec('PRAGMA synchronous=FULL');
    try {
      return operation();
    } finally {
      this.#database.exec('PRAGMA synchronous=NORMAL');
    }
  }

  #initializeDirectoryIdentities(): void {
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      // Validate before recovery can remove files. Ambiguous legacy spools
      // require operator repair; never merge or rename acknowledged payloads.
      this.#database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS capture_directory_identity
          ON capture_sessions(capture_id COLLATE NOCASE);
        CREATE UNIQUE INDEX IF NOT EXISTS capture_frame_directory_identity
          ON capture_frames(capture_id, frame_id COLLATE NOCASE);
        COMMIT;
      `);
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw new Error('Capture spool contains conflicting directory identities; preserve it for repair.', {cause: error});
    }
  }

  start(captureId: string, homeId: string, now = Date.now()): CaptureResume {
    this.open(captureId, homeId, now);
    return this.resume(captureId);
  }

  /** Named uploads use this path without materializing every ACK on reconnect. */
  open(captureId: string, homeId: string, now = Date.now()): void {
    safeIdentifier(captureId, 'capture_id');
    safeIdentifier(homeId, 'home_id');
    if (this.#retained.has(captureId) && !this.#database.prepare(
      'SELECT 1 FROM capture_sessions WHERE capture_id=?',
    ).get(captureId)) {
      throw new Error('Capture ID is still in use by a reader.');
    }
    this.prune(now);
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.#database.prepare(
        'SELECT capture_id, home_id FROM capture_sessions WHERE capture_id=? COLLATE NOCASE',
      ).get(captureId);
      if (existing && existing.capture_id !== captureId) {
        throw new Error('Capture directory name conflicts with an existing capture.');
      }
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
    const resume = this.session(captureId);
    if (resume.homeId !== homeId) {
      throw new Error('capture_id is already associated with a different home.');
    }
    if (resume.state === 'cancelled' || resume.state === 'complete') {
      throw new Error(`Capture is already ${resume.state}.`);
    }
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
    if (input.data.byteLength === 0) throw new Error('Capture chunks must not be empty.');
    const last = this.#lastPruneAt;
    const throttled = last !== undefined && now >= last && now - last < UPLOAD_PRUNE_INTERVAL_MS;
    if (!throttled) this.prune(now);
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
    const chunk = {...input, captureId, frameId, sha256: actualHash};
    try {
      return this.#storeChunk(chunk, now);
    } catch (error) {
      if (!throttled || !(error instanceof RetentionBoundError)) throw error;
      this.prune(now);
      return this.#storeChunk(chunk, now);
    }
  }

  #storeChunk(input: {
    readonly captureId: string;
    readonly frameId: string;
    readonly frameSequence: number;
    readonly chunkIndex: number;
    readonly chunkCount?: number;
    readonly sha256: string;
    readonly data: Uint8Array;
  }, now: number): ChunkAcknowledgement {
    const {captureId, frameId, sha256: actualHash} = input;
    const path = this.#chunkPath(captureId, frameId, input.chunkIndex);
    let wroteChunk = false;
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const session = this.#uploads.session.get(captureId);
      if (!session) throw new Error('Unknown capture_id.');
      if (Number(session.updated_at) < now - this.#options.retentionMs && !this.#retained.has(captureId)) {
        throw new RetentionBoundError('Capture has expired.');
      }
      if (valueText(session.state) !== 'open') {
        throw new Error(
          `Capture is ${valueText(session.state)} and cannot accept frames.`,
        );
      }

      const existing = this.#uploads.existingChunk.get(captureId, frameId, input.chunkIndex);
      if (existing) {
        if (
          Number(existing.frame_sequence) !== input.frameSequence ||
          (input.chunkCount !== undefined &&
            Number(existing.chunk_count) !== input.chunkCount)
        ) {
          throw new Error('Frame metadata conflicts with a prior upload.');
        }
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

      const finalized = this.#uploads.frame.get(captureId, frameId);
      if (Number(finalized?.metadata_finalized) === 1) {
        throw new Error('Acknowledged frames cannot accept additional chunks.');
      }

      const captureUsage = this.#uploads.captureUsage.get(captureId);
      const totalUsage = this.#uploads.totalUsage.get();
      const captureBytes = Number(captureUsage?.bytes ?? 0);
      const totalBytes = Number(totalUsage?.bytes ?? 0);
      if (captureBytes + input.data.byteLength > this.#options.maxCaptureBytes) {
        throw new Error(
          `Capture byte quota exceeded (${this.#options.maxCaptureBytes}).`,
        );
      }
      if (totalBytes + input.data.byteLength > this.#options.maxTotalBytes) {
        throw new RetentionBoundError(
          `Capture spool total byte quota exceeded (${this.#options.maxTotalBytes}).`,
        );
      }

      // Reserve the directory identity before touching the filesystem: a
      // constraint failure after writing could overwrite an acknowledged file.
      const alias = this.#uploads.frameAlias.get(captureId, frameId);
      if (alias && alias.frame_id !== frameId) {
        throw new Error('Frame directory name conflicts with an existing frame.');
      }
      this.#uploads.insertFrame.run(captureId, frameId, input.frameSequence, input.chunkCount ?? 0);
      const frame = this.#uploads.frame.get(captureId, frameId);
      if (
        Number(frame?.frame_sequence) !== input.frameSequence ||
        (
          input.chunkCount !== undefined &&
          Number(frame?.chunk_count) !== input.chunkCount
        )
      ) {
        throw new Error('Frame metadata conflicts with a prior upload.');
      }
      mkdirSync(dirname(path), {recursive: true, mode: 0o700});
      wroteChunk = true;
      writeFileSync(path, input.data, {mode: 0o600});
      this.#uploads.insertChunk.run(captureId, frameId, input.chunkIndex, actualHash, input.data.length, path);
      this.#uploads.touch.run(now, captureId);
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

  checkpoint(captureId: string): CaptureCheckpoint {
    const session = this.session(captureId);
    if (session.state === 'cancelled') return {...session, nextSequence: 0, frameCount: 0};
    // A partial frame and a hole both stop the contiguous prefix. This query
    // only runs on session recovery and finish, never for each chunk or ACK.
    const row = this.#database.prepare(`
      SELECT COUNT(*) AS total, COALESCE(MIN(CASE
        WHEN frame_sequence <> position OR metadata_finalized <> 1 THEN position
        END), COUNT(*)) AS prefix
      FROM (
        SELECT frame_sequence, metadata_finalized,
          ROW_NUMBER() OVER (ORDER BY frame_sequence) - 1 AS position
        FROM capture_frames WHERE capture_id=?
      )
    `).get(captureId);
    return {...session, nextSequence: Number(row?.prefix), frameCount: Number(row?.total)};
  }

  /** Phone sequences always start at zero. A missing tail or prefix cannot seal. */
  finishUpload(captureId: string, finalSequence: number, now = Date.now()): CaptureCheckpoint | undefined {
    const checkpoint = this.checkpoint(captureId);
    if (checkpoint.state === 'cancelled' ||
        !Number.isSafeInteger(finalSequence) || finalSequence < 1 ||
        checkpoint.nextSequence !== finalSequence || checkpoint.frameCount !== finalSequence) {
      return undefined;
    }
    this.#seal(captureId, now);
    return {...checkpoint, state: 'complete'};
  }

  // Legacy local imports can use absolute sequence numbers and predeclare
  // chunk counts. Network uploads are sealed through finishUpload instead.
  finish(captureId: string, now = Date.now()): CaptureResume {
    this.#seal(captureId, now);
    return this.resume(captureId);
  }

  #seal(captureId: string, now: number): void {
    const session = this.session(captureId);
    if (session.state === 'cancelled') throw new Error('Cancelled capture cannot be finished.');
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
    // A sealed pass is consumed by reconstruction. Sync its frames with the seal.
    this.#durable(() => this.#database.prepare(`
      UPDATE capture_sessions SET state='complete', updated_at=?
      WHERE capture_id=? AND state IN ('open', 'finishing', 'complete')
    `).run(now, captureId));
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
    // One write transaction covers the checks and both updates.
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      this.#finalizeFrame({...input, captureId, frameId, metadata}, now);
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
    return {
      captureId,
      frameId,
      frameSequence: input.frameSequence,
      accepted: true,
      chunkSha256: input.chunkSha256.map((hash) => hash.toLowerCase()),
    };
  }

  #finalizeFrame(input: {
    readonly captureId: string;
    readonly frameId: string;
    readonly frameSequence: number;
    readonly chunkSha256: readonly string[];
    readonly metadata: Readonly<Record<string, unknown>>;
  }, now: number): void {
    const {captureId, frameId, metadata} = input;
    const {state} = this.session(captureId);
    if (state === 'cancelled') {
      throw new Error('Cancelled captures cannot acknowledge frames.');
    }
    if (input.chunkSha256.length === 0) {
      throw new Error('Frame completion requires at least one exact chunk hash.');
    }
    if (input.chunkSha256.some((hash) => !/^[a-f0-9]{64}$/iu.test(hash))) {
      throw new Error('Frame completion contains an invalid chunk hash.');
    }
    const frame = this.#uploads.frame.get(captureId, frameId);
    if (!frame || Number(frame.frame_sequence) !== input.frameSequence) {
      throw new Error('Frame sequence does not match the uploaded chunks.');
    }
    const priorCount = Number(frame.chunk_count);
    if (priorCount !== 0 && priorCount !== input.chunkSha256.length) {
      throw new Error('Frame chunk count conflicts with the uploaded frame metadata.');
    }
    const chunks = this.#uploads.chunkHashes.all(captureId, frameId);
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
    if (Number(frame.metadata_finalized) === 1) {
      if (!isDeepStrictEqual(JSON.parse(valueText(frame.metadata)), metadata)) {
        throw new Error('Frame completion metadata conflicts with the acknowledged frame.');
      }
    } else if (state !== 'open') {
      throw new Error('Finished captures cannot accept new frame metadata.');
    }
    this.#uploads.finalizeFrame.run(
      input.chunkSha256.length,
      JSON.stringify(metadata),
      captureId,
      frameId,
    );
    this.#uploads.touch.run(now, captureId);
  }

  cancel(captureId: string, now = Date.now()): CaptureResume {
    this.#queueCleanup(captureId, 'cancel', now);
    this.#completeCleanup(captureId);
    return this.resume(captureId);
  }

  /** Protect an active reader from automatic retention, including queued work. */
  retain(captureId: string, homeId: string): () => void {
    if (this.session(captureId).homeId !== homeId) {
      throw new Error('Mapping capture belongs to another home.');
    }
    this.#retained.set(captureId, (this.#retained.get(captureId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.#retained.get(captureId) ?? 0;
      if (count <= 1) this.#retained.delete(captureId);
      else this.#retained.set(captureId, count - 1);
    };
  }

  prune(now = Date.now()): number {
    const cutoff = now - this.#options.retentionMs;
    const expired = this.#uploads.expired.all(cutoff);
    let removed = 0;
    for (const row of expired) {
      const captureId = safeIdentifier(valueText(row.capture_id), 'capture_id');
      if (this.#retained.has(captureId)) continue;
      if (this.#queueCleanup(captureId, 'expired', now)) {
        this.#completeCleanup(captureId);
        removed += 1;
      }
    }
    this.#lastPruneAt = now;
    return removed;
  }

  session(captureId: string): CaptureSession {
    const session = this.findSession(captureId);
    if (!session) throw new Error('Unknown capture_id.');
    return session;
  }

  findSession(captureId: string): CaptureSession | undefined {
    safeIdentifier(captureId, 'capture_id');
    const session = this.#uploads.session.get(captureId);
    if (!session) return undefined;
    return {
      captureId,
      homeId: valueText(session.home_id),
      state: valueText(session.state) as CaptureState,
    };
  }

  resume(captureId: string): CaptureResume {
    const session = this.session(captureId);
    if (session.state === 'cancelled') return {...session, acknowledged: []};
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
      ...session,
      acknowledged: [...frames.values()],
    };
  }

  readFrame(captureId: string, frameId: string): Buffer {
    const session = this.#database.prepare(
      'SELECT state FROM capture_sessions WHERE capture_id=?',
    ).get(captureId);
    if (!session || session.state === 'cancelled') throw new Error('Frame is not complete.');
    const rows = this.#database.prepare(`
      SELECT path, size, sha256 FROM capture_chunks
      WHERE capture_id=? AND frame_id=?
      ORDER BY chunk_index
    `).all(captureId, frameId);
    if (rows.length === 0 || !this.#frameComplete(captureId, frameId)) {
      throw new Error('Frame is not complete.');
    }
    let total = 0;
    for (const row of rows) {
      const size = Number(row.size);
      if (!Number.isSafeInteger(size) || size <= 0 ||
          !Number.isSafeInteger(total + size) || total + size > bufferConstants.MAX_LENGTH) {
        throw new Error('Capture frame byte count is invalid.');
      }
      total += size;
    }
    const payload = Buffer.allocUnsafe(total);
    let offset = 0;
    for (const row of rows) {
      const size = Number(row.size);
      const descriptor = openSync(valueText(row.path), 'r');
      try {
        if (fstatSync(descriptor).size !== size) {
          throw new Error('Capture chunk size does not match its acknowledged byte count.');
        }
        let read = 0;
        while (read < size) {
          const count = readSync(descriptor, payload, offset + read, size - read, read);
          if (count === 0) throw new Error('Capture chunk is truncated.');
          read += count;
        }
        if (fstatSync(descriptor).size !== size) {
          throw new Error('Capture chunk size changed while reading.');
        }
        const chunk = payload.subarray(offset, offset + size);
        if (createHash('sha256').update(chunk).digest('hex') !== row.sha256) {
          throw new Error('Capture chunk checksum does not match its acknowledgement.');
        }
        offset += size;
      } finally {
        closeSync(descriptor);
      }
    }
    return payload;
  }

  completedFrames(captureId: string): CompletedCaptureFrame[] {
    const session = this.session(captureId);
    if (session.state !== 'complete') {
      throw new Error('Capture frames are available only after finish.');
    }
    return this.#database.prepare(`
      SELECT frame_id, frame_sequence, metadata
      FROM capture_frames
      WHERE capture_id=?
      ORDER BY frame_sequence, frame_id
    `).all(captureId).map((row) => {
      const raw = valueText(row.metadata);
      return {
        frameId: valueText(row.frame_id),
        frameSequence: Number(row.frame_sequence),
        metadata: parseStoredCaptureMetadata(raw),
      };
    });
  }

  purgeCompleted(captureId: string, now = Date.now()): void {
    if (this.#queueCleanup(captureId, 'purge', now)) this.#completeCleanup(captureId);
  }

  #frameComplete(captureId: string, frameId: string): boolean {
    const row = this.#uploads.frameComplete.get(captureId, frameId);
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

  #queueCleanup(
    captureId: string,
    operation: 'cancel' | 'purge' | 'expired',
    now: number,
  ): boolean {
    safeIdentifier(captureId, 'capture_id');
    // Files are removed next. A power cut must not bring their rows back.
    return this.#durable(() => this.#recordCleanup(captureId, operation, now));
  }

  #recordCleanup(
    captureId: string,
    operation: 'cancel' | 'purge' | 'expired',
    now: number,
  ): boolean {
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const session = this.#database.prepare(
        'SELECT state, updated_at FROM capture_sessions WHERE capture_id=?',
      ).get(captureId);
      if (!session && operation === 'cancel') throw new Error('Unknown capture_id.');
      if (!session || (operation === 'expired' &&
          Number(session.updated_at) >= now - this.#options.retentionMs)) {
        this.#database.exec('COMMIT');
        return false;
      }
      if (operation === 'cancel' && session.state === 'complete') {
        throw new Error('Completed capture cannot be cancelled.');
      }
      if (operation === 'purge' && session.state !== 'complete' && session.state !== 'cancelled') {
        throw new Error('Only a finished capture may be purged.');
      }
      // Commit cancellation before touching payloads. Keep their rows and quota
      // charged until cleanup succeeds; the session reserves its directory name.
      this.#database.prepare(`
        UPDATE capture_sessions SET state='cancelled', updated_at=? WHERE capture_id=?
      `).run(now, captureId);
      this.#database.prepare(`
        INSERT INTO capture_cleanup(capture_id, remove_session) VALUES (?, ?)
        ON CONFLICT(capture_id) DO UPDATE SET
          remove_session=MAX(capture_cleanup.remove_session, excluded.remove_session)
      `).run(captureId, operation === 'cancel' ? 0 : 1);
      this.#database.exec('COMMIT');
      return true;
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  #completeCleanup(captureId: string): void {
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const pending = this.#database.prepare(
        'SELECT remove_session FROM capture_cleanup WHERE capture_id=?',
      ).get(captureId);
      if (pending) {
        // The write lock prevents another process reusing this capture ID while
        // files are removed. A crash/partial rm leaves the durable checkpoint.
        rmSync(this.#captureDirectory(captureId), {recursive: true, force: true});
        this.#database.prepare('DELETE FROM capture_frames WHERE capture_id=?').run(captureId);
        if (Number(pending.remove_session) === 1) {
          this.#database.prepare('DELETE FROM capture_sessions WHERE capture_id=?').run(captureId);
        } else {
          this.#database.prepare('DELETE FROM capture_cleanup WHERE capture_id=?').run(captureId);
        }
      }
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  #removeUnindexedChunks(): void {
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const liveIds = new Set(this.#database.prepare(
        'SELECT capture_id FROM capture_sessions',
      ).all().map((row) => valueText(row.capture_id)));
      // A process can exit after writing a chunk but before indexing it. Scan
      // only our canonical payload layout, once before admitting new uploads.
      for (const capture of readdirSync(this.#directory, {withFileTypes: true})) {
        if (!capture.isDirectory() || !liveIds.has(capture.name)) continue;
        const directory = this.#captureDirectory(capture.name);
        const indexed = new Set(this.#database.prepare(
          'SELECT path FROM capture_chunks WHERE capture_id=?',
        ).all(capture.name).map((row) => resolve(valueText(row.path))));
        for (const frame of readdirSync(directory, {withFileTypes: true})) {
          if (!frame.isDirectory() || !/^[a-zA-Z0-9._-]{1,128}$/u.test(frame.name)) continue;
          const frameDirectory = resolve(directory, frame.name);
          for (const file of readdirSync(frameDirectory, {withFileTypes: true})) {
            if (!file.isFile() || !/^\d{6,}\.chunk$/u.test(file.name)) continue;
            const index = Number(file.name.slice(0, -6));
            if (!Number.isSafeInteger(index) || index < 0 ||
                `${String(index).padStart(6, '0')}.chunk` !== file.name) continue;
            const path = resolve(frameDirectory, file.name);
            if (!indexed.has(path)) rmSync(path, {force: true});
          }
        }
      }
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  #recoverLegacyCleanup(): void {
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const sessions = this.#database.prepare('SELECT capture_id FROM capture_sessions').all();
      const liveIds = new Set(sessions.map((row) => valueText(row.capture_id)));
      const directories = readdirSync(this.#directory, {withFileTypes: true});
      for (const captureId of liveIds) {
        const original = this.#captureDirectory(captureId);
        if (existsSync(original) || !this.#database.prepare(
          'SELECT 1 FROM capture_chunks WHERE capture_id=? LIMIT 1',
        ).get(captureId)) continue;
        const candidates = directories.filter((entry) => {
          if (!entry.isDirectory() || liveIds.has(entry.name) || !entry.name.startsWith(`${captureId}.`)) return false;
          return /^(cancelled|expired)-\d+-\d+$/u.test(entry.name.slice(captureId.length + 1));
        });
        if (candidates.length > 1) throw new Error(`Capture ${captureId} has ambiguous legacy cleanup directories.`);
        const staged = candidates[0];
        if (staged) renameSync(resolve(this.#directory, staged.name), original);
      }
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }
}

function positiveLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return value;
}

function assertSafeMetadataObject(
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
  return metadata;
}

function parseStoredCaptureMetadata(raw: string): Readonly<Record<string, unknown>> {
  if (Buffer.byteLength(raw, 'utf8') > 64 * 1024) {
    throw new Error('Capture frame metadata exceeds 64 KiB.');
  }
  return assertSafeMetadataObject(JSON.parse(raw) as unknown);
}

function captureMetadata(
  value: unknown,
): Readonly<Record<string, unknown>> {
  const metadata = assertSafeMetadataObject(value);
  const serialized = JSON.stringify(metadata);
  if (Buffer.byteLength(serialized, 'utf8') > 64 * 1024) {
    throw new Error('Capture frame metadata exceeds 64 KiB.');
  }
  return JSON.parse(serialized) as Readonly<Record<string, unknown>>;
}
