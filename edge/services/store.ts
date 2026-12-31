import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {
  EdgeCamera,
  EdgeHome,
  EdgeLight,
  EdgeOccupancy,
  EdgeZone,
  OutboxEvent,
} from '../types.js';
import type {CameraCalibration} from './calibration.js';

const MAX_PENDING_WORLDS = 32;
const MAX_PENDING_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

export class WorldOutboxFullError extends Error {
  constructor() {
    super('World upload queue is full. Reconnect the coordinator and retry after pending uploads finish.');
    this.name = 'WorldOutboxFullError';
  }
}

export interface WorldCacheMaintenance {
  prune?(installed: ReadonlySet<string>, queued: ReadonlySet<string>): Promise<void>;
}

type SqlValue = string | number | bigint | null;

// Older runtime observations are recovered from the current persisted snapshot.
// Configuration events, command receipts and world commits retain their journals.
const runtimeOutboxWindow = 4096;
const runtimeOutboxPredicate =
  "kind IN ('camera_state', 'light_runtime', 'zone_runtime', 'section_occupancy')";

export interface StoredMobilePairing {
  readonly id: string;
  readonly homeId: string;
  readonly codeHash: string;
  readonly challenge: string;
  readonly endpoint: string;
  readonly devicePublicKey?: string;
  readonly expiresAt: number;
  readonly consumedAt?: number;
}

export interface StoredMobileSession {
  readonly id: string;
  readonly homeId: string;
  readonly devicePublicKey: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
}

export interface PendingWorldCommit {
  readonly id: number;
  readonly homeId: string;
  readonly baseRevision: number;
  readonly worldRevision: number;
  readonly archivePath: string;
  readonly archiveBytes?: number;
  readonly archiveDigest?: string;
  readonly createdAt: number;
}

export interface HomeCatalogCheckpoint {
  readonly home?: EdgeHome;
  readonly cameras: readonly EdgeCamera[];
  readonly lights: readonly EdgeLight[];
  readonly calibrations: ReadonlyArray<{readonly cameraId: string; readonly value: CameraCalibration}>;
}

export interface FrameVersion {
  readonly totalWrites: number;
  readonly writes: number;
  readonly demandWrites: number;
  readonly external: number;
}

function bool(value: unknown): boolean {
  return Number(value) !== 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function integer(value: unknown): number {
  return Number(value ?? 0);
}

function prepareRuntimeStatements(db: DatabaseSync) {
  const catalog = (table: 'cameras' | 'lights' | 'zones') => ({
    put: db.prepare(`
      INSERT INTO ${table}(home_id, id, body) VALUES (?, ?, ?)
      ON CONFLICT(home_id, id) DO UPDATE SET body=excluded.body
    `),
    one: db.prepare(`SELECT body FROM ${table} WHERE home_id=? AND id=?`),
    list: db.prepare(`SELECT body FROM ${table} WHERE home_id=? ORDER BY id`),
  });
  return {
    cameras: catalog('cameras'),
    lights: catalog('lights'),
    zones: catalog('zones'),
    home: db.prepare(`
      SELECT id, name, lifecycle, world_revision, config_revision, event_sequence
      FROM homes WHERE id=?
    `),
    homes: db.prepare(`
      SELECT id, name, lifecycle, world_revision, config_revision, event_sequence
      FROM homes ORDER BY name COLLATE NOCASE, id
    `),
    lightByEntity: db.prepare(`
      SELECT body FROM lights
      WHERE home_id=? AND json_extract(body, '$.entityId')=?
      ORDER BY id LIMIT 1
    `),
    version: db.prepare(
      'SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version'),
    dataVersion: db.prepare('PRAGMA data_version'),
    commandResult: db.prepare('SELECT result FROM command_ledger WHERE idempotency_key=?'),
    metadataValue: db.prepare('SELECT value FROM edge_metadata WHERE key=?'),
    mobileSessionHome: db.prepare(`
      SELECT home_id FROM mobile_sessions
      WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?
    `),
    checkpoint: db.prepare(`
      INSERT INTO core_checkpoints(home_id, body, saved_at_unix_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(home_id) DO UPDATE SET
        body=excluded.body, saved_at_unix_ms=excluded.saved_at_unix_ms
    `),
    matchesCheckpoint: db.prepare(
      'SELECT 1 FROM core_checkpoints WHERE home_id=? AND body=? AND saved_at_unix_ms=?'),
    occupancy: db.prepare(`
      INSERT INTO occupancy(home_id, section_id, body) VALUES (?, ?, ?)
      ON CONFLICT(home_id, section_id) DO UPDATE SET body=excluded.body
    `),
    sections: db.prepare(`
      SELECT body FROM occupancy WHERE home_id=? AND section_id IN (SELECT value FROM json_each(?))
    `),
    nextEvent: db.prepare(
      'UPDATE homes SET event_sequence=event_sequence+1 WHERE id=? RETURNING event_sequence'),
    append: db.prepare(`
      INSERT INTO outbox(home_id, sequence, kind, payload, created_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    prune: db.prepare(`DELETE FROM outbox
      WHERE home_id=? AND sequence<=? AND ${runtimeOutboxPredicate}
    `),
    acknowledge: db.prepare('DELETE FROM outbox WHERE id=?'),
    pending: db.prepare(`
      SELECT id, home_id, sequence, kind, payload, created_at
      FROM outbox ORDER BY id LIMIT ?
    `),
    calibration: db.prepare('SELECT body FROM calibrations WHERE home_id=? AND camera_id=?'),
    ownsAuthority: db.prepare(`
      SELECT 1 FROM edge_metadata WHERE key='authority_owner' AND value=?
      AND NOT EXISTS (SELECT 1 FROM edge_metadata WHERE key='released_edge')
    `),
    activeLease: db.prepare("SELECT value FROM edge_metadata WHERE key='active_lease'"),
    fence: db.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES ('durability_fence', '1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER) + 1
    `),
  };
}

export class EdgeStore {
  readonly #database: DatabaseSync;
  readonly #runtime;
  #outboxWrites = 0;
  #occupancyWrites = 0;
  readonly #worldOperations = new Map<string, Promise<void>>();
  readonly #inFlightCommands = new Map<
    string, {readonly requestDigest: string; readonly result: Promise<unknown>}
  >();
  #cache: WorldCacheMaintenance | undefined;
  #maintenance: Promise<void> = Promise.resolve();
  #transactionDepth = 0;
  #fencePending = false;
  #authorityGeneration = 0;
  #lastExternalVersion = -1;
  readonly #homeCache = new Map<string, EdgeHome | undefined>();
  readonly #cameraCache = new Map<string, EdgeCamera | undefined>();
  readonly #calibrationCache = new Map<string, CameraCalibration | undefined>();

  constructor(path: string) {
    const absolute = resolve(path);
    mkdirSync(dirname(absolute), {recursive: true, mode: 0o700});
    this.#database = new DatabaseSync(absolute);
    // WAL commits survive a process crash without waiting for the disk on
    // every controller tick. A power cut can still drop the newest commits,
    // so authority, pairing and command records also use flushDurable().
    this.#database.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;
    `);
    this.#migrate();
    this.#runtime = prepareRuntimeStatements(this.#database);
    this.transaction(() => {
      for (const home of this.listHomes()) this.#pruneRuntimeEvents(home.id, home.eventSequence);
    });
  }

  close(): void {
    this.#database.close();
  }

  /**
   * Sync this commit and every earlier one to disk before reporting success.
   * Inside a transaction the sync follows the outermost commit. Never use this
   * for frame updates: each call waits for the disk.
   */
  flushDurable(): void {
    if (this.#transactionDepth > 0) {
      this.#fencePending = true;
      return;
    }
    this.#fencePending = false;
    // A FULL commit syncs the whole WAL. A passive checkpoint is slower and
    // can skip the newest frames while another connection is reading.
    this.#database.exec('PRAGMA synchronous=FULL');
    try {
      this.#runtime.fence.run();
    } finally {
      this.#database.exec('PRAGMA synchronous=NORMAL');
    }
  }

  manageWorldCache(cache: WorldCacheMaintenance): void {
    this.#cache = cache;
  }

  /** A cache is shared across homes. No reader or installer can race reclamation. */
  async maintainWorldCache(): Promise<void> {
    const cache = this.#cache;
    if (!cache?.prune || this.#worldOperations.size) return;
    this.#maintenance = this.#maintenance.then(async () => {
      // A power cut must not restore a digest whose files were already pruned.
      this.flushDurable();
      const installed = new Set(this.#database.prepare(`
        SELECT value FROM edge_metadata WHERE key GLOB 'world_digest:*' OR key GLOB 'world_previous:*'
      `).all().map(row => text(row.value).toLowerCase()));
      const queued = new Set(this.#database.prepare(`
        SELECT archive_digest FROM world_commit_outbox WHERE archive_digest IS NOT NULL
      `).all().map(row => text(row.archive_digest).toLowerCase()));
      await cache.prune?.(installed, queued);
    }).catch(() => {
      // A committed publication stays committed. Retry maintenance at the next idle boundary.
      process.stderr.write('[world-cache] Retention cleanup failed. It will retry when idle.\n');
    });
    await this.#maintenance;
  }

  /** Serializes every adapter that can replace a home's active world. */
  async serializeWorldMutation<T>(homeId: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.#worldOperations.get(homeId) ?? this.#maintenance;
    let release!: () => void;
    const gate = new Promise<void>((resolveOperation) => { release = resolveOperation; });
    const queued = prior.catch(() => undefined).then(() => gate);
    this.#worldOperations.set(homeId, queued);
    await prior.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.#worldOperations.get(homeId) === queued) this.#worldOperations.delete(homeId);
      if (!this.#worldOperations.size) await this.maintainWorldCache();
    }
  }

  homeCatalogCheckpoint(homeId: string): HomeCatalogCheckpoint {
    const home = this.home(homeId);
    const cameras = this.cameras(homeId);
    return {
      ...(home ? {home} : {}), cameras, lights: this.lights(homeId),
      calibrations: cameras.flatMap((camera) => {
        const value = this.calibration(homeId, camera.id);
        return value ? [{cameraId: camera.id, value}] : [];
      }),
    };
  }

  #migrate(): void {
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS homes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        world_revision INTEGER NOT NULL,
        config_revision INTEGER NOT NULL,
        event_sequence INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cameras (
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY(home_id, id)
      );
      CREATE TABLE IF NOT EXISTS lights (
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY(home_id, id)
      );
      CREATE TABLE IF NOT EXISTS occupancy (
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        section_id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY(home_id, section_id)
      );
      CREATE INDEX IF NOT EXISTS lights_home_entity
        ON lights(home_id, json_extract(body, '$.entityId'), id);
      CREATE TABLE IF NOT EXISTS zones (
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY(home_id, id)
      );
      CREATE TABLE IF NOT EXISTS calibrations (
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        camera_id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY(home_id, camera_id)
      );
      CREATE TABLE IF NOT EXISTS core_checkpoints (
        home_id TEXT PRIMARY KEY REFERENCES homes(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        saved_at_unix_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(home_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS outbox_runtime_sequence
        ON outbox(home_id, sequence) WHERE ${runtimeOutboxPredicate};
      CREATE TABLE IF NOT EXISTS command_ledger (
        idempotency_key TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        completed_at INTEGER NOT NULL,
        result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS world_commit_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        base_revision INTEGER NOT NULL,
        world_revision INTEGER NOT NULL,
        archive_path TEXT NOT NULL,
        archive_bytes INTEGER,
        archive_digest TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(home_id, world_revision)
      );
      CREATE TABLE IF NOT EXISTS edge_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mobile_pairings (
        id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL UNIQUE,
        challenge TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        device_public_key TEXT,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS mobile_sessions (
        id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        device_public_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS mobile_pairings_lookup
        ON mobile_pairings(home_id, code_hash, expires_at);
      CREATE INDEX IF NOT EXISTS mobile_sessions_token
        ON mobile_sessions(token_hash, revoked_at);
    `);
    const pendingColumns = this.#database.prepare('PRAGMA table_info(world_commit_outbox)').all();
    if (!pendingColumns.some(column => column.name === 'archive_bytes')) {
      this.#database.exec('ALTER TABLE world_commit_outbox ADD COLUMN archive_bytes INTEGER');
    }
    if (!pendingColumns.some(column => column.name === 'archive_digest')) {
      this.#database.exec('ALTER TABLE world_commit_outbox ADD COLUMN archive_digest TEXT');
    }
    // Older authored archive names include a digest. Reconstruction uploads own
    // their separate archive path even when no cached digest can be identified.
    const migrated = this.#database.prepare(`
      UPDATE world_commit_outbox SET archive_bytes=?, archive_digest=? WHERE id=?
    `);
    for (const row of this.#database.prepare(`
      SELECT id, archive_path FROM world_commit_outbox WHERE archive_bytes IS NULL
    `).all()) {
      const path = text(row.archive_path);
      const digest = /-([a-f0-9]{64})[.]lumenworld$/u.exec(path)?.[1];
      migrated.run(archiveSize(path), digest ?? null, integer(row.id));
    }
    const mobileSessionColumns = this.#database
      .prepare('PRAGMA table_info(mobile_sessions)')
      .all();
    if (!mobileSessionColumns.some((column) => text(column.name) === 'expires_at')) {
      this.#database.exec(
        'ALTER TABLE mobile_sessions ADD COLUMN expires_at INTEGER',
      );
      this.#database.exec(`
        UPDATE mobile_sessions
        SET expires_at=created_at + 2592000000
        WHERE expires_at IS NULL
      `);
    }
  }

  transaction<T>(callback: () => T): T {
    const result = this.#runTransaction(callback);
    if (this.#transactionDepth === 0 && this.#fencePending) this.flushDurable();
    return result;
  }

  #syncReadCache(): void {
    // Inside an active BEGIN IMMEDIATE transaction no external writer can commit.
    if (this.#transactionDepth > 0) return;
    const row = this.#runtime.dataVersion.get();
    const external = typeof row?.data_version === 'number' ? row.data_version : -1;
    if (external !== this.#lastExternalVersion) {
      this.#clearReadCaches();
      this.#lastExternalVersion = external;
    }
  }

  #clearReadCaches(): void {
    this.#homeCache.clear();
    this.#cameraCache.clear();
    this.#calibrationCache.clear();
  }

  #runTransaction<T>(callback: () => T): T {
    const outermost = this.#transactionDepth === 0;
    const savepoint = `edge_transaction_${this.#transactionDepth}`;
    this.#database.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    if (outermost) {
      const row = this.#runtime.dataVersion.get();
      const external = typeof row?.data_version === 'number' ? row.data_version : -1;
      if (external !== this.#lastExternalVersion) {
        this.#clearReadCaches();
        this.#lastExternalVersion = external;
      }
    }
    this.#transactionDepth += 1;
    try {
      const result = callback();
      this.#database.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      if (outermost) this.#fencePending = false;
      this.#database.exec(outermost
        ? 'ROLLBACK'
        : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      this.#clearReadCaches();
      throw error;
    } finally {
      this.#transactionDepth -= 1;
    }
  }

  // A read-only frame can finish at this statement's snapshot. Never use
  // this weaker check to decide which writes or device actions to perform.
  frameUnchanged(version: FrameVersion): boolean {
    if (this.#transactionDepth !== 0) return false;
    const row = this.#runtime.version.get();
    return row?.writes === version.totalWrites && row.external === version.external;
  }

  // Establish the version only under BEGIN IMMEDIATE. total_changes()
  // includes our writes, data_version covers other writers. A savepoint can
  // still be rolled back by its caller, so it cannot establish a reusable frame.
  frameVersion(): FrameVersion | undefined {
    if (this.#transactionDepth !== 1) return;
    const row = this.#runtime.version.get();
    if (typeof row?.writes !== 'number' || typeof row.external !== 'number') return;
    // Subtract only direct event/sequence writes and (for lighting) occupancy
    // upserts. Trigger effects remain visible. Like total_changes(), the
    // counters include completed statements even when later rolled back.
    const writes = row.writes - this.#outboxWrites;
    return {totalWrites: row.writes, writes, demandWrites: writes - this.#occupancyWrites, external: row.external};
  }

  upsertHome(home: EdgeHome): void {
    this.#database.prepare(`
      INSERT INTO homes(id, name, lifecycle, world_revision, config_revision, event_sequence)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        lifecycle=excluded.lifecycle,
        world_revision=excluded.world_revision,
        config_revision=excluded.config_revision,
        event_sequence=MAX(homes.event_sequence, excluded.event_sequence)
    `).run(
      home.id,
      home.name,
      home.lifecycle,
      home.worldRevision,
      home.configRevision,
      home.eventSequence,
    );
    this.#homeCache.delete(home.id);
  }

  listHomes(): EdgeHome[] {
    return this.#runtime.homes.all().map((row) => ({
      id: text(row.id),
      name: text(row.name),
      lifecycle: text(row.lifecycle) as EdgeHome['lifecycle'],
      worldRevision: integer(row.world_revision),
      configRevision: integer(row.config_revision),
      eventSequence: integer(row.event_sequence),
    }));
  }

  home(homeId: string): EdgeHome | undefined {
    this.#syncReadCache();
    if (this.#homeCache.has(homeId)) {
      const cached = this.#homeCache.get(homeId);
      return cached ? {...cached} : undefined;
    }
    const row = this.#runtime.home.get(homeId);
    const result: EdgeHome | undefined = row
      ? {
          id: text(row.id),
          name: text(row.name),
          lifecycle: text(row.lifecycle) as EdgeHome['lifecycle'],
          worldRevision: integer(row.world_revision),
          configRevision: integer(row.config_revision),
          eventSequence: integer(row.event_sequence),
        }
      : undefined;
    this.#homeCache.set(homeId, result);
    return result ? {...result} : undefined;
  }

  upsertCamera(camera: EdgeCamera): void {
    this.#upsertJson('cameras', camera.homeId, camera.id, camera);
    this.#cameraCache.set(`${camera.homeId}\0${camera.id}`, {...camera});
  }

  cameras(homeId: string): EdgeCamera[] {
    return this.#jsonRows<EdgeCamera>('cameras', homeId);
  }

  camera(homeId: string, cameraId: string): EdgeCamera | undefined {
    this.#syncReadCache();
    const key = `${homeId}\0${cameraId}`;
    if (this.#cameraCache.has(key)) {
      const cached = this.#cameraCache.get(key);
      return cached ? {...cached} : undefined;
    }
    const result = this.#jsonRow<EdgeCamera>('cameras', homeId, cameraId);
    this.#cameraCache.set(key, result);
    return result ? {...result} : undefined;
  }

  removeCamera(homeId: string, cameraId: string): void {
    this.transaction(() => {
      this.#database.prepare(
        'DELETE FROM calibrations WHERE home_id=? AND camera_id=?',
      ).run(homeId, cameraId);
      this.#database.prepare(
        'DELETE FROM cameras WHERE home_id=? AND id=?',
      ).run(homeId, cameraId);
    });
    const key = `${homeId}\0${cameraId}`;
    this.#cameraCache.delete(key);
    this.#calibrationCache.delete(key);
  }

  upsertCalibration(
    homeId: string,
    cameraId: string,
    calibration: CameraCalibration,
  ): void {
    this.#database.prepare(`
      INSERT INTO calibrations(home_id, camera_id, body) VALUES (?, ?, ?)
      ON CONFLICT(home_id, camera_id) DO UPDATE SET body=excluded.body
    `).run(homeId, cameraId, JSON.stringify(calibration));
    this.#calibrationCache.delete(`${homeId}\0${cameraId}`);
  }

  calibration(homeId: string, cameraId: string): CameraCalibration | undefined {
    this.#syncReadCache();
    const key = `${homeId}\0${cameraId}`;
    if (this.#calibrationCache.has(key)) {
      return this.#calibrationCache.get(key);
    }
    const row = this.#runtime.calibration.get(homeId, cameraId);
    const result = row ? Object.freeze(JSON.parse(text(row.body)) as CameraCalibration) : undefined;
    this.#calibrationCache.set(key, result);
    return result;
  }

  saveCoreCheckpoint(
    homeId: string,
    checkpoint: unknown,
    savedAtUnixMs = Date.now(),
  ): string {
    const body = JSON.stringify(checkpoint);
    const saved = this.#runtime.checkpoint.run(homeId, body, savedAtUnixMs);
    if (Number(saved.changes) !== 1) throw new Error('Native checkpoint was not persisted.');
    return body;
  }

  matchesCoreCheckpoint(homeId: string, body: string, savedAtUnixMs: number): boolean {
    return this.#runtime.matchesCheckpoint.get(homeId, body, savedAtUnixMs) !== undefined;
  }

  coreCheckpoint(homeId: string): {
    readonly value: unknown;
    readonly savedAtUnixMs: number;
  } | undefined {
    const row = this.#database.prepare(`
      SELECT body, saved_at_unix_ms FROM core_checkpoints WHERE home_id=?
    `).get(homeId);
    return row
      ? {
          value: JSON.parse(text(row.body)) as unknown,
          savedAtUnixMs: integer(row.saved_at_unix_ms),
        }
      : undefined;
  }

  upsertLight(light: EdgeLight): void {
    this.#upsertJson('lights', light.homeId, light.id, light);
  }

  lights(homeId: string): EdgeLight[] {
    return this.#jsonRows<EdgeLight>('lights', homeId);
  }

  light(homeId: string, lightId: string): EdgeLight | undefined {
    return this.#jsonRow<EdgeLight>('lights', homeId, lightId);
  }

  lightByEntity(homeId: string, entityId: string): EdgeLight | undefined {
    const row = this.#runtime.lightByEntity.get(homeId, entityId);
    return row ? JSON.parse(text(row.body)) as EdgeLight : undefined;
  }

  removeLight(homeId: string, lightId: string): void {
    this.#database.prepare(
      'DELETE FROM lights WHERE home_id=? AND id=?',
    ).run(homeId, lightId);
  }

  upsertOccupancy(occupancy: EdgeOccupancy): void {
    const result = this.#runtime.occupancy.run(
      occupancy.homeId, occupancy.sectionId, JSON.stringify(occupancy));
    if (Number(result.changes) !== 1) throw new Error('Section occupancy was not persisted.');
    this.#occupancyWrites += 1;
  }

  occupancy(homeId: string): EdgeOccupancy[] {
    return this.#database.prepare(
      'SELECT body FROM occupancy WHERE home_id=? ORDER BY section_id',
    ).all(homeId).map((row) => JSON.parse(text(row.body)) as EdgeOccupancy);
  }

  occupancyBySection(homeId: string, sectionIds: readonly string[]): Map<string, EdgeOccupancy> {
    const rows = this.#runtime.sections.all(homeId, JSON.stringify(sectionIds));
    const result = new Map<string, EdgeOccupancy>();
    for (const row of rows) {
      const section = JSON.parse(text(row.body)) as EdgeOccupancy;
      result.set(section.sectionId, section);
    }
    return result;
  }

  sectionOccupancy(homeId: string, sectionId: string): EdgeOccupancy | undefined {
    const row = this.#database.prepare(
      'SELECT body FROM occupancy WHERE home_id=? AND section_id=?',
    ).get(homeId, sectionId);
    return row ? JSON.parse(text(row.body)) as EdgeOccupancy : undefined;
  }

  clearOccupancy(homeId: string, sectionId?: string): void {
    if (sectionId) {
      this.#database.prepare(
        'DELETE FROM occupancy WHERE home_id=? AND section_id=?',
      ).run(homeId, sectionId);
      return;
    }
    this.#database.prepare('DELETE FROM occupancy WHERE home_id=?').run(homeId);
  }

  upsertZone(zone: EdgeZone): void {
    this.#upsertJson('zones', zone.homeId, zone.id, zone);
  }

  zones(homeId: string): EdgeZone[] {
    return this.#jsonRows<EdgeZone>('zones', homeId);
  }

  pruneWorldRuntime(homeId: string, zoneIds: readonly string[], sectionIds: readonly string[]): void {
    this.transaction(() => {
      this.#database.prepare(
        'DELETE FROM zones WHERE home_id=? AND id NOT IN (SELECT value FROM json_each(?))',
      ).run(homeId, JSON.stringify(zoneIds));
      this.#database.prepare(
        'DELETE FROM occupancy WHERE home_id=? AND section_id NOT IN (SELECT value FROM json_each(?))',
      ).run(homeId, JSON.stringify(sectionIds));
    });
  }

  appendEvent(homeId: string, kind: string, value: unknown, now = Date.now()): OutboxEvent {
    return this.transaction(() => {
      const row = this.#runtime.nextEvent.get(homeId);
      if (!row) throw new Error(`Unknown home: ${homeId}`);
      this.#outboxWrites += 1;
      const sequence = integer(row.event_sequence);
      this.#homeCache.delete(homeId);
      const payload = JSON.stringify(value);
      const inserted = this.#runtime.append.run(homeId, sequence, kind, payload, now);
      if (Number(inserted.changes) !== 1) throw new Error('Outbox event was not persisted.');
      this.#outboxWrites += 1;
      this.#pruneRuntimeEvents(homeId, sequence);
      return {
        id: Number(inserted.lastInsertRowid),
        homeId,
        sequence,
        kind,
        payload,
        createdAt: now,
      };
    });
  }

  pendingEvents(limit = 256): OutboxEvent[] {
    return this.#runtime.pending.all(limit).map((row) => ({
      id: integer(row.id),
      homeId: text(row.home_id),
      sequence: integer(row.sequence),
      kind: text(row.kind),
      payload: text(row.payload),
      createdAt: integer(row.created_at),
    }));
  }

  #pruneRuntimeEvents(homeId: string, sequence: number): void {
    if (sequence <= runtimeOutboxWindow) return;
    // Keep sequence gaps: the existing cloud protocol requests a complete
    // snapshot instead of mistaking compacted telemetry for contiguous history.
    const removed = this.#runtime.prune.run(homeId, sequence - runtimeOutboxWindow);
    this.#outboxWrites += Number(removed.changes);
  }

  acknowledgeEvents(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.transaction(() => {
      for (const id of ids) {
        this.#outboxWrites += Number(this.#runtime.acknowledge.run(id).changes);
      }
    });
  }

  commandResult(idempotencyKey: string): string | undefined {
    const row = this.#runtime.commandResult.get(idempotencyKey);
    return row ? text(row.result) : undefined;
  }

  async runCommand<T>(
    key: string,
    homeId: string,
    request: readonly unknown[],
    operation: (record: (result: T) => void) => Promise<T>,
  ): Promise<T> {
    if (!/^[a-zA-Z0-9._:-]{8,200}$/u.test(key)) {
      throw new Error('A valid idempotency key is required.');
    }
    // Persist only a fingerprint: camera arguments can contain credentials.
    const requestDigest = createHash('sha256').update(JSON.stringify(
      [homeId, request],
      (_key: string, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
        : value,
    )).digest('hex');
    const cached = this.commandResult(key);
    if (cached !== undefined) {
      let receipt: unknown;
      try { receipt = JSON.parse(cached); }
      catch { throw new IdempotencyConflictError(); }
      if (!receipt || typeof receipt !== 'object' ||
          !('requestDigest' in receipt) || receipt.requestDigest !== requestDigest ||
          !('result' in receipt)) {
        throw new IdempotencyConflictError();
      }
      // The verified request identifies the result type in this heterogeneous ledger.
      return receipt.result as T;
    }
    const pending = this.#inFlightCommands.get(key);
    if (pending) {
      if (pending.requestDigest !== requestDigest) throw new IdempotencyConflictError();
      // The same verified request also identifies the in-flight result type.
      return await pending.result as T;
    }
    let recorded = false;
    const record = (result: T): void => {
      this.recordCommand(key, homeId, {requestDigest, result});
      recorded = true;
    };
    const result = (async () => {
      const value = await operation(record);
      if (!recorded) record(value);
      return value;
    })();
    this.#inFlightCommands.set(key, {requestDigest, result});
    try {
      return await result;
    } finally {
      this.#inFlightCommands.delete(key);
    }
  }

  recordCommand(
    idempotencyKey: string,
    homeId: string,
    result: unknown,
    now = Date.now(),
  ): void {
    this.#database.prepare(`
      INSERT INTO command_ledger(idempotency_key, home_id, completed_at, result)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(idempotency_key) DO NOTHING
    `).run(idempotencyKey, homeId, now, JSON.stringify(result));
    this.flushDurable();
  }

  /** In-flight operations cannot survive a lease handoff or runtime stop. */
  get authorityGeneration(): number {
    return this.#authorityGeneration;
  }

  invalidateAuthority(): void {
    this.#authorityGeneration += 1;
  }

  localPauseRevision(homeId: string): number | undefined {
    const row = this.#runtime.metadataValue.get(`local_pause:${homeId}`);
    return row ? integer(row.value) : undefined;
  }

  setLocalPauseRevision(homeId: string, revision: number | undefined): void {
    const key = `local_pause:${homeId}`;
    if (revision === undefined) {
      this.#database.prepare('DELETE FROM edge_metadata WHERE key=?').run(key);
      return;
    }
    this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(key, String(revision));
  }

  markRejectedCalibration(homeId: string, expected: number, commandKey: string): void {
    const digest = createHash('sha256').update(JSON.stringify([expected, commandKey])).digest('hex');
    this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(`calibration_rejected:${homeId}`, digest);
  }

  reconcileRejectedCalibration(homeId: string, expected: number, commandKey: string): void {
    const home = this.home(homeId);
    if (!home) throw new Error('Unknown home.');
    if (home.configRevision === expected + 1) return;
    const digest = createHash('sha256').update(JSON.stringify([expected, commandKey])).digest('hex');
    const deleted = this.#database.prepare('DELETE FROM edge_metadata WHERE key=? AND value=?')
      .run(`calibration_rejected:${homeId}`, digest);
    if (home.configRevision !== expected || deleted.changes !== 1) {
      throw new Error('Configuration revision conflict during calibration recovery.');
    }
    this.upsertHome({...home, configRevision: expected + 1});
  }

  bindAuthority(edgeId: string): void {
    if (!edgeId) throw new Error('The edge identity is required.');
    this.#database.prepare(`
      INSERT OR IGNORE INTO edge_metadata(key, value) VALUES ('authority_owner', ?)
    `).run(edgeId);
  }

  ownsAuthority(edgeId: string): boolean {
    return this.#runtime.ownsAuthority.get(edgeId) !== undefined;
  }

  releasedEdgeId(): string | undefined {
    const row = this.#database.prepare("SELECT value FROM edge_metadata WHERE key='released_edge'").get();
    return row ? text(row.value) : undefined;
  }

  /** Commit the fence before signing a release. Reconnect and restart cannot undo it. */
  releaseAuthority(edgeId: string): void {
    if (!this.ownsAuthority(edgeId)) return;
    this.transaction(() => {
      this.#database.prepare(`
        INSERT INTO edge_metadata(key, value) VALUES ('released_edge', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `).run(edgeId);
      this.setActiveLease(false);
      this.flushDurable();
    });
    this.invalidateAuthority();
  }

  /** Reset writer-scoped state together. Never evict pending local world edits. */
  acceptPairing(edgeId: string, homeId: string): string[] {
    if (!edgeId || !homeId) throw new Error('A property and writer identity are required for pairing.');
    const property = this.#database.prepare("SELECT value FROM edge_metadata WHERE key='authority_home'").get();
    if ((property && text(property.value) !== homeId) || this.listHomes().some(home => home.id !== homeId)) {
      throw new Error('A new property requires its own local edge data directory.');
    }
    const released = this.releasedEdgeId();
    if (released === edgeId) return [];
    const owner = this.#database.prepare("SELECT value FROM edge_metadata WHERE key='authority_owner'").get();
    if (!released && owner && text(owner.value) !== edgeId && !text(owner.value).startsWith('local-')) {
      throw new Error('Release the current property writer before pairing a replacement.');
    }
    if (!property) this.#database.prepare(
      "INSERT INTO edge_metadata(key, value) VALUES ('authority_home', ?)",
    ).run(homeId);
    if (!released && (!owner || text(owner.value) === edgeId)) {
      this.bindAuthority(edgeId);
      if (!property || !owner) this.flushDurable();
      return [];
    }
    const detached = this.transaction(() => {
      // The caller deletes detached credentials once this returns.
      this.flushDurable();
      this.setActiveLease(false);
      this.#database.prepare(`
        INSERT INTO edge_metadata(key, value) VALUES ('authority_owner', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `).run(edgeId);
      this.#database.prepare("DELETE FROM edge_metadata WHERE key='released_edge'").run();
      const home = this.home(homeId);
      if (!released || !home) return [];
      // Sequence monotonicity is scoped to a writer. Ordinary upserts always
      // preserve the maximum, so only this identity transition can reset it.
      this.#database.prepare("UPDATE homes SET lifecycle='shadow', event_sequence=0 WHERE id=?").run(homeId);
      this.setLocalPauseRevision(homeId, undefined);
      this.#database.prepare('DELETE FROM edge_metadata WHERE key=?').run(`calibration_rejected:${homeId}`);
      this.#database.prepare('DELETE FROM edge_metadata WHERE key=?').run(`world_snapshot_pending:${homeId}`);
      const secrets = this.cameras(homeId).map(camera => camera.secretRef).filter(Boolean);
      for (const table of ['outbox', 'command_ledger', 'calibrations', 'cameras', 'lights',
        'core_checkpoints', 'occupancy', 'zones', 'mobile_sessions', 'mobile_pairings']) {
        this.#database.prepare(`DELETE FROM ${table} WHERE home_id=?`).run(homeId);
      }
      this.#clearReadCaches();
      return secrets;
    });
    this.invalidateAuthority();
    return detached;
  }

  activeLease(expectedGeneration = this.#authorityGeneration): boolean {
    if (expectedGeneration !== this.#authorityGeneration) return false;
    const row = this.#runtime.activeLease.get();
    return row ? text(row.value) === 'true' : false;
  }

  setActiveLease(active: boolean): void {
    if (active && this.releasedEdgeId()) return;
    const change = this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES ('active_lease', ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
      WHERE edge_metadata.value <> excluded.value
    `).run(active ? 'true' : 'false');
    if (change.changes > 0) this.invalidateAuthority();
  }

  worldDigest(homeId: string): string | undefined {
    const row = this.#runtime.metadataValue.get(`world_digest:${homeId}`);
    return row ? text(row.value) : undefined;
  }

  previousWorldDigest(homeId: string): string | undefined {
    const row = this.#runtime.metadataValue.get(`world_previous:${homeId}`);
    return row ? text(row.value) : undefined;
  }

  setWorldDigest(homeId: string, digest: string): void {
    const previous = this.worldDigest(homeId);
    if (previous === digest) return;
    const upsert = this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `);
    if (previous) upsert.run(`world_previous:${homeId}`, previous);
    upsert.run(`world_digest:${homeId}`, digest);
  }

  assertWorldCapacity(additionalBytes: number): void {
    if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 1 || additionalBytes > MAX_ARCHIVE_BYTES) {
      throw new Error('Invalid world archive size.');
    }
    const row = this.#database.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(archive_bytes), 0) AS bytes FROM world_commit_outbox
    `).get();
    if (integer(row?.count) >= MAX_PENDING_WORLDS ||
        integer(row?.bytes) + additionalBytes > MAX_PENDING_ARCHIVE_BYTES) {
      throw new WorldOutboxFullError();
    }
  }

  enqueueWorldCommit(value: {
    readonly homeId: string;
    readonly baseRevision: number;
    readonly worldRevision: number;
    readonly archivePath: string;
    readonly archiveBytes?: number;
    readonly archiveDigest?: string;
    readonly createdAt?: number;
  }): PendingWorldCommit {
    if (
      !Number.isSafeInteger(value.baseRevision) ||
      !Number.isSafeInteger(value.worldRevision) ||
      value.baseRevision < 0 ||
      value.worldRevision !== value.baseRevision + 1
    ) {
      throw new Error('World commit revisions are invalid.');
    }
    const bytes = value.archiveBytes ?? archiveSize(value.archivePath);
    this.assertWorldCapacity(bytes);
    this.#database.prepare(`
      INSERT INTO world_commit_outbox(
        home_id, base_revision, world_revision, archive_path, archive_bytes, archive_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(home_id, world_revision)
      DO UPDATE SET archive_path=excluded.archive_path, archive_bytes=excluded.archive_bytes,
        archive_digest=excluded.archive_digest
    `).run(
      value.homeId,
      value.baseRevision,
      value.worldRevision,
      value.archivePath,
      bytes,
      value.archiveDigest ?? null,
      value.createdAt ?? Date.now(),
    );
    const row = this.#database.prepare(`
      SELECT id, home_id, base_revision, world_revision, archive_path, archive_bytes, archive_digest, created_at
      FROM world_commit_outbox
      WHERE home_id=? AND world_revision=?
    `).get(value.homeId, value.worldRevision);
    if (!row) throw new Error('World commit could not be queued.');
    this.flushDurable();
    return pendingWorldCommit(row);
  }

  pendingWorldCommits(homeId?: string): PendingWorldCommit[] {
    const rows = homeId
      ? this.#database.prepare(`
          SELECT id, home_id, base_revision, world_revision, archive_path, archive_bytes, archive_digest, created_at
          FROM world_commit_outbox
          WHERE home_id=?
          ORDER BY base_revision, id
        `).all(homeId)
      : this.#database.prepare(`
          SELECT id, home_id, base_revision, world_revision, archive_path, archive_bytes, archive_digest, created_at
          FROM world_commit_outbox
          ORDER BY home_id, base_revision, id
        `).all();
    return rows.map(pendingWorldCommit);
  }

  acknowledgeWorldCommit(id: number): void {
    this.#database.prepare(
      'DELETE FROM world_commit_outbox WHERE id=?',
    ).run(id);
  }

  markWorldSnapshotPending(homeId: string, revision: number): void {
    this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(`world_snapshot_pending:${homeId}`, String(revision));
  }

  worldSnapshotPending(homeId: string, revision: number): boolean {
    return this.#database.prepare('SELECT 1 FROM edge_metadata WHERE key=? AND value=?')
      .get(`world_snapshot_pending:${homeId}`, String(revision)) !== undefined;
  }

  acknowledgeWorldSnapshot(homeId: string, revision: number): void {
    this.#database.prepare('DELETE FROM edge_metadata WHERE key=? AND value=?')
      .run(`world_snapshot_pending:${homeId}`, String(revision));
  }

  createMobilePairing(value: StoredMobilePairing): void {
    this.#database.prepare(`
      INSERT INTO mobile_pairings(
        id, home_id, code_hash, challenge, endpoint, device_public_key,
        expires_at, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      value.id,
      value.homeId,
      value.codeHash,
      value.challenge,
      value.endpoint,
      value.devicePublicKey ?? null,
      value.expiresAt,
      value.consumedAt ?? null,
    );
  }

  bindMobilePairing(
    homeId: string,
    codeHash: string,
    devicePublicKey: string,
    now: number,
  ): StoredMobilePairing | undefined {
    return this.transaction(() => {
      const row = this.#database.prepare(`
        SELECT id, home_id, code_hash, challenge, endpoint, device_public_key,
               expires_at, consumed_at
        FROM mobile_pairings
        WHERE home_id=? AND code_hash=? AND consumed_at IS NULL AND expires_at>=?
      `).get(homeId, codeHash, now);
      if (!row) return undefined;
      const existingKey =
        row.device_public_key === null ? undefined : text(row.device_public_key);
      if (existingKey && existingKey !== devicePublicKey) return undefined;
      if (!existingKey) {
        this.#database.prepare(`
          UPDATE mobile_pairings SET device_public_key=?
          WHERE id=? AND device_public_key IS NULL
        `).run(devicePublicKey, row.id as SqlValue);
      }
      return mobilePairing({...row, device_public_key: devicePublicKey});
    });
  }

  mobilePairingForClaim(
    pairingId: string,
    homeId: string,
    devicePublicKey: string,
    now: number,
  ): StoredMobilePairing | undefined {
    const row = this.#database.prepare(`
      SELECT id, home_id, code_hash, challenge, endpoint, device_public_key,
             expires_at, consumed_at
      FROM mobile_pairings
      WHERE id=? AND home_id=? AND device_public_key=?
        AND consumed_at IS NULL AND expires_at>=?
    `).get(pairingId, homeId, devicePublicKey, now);
    return row ? mobilePairing(row) : undefined;
  }

  consumeMobilePairing(options: {
    readonly pairingId: string;
    readonly homeId: string;
    readonly devicePublicKey: string;
    readonly sessionId: string;
    readonly tokenHash: string;
    readonly now: number;
    readonly expiresAt: number;
  }): StoredMobilePairing | undefined {
    return this.transaction(() => {
      const row = this.#database.prepare(`
        SELECT id, home_id, code_hash, challenge, endpoint, device_public_key,
               expires_at, consumed_at
        FROM mobile_pairings
        WHERE id=? AND home_id=? AND device_public_key=?
          AND consumed_at IS NULL AND expires_at>=?
      `).get(
        options.pairingId,
        options.homeId,
        options.devicePublicKey,
        options.now,
      );
      if (!row) return undefined;
      const changed = this.#database.prepare(`
        UPDATE mobile_pairings SET consumed_at=?
        WHERE id=? AND consumed_at IS NULL
      `).run(options.now, options.pairingId);
      if (Number(changed.changes) !== 1) return undefined;
      this.#database.prepare(`
        INSERT INTO mobile_sessions(
          id, home_id, token_hash, device_public_key, created_at, expires_at,
          revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(
        options.sessionId,
        options.homeId,
        options.tokenHash,
        options.devicePublicKey,
        options.now,
        options.expiresAt,
      );
      this.flushDurable();
      return mobilePairing({...row, consumed_at: options.now});
    });
  }

  mobileSessionHome(tokenHash: string, now = Date.now()): string | undefined {
    const row = this.#runtime.mobileSessionHome.get(tokenHash, now);
    return row ? text(row.home_id) : undefined;
  }

  mobileSessions(homeId: string): StoredMobileSession[] {
    return this.#database.prepare(`
      SELECT id, home_id, device_public_key, created_at, expires_at, revoked_at
      FROM mobile_sessions
      WHERE home_id=?
      ORDER BY created_at DESC, id
    `).all(homeId).map(mobileSession);
  }

  revokeMobileSession(
    homeId: string,
    sessionId: string,
    now = Date.now(),
  ): StoredMobileSession | undefined {
    return this.transaction(() => {
      const row = this.#database.prepare(`
        SELECT id, home_id, device_public_key, created_at, expires_at, revoked_at
        FROM mobile_sessions
        WHERE home_id=? AND id=?
      `).get(homeId, sessionId);
      if (!row) return undefined;
      if (row.revoked_at === null) {
        this.#database.prepare(`
          UPDATE mobile_sessions SET revoked_at=?
          WHERE home_id=? AND id=? AND revoked_at IS NULL
        `).run(now, homeId, sessionId);
        this.flushDurable();
      }
      return mobileSession({...row, revoked_at: row.revoked_at ?? now});
    });
  }

  revokeMobileSessions(homeId: string, now = Date.now()): number {
    const result = this.#database.prepare(`
      UPDATE mobile_sessions SET revoked_at=?
      WHERE home_id=? AND revoked_at IS NULL
    `).run(now, homeId);
    if (Number(result.changes) > 0) this.flushDurable();
    return Number(result.changes);
  }

  #upsertJson(
    table: 'cameras' | 'lights' | 'zones',
    homeId: string,
    id: string,
    value: unknown,
  ): void {
    const saved = this.#runtime[table].put.run(homeId, id, JSON.stringify(value));
    if (Number(saved.changes) !== 1) throw new Error(`Row in ${table} was not persisted.`);
  }

  #jsonRow<T>(
    table: 'cameras' | 'lights',
    homeId: string,
    id: string,
  ): T | undefined {
    const row = this.#runtime[table].one.get(homeId, id);
    return row ? JSON.parse(text(row.body)) as T : undefined;
  }

  #jsonRows<T>(
    table: 'cameras' | 'lights' | 'zones',
    homeId: string,
  ): T[] {
    return this.#runtime[table].list.all(homeId).map((row) => JSON.parse(text(row.body)) as T);
  }
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super('Idempotency key already used for a different or unverifiable request.');
    this.name = 'IdempotencyConflictError';
  }
}

function mobilePairing(row: Record<string, unknown>): StoredMobilePairing {
  return {
    id: text(row.id),
    homeId: text(row.home_id),
    codeHash: text(row.code_hash),
    challenge: text(row.challenge),
    endpoint: text(row.endpoint),
    ...(row.device_public_key === null
      ? {}
      : {devicePublicKey: text(row.device_public_key)}),
    expiresAt: integer(row.expires_at),
    ...(row.consumed_at === null
      ? {}
      : {consumedAt: integer(row.consumed_at)}),
  };
}

function mobileSession(row: Record<string, unknown>): StoredMobileSession {
  return {
    id: text(row.id),
    homeId: text(row.home_id),
    devicePublicKey: text(row.device_public_key),
    createdAt: integer(row.created_at),
    expiresAt: integer(row.expires_at),
    ...(row.revoked_at === null || row.revoked_at === undefined
      ? {}
      : {revokedAt: integer(row.revoked_at)}),
  };
}

function archiveSize(path: string): number {
  try {
    const entry = lstatSync(path);
    if (entry.isFile() && entry.size > 0) return entry.size;
  } catch {
    // Missing legacy archives still reserve space until their queue entry is resolved.
  }
  return MAX_ARCHIVE_BYTES;
}

function pendingWorldCommit(
  row: Record<string, unknown>,
): PendingWorldCommit {
  return {
    id: integer(row.id),
    homeId: text(row.home_id),
    baseRevision: integer(row.base_revision),
    worldRevision: integer(row.world_revision),
    archivePath: text(row.archive_path),
    ...(row.archive_bytes == null ? {} : {archiveBytes: integer(row.archive_bytes)}),
    ...(row.archive_digest == null ? {} : {archiveDigest: text(row.archive_digest)}),
    createdAt: integer(row.created_at),
  };
}

export function sqliteBoolean(value: SqlValue): boolean {
  return bool(value);
}
