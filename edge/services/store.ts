import {mkdirSync} from 'node:fs';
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

type SqlValue = string | number | bigint | null;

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
  readonly createdAt: number;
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

export class EdgeStore {
  readonly #database: DatabaseSync;

  constructor(path: string) {
    const absolute = resolve(path);
    mkdirSync(dirname(absolute), {recursive: true, mode: 0o700});
    this.#database = new DatabaseSync(absolute);
    this.#database.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    this.#migrate();
  }

  close(): void {
    this.#database.close();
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
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.#database.exec('COMMIT');
      return result;
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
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
  }

  listHomes(): EdgeHome[] {
    return this.#database.prepare(`
      SELECT id, name, lifecycle, world_revision, config_revision, event_sequence
      FROM homes ORDER BY name COLLATE NOCASE, id
    `).all().map((row) => ({
      id: text(row.id),
      name: text(row.name),
      lifecycle: text(row.lifecycle) as EdgeHome['lifecycle'],
      worldRevision: integer(row.world_revision),
      configRevision: integer(row.config_revision),
      eventSequence: integer(row.event_sequence),
    }));
  }

  home(homeId: string): EdgeHome | undefined {
    const row = this.#database.prepare(`
      SELECT id, name, lifecycle, world_revision, config_revision, event_sequence
      FROM homes WHERE id=?
    `).get(homeId);
    return row
      ? {
          id: text(row.id),
          name: text(row.name),
          lifecycle: text(row.lifecycle) as EdgeHome['lifecycle'],
          worldRevision: integer(row.world_revision),
          configRevision: integer(row.config_revision),
          eventSequence: integer(row.event_sequence),
        }
      : undefined;
  }

  upsertCamera(camera: EdgeCamera): void {
    this.#upsertJson('cameras', camera.homeId, camera.id, camera);
  }

  cameras(homeId: string): EdgeCamera[] {
    return this.#jsonRows<EdgeCamera>('cameras', homeId);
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
  }

  calibration(homeId: string, cameraId: string): CameraCalibration | undefined {
    const row = this.#database.prepare(`
      SELECT body FROM calibrations WHERE home_id=? AND camera_id=?
    `).get(homeId, cameraId);
    return row
      ? JSON.parse(text(row.body)) as CameraCalibration
      : undefined;
  }

  saveCoreCheckpoint(
    homeId: string,
    checkpoint: unknown,
    savedAtUnixMs = Date.now(),
  ): void {
    this.#database.prepare(`
      INSERT INTO core_checkpoints(home_id, body, saved_at_unix_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(home_id) DO UPDATE SET
        body=excluded.body,
        saved_at_unix_ms=excluded.saved_at_unix_ms
    `).run(homeId, JSON.stringify(checkpoint), savedAtUnixMs);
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

  removeLight(homeId: string, lightId: string): void {
    this.#database.prepare(
      'DELETE FROM lights WHERE home_id=? AND id=?',
    ).run(homeId, lightId);
  }

  upsertOccupancy(occupancy: EdgeOccupancy): void {
    this.#database.prepare(`
      INSERT INTO occupancy(home_id, section_id, body) VALUES (?, ?, ?)
      ON CONFLICT(home_id, section_id) DO UPDATE SET body=excluded.body
    `).run(
      occupancy.homeId,
      occupancy.sectionId,
      JSON.stringify(occupancy),
    );
  }

  occupancy(homeId: string): EdgeOccupancy[] {
    return this.#database.prepare(
      'SELECT body FROM occupancy WHERE home_id=? ORDER BY section_id',
    ).all(homeId).map((row) => JSON.parse(text(row.body)) as EdgeOccupancy);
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

  appendEvent(homeId: string, kind: string, value: unknown, now = Date.now()): OutboxEvent {
    return this.transaction(() => {
      const home = this.home(homeId);
      if (!home) throw new Error(`Unknown home: ${homeId}`);
      const sequence = home.eventSequence + 1;
      this.#database.prepare(
        'UPDATE homes SET event_sequence=? WHERE id=?',
      ).run(sequence, homeId);
      const payload = JSON.stringify(value);
      const inserted = this.#database.prepare(`
        INSERT INTO outbox(home_id, sequence, kind, payload, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(homeId, sequence, kind, payload, now);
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
    return this.#database.prepare(`
      SELECT id, home_id, sequence, kind, payload, created_at
      FROM outbox ORDER BY id LIMIT ?
    `).all(limit).map((row) => ({
      id: integer(row.id),
      homeId: text(row.home_id),
      sequence: integer(row.sequence),
      kind: text(row.kind),
      payload: text(row.payload),
      createdAt: integer(row.created_at),
    }));
  }

  acknowledgeEvents(ids: readonly number[]): void {
    if (ids.length === 0) return;
    const remove = this.#database.prepare('DELETE FROM outbox WHERE id=?');
    this.transaction(() => {
      for (const id of ids) remove.run(id);
    });
  }

  commandResult(idempotencyKey: string): string | undefined {
    const row = this.#database.prepare(
      'SELECT result FROM command_ledger WHERE idempotency_key=?',
    ).get(idempotencyKey);
    return row ? text(row.result) : undefined;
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
  }

  activeLease(): boolean {
    const row = this.#database.prepare(
      `SELECT value FROM edge_metadata WHERE key='active_lease'`,
    ).get();
    return row ? text(row.value) === 'true' : false;
  }

  setActiveLease(active: boolean): void {
    this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES ('active_lease', ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(active ? 'true' : 'false');
  }

  worldDigest(homeId: string): string | undefined {
    const row = this.#database.prepare(
      'SELECT value FROM edge_metadata WHERE key=?',
    ).get(`world_digest:${homeId}`);
    return row ? text(row.value) : undefined;
  }

  setWorldDigest(homeId: string, digest: string): void {
    this.#database.prepare(`
      INSERT INTO edge_metadata(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(`world_digest:${homeId}`, digest);
  }

  enqueueWorldCommit(value: {
    readonly homeId: string;
    readonly baseRevision: number;
    readonly worldRevision: number;
    readonly archivePath: string;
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
    this.#database.prepare(`
      INSERT INTO world_commit_outbox(
        home_id, base_revision, world_revision, archive_path, created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(home_id, world_revision)
      DO UPDATE SET archive_path=excluded.archive_path
    `).run(
      value.homeId,
      value.baseRevision,
      value.worldRevision,
      value.archivePath,
      value.createdAt ?? Date.now(),
    );
    const row = this.#database.prepare(`
      SELECT id, home_id, base_revision, world_revision, archive_path, created_at
      FROM world_commit_outbox
      WHERE home_id=? AND world_revision=?
    `).get(value.homeId, value.worldRevision);
    if (!row) throw new Error('World commit could not be queued.');
    return pendingWorldCommit(row);
  }

  pendingWorldCommits(homeId?: string): PendingWorldCommit[] {
    const rows = homeId
      ? this.#database.prepare(`
          SELECT id, home_id, base_revision, world_revision, archive_path, created_at
          FROM world_commit_outbox
          WHERE home_id=?
          ORDER BY base_revision, id
        `).all(homeId)
      : this.#database.prepare(`
          SELECT id, home_id, base_revision, world_revision, archive_path, created_at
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
      return mobilePairing({...row, consumed_at: options.now});
    });
  }

  mobileSessionHome(tokenHash: string, now = Date.now()): string | undefined {
    const row = this.#database.prepare(`
      SELECT home_id FROM mobile_sessions
      WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?
    `).get(tokenHash, now);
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
      }
      return mobileSession({...row, revoked_at: row.revoked_at ?? now});
    });
  }

  revokeMobileSessions(homeId: string, now = Date.now()): number {
    const result = this.#database.prepare(`
      UPDATE mobile_sessions SET revoked_at=?
      WHERE home_id=? AND revoked_at IS NULL
    `).run(now, homeId);
    return Number(result.changes);
  }

  #upsertJson(
    table: 'cameras' | 'lights' | 'zones',
    homeId: string,
    id: string,
    value: unknown,
  ): void {
    this.#database.prepare(`
      INSERT INTO ${table}(home_id, id, body) VALUES (?, ?, ?)
      ON CONFLICT(home_id, id) DO UPDATE SET body=excluded.body
    `).run(homeId, id, JSON.stringify(value));
  }

  #jsonRows<T>(
    table: 'cameras' | 'lights' | 'zones',
    homeId: string,
  ): T[] {
    return this.#database.prepare(
      `SELECT body FROM ${table} WHERE home_id=? ORDER BY id`,
    ).all(homeId).map((row) => JSON.parse(text(row.body)) as T);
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

function pendingWorldCommit(
  row: Record<string, unknown>,
): PendingWorldCommit {
  return {
    id: integer(row.id),
    homeId: text(row.home_id),
    baseRevision: integer(row.base_revision),
    worldRevision: integer(row.world_revision),
    archivePath: text(row.archive_path),
    createdAt: integer(row.created_at),
  };
}

export function sqliteBoolean(value: SqlValue): boolean {
  return bool(value);
}
