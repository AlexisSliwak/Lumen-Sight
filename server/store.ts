import {fileURLToPath} from 'node:url';
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {Pool} from 'pg';
import {createClient, type RedisClientType} from 'redis';
import type {
  CameraStatus,
  EdgeStatus,
  HomeSummary,
  HouseholdRole,
  LightRuntimeState,
  RuntimeEvent,
  SectionOccupancy,
  ZoneRuntimeState,
} from '../shared/contracts.js';
import type {SessionClient} from '../shared/account.js';
import type {PasswordHash} from './security.js';
import {applyRecords, recordChanges, runtimeScope, type PersistedRow} from './control-records.js';
import {databasePoolConfig} from './database.js';
import {runMigrations} from './migration-runner.js';
import type {ServerConfig} from './config.js';
import type {AuthoredWorldConfiguration} from './world-configuration.js';

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly password: PasswordHash;
  readonly totpSecretCiphertext: string;
  readonly totpVerified: boolean;
  readonly recoveryCodeHashes: readonly string[];
  readonly disabled: boolean;
  readonly createdAt: string;
}

export interface HouseholdRecord {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface MembershipRecord {
  readonly userId: string;
  readonly householdId: string;
  readonly role: HouseholdRole;
}

export interface InvitationRecord {
  readonly id: string;
  readonly householdId: string;
  readonly email: string;
  readonly role: HouseholdRole;
  readonly codeHash: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface RefreshSessionRecord {
  readonly client?: SessionClient;
  readonly authenticatorReplacement?: {
    readonly id: string;
    readonly currentFactorHash: string;
    readonly totpSecretCiphertext: string;
    readonly recoveryCodeHashes: readonly string[];
    readonly expiresAt: string;
  };
  readonly lastAuthenticatorReplacementId?: string;
  readonly id: string;
  readonly userId: string;
  readonly refreshHash: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export interface DeviceAuthorizationRecord {
  // Staged desktop credentials have no authority until delivery is confirmed.
  readonly pendingSession?: RefreshSessionRecord;
  readonly confirmedSessionId?: string;
  readonly deviceCodeHash: string;
  readonly userCode: string;
  readonly userId: string | null;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export interface TotpChallengeRecord {
  readonly id: string;
  readonly userId: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export interface EdgePairingRecord {
  readonly id: string;
  readonly homeId: string;
  readonly codeHash: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export interface EdgeCredentialRecord {
  readonly edgeId: string;
  readonly homeId: string;
  readonly credentialHash: string;
  readonly publicKey: string;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export interface EdgeSequenceRecord {
  readonly edgeId: string;
  readonly homeId: string;
  readonly lastSequence: number;
  readonly snapshotDigest?: string;
}

export interface EdgeCommandRecord {
  /** False proves this mode has never been handed to a controller. Older records have no proof. */
  readonly dispatchStarted?: boolean;
  /** Retains request identity after a completed command's payload is compacted. */
  readonly payloadDigest?: string;
  readonly edgeId: string;
  readonly homeId: string;
  readonly idempotencyKey: string;
  readonly expectedConfigRevision: number;
  readonly command: {
    readonly action: string;
    readonly payload: unknown;
  };
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly result: unknown;
}

export interface HomeRecord {
  readonly summary: HomeSummary;
  readonly snapshotDigest: string | null;
  /** The ordered edge outbox may retry its last commit after global receipt eviction. */
  readonly publicationReceipt?: IdempotencyRecord | null;
  readonly heartbeatReceipts?: readonly IdempotencyRecord[];
  readonly lifecycleRequestedRevision?: number;
  readonly localPause?: {readonly revision: number; readonly reviewed: boolean} | null;
  readonly worldConfiguration?: AuthoredWorldConfiguration | null;
  readonly edge: EdgeStatus;
  readonly cameras: readonly CameraStatus[];
  readonly occupancy: readonly SectionOccupancy[];
  readonly zones: readonly ZoneRuntimeState[];
  readonly lights: readonly LightRuntimeState[];
  readonly discoveries: readonly {
    readonly discoveryId: string;
    readonly name: string;
    readonly manufacturer: string;
    readonly model: string;
    readonly profiles: readonly ('T' | 'S')[];
    readonly hostHint: string;
  }[];
  readonly events: readonly RuntimeEvent[];
}

export interface IdempotencyRecord {
  readonly userId: string;
  readonly scope: string;
  readonly key: string;
  readonly requestHash: string;
  readonly statusCode: number;
  readonly response: unknown;
  readonly event?: RuntimeEvent;
  readonly createdAt: string;
}

export function findEdgeReceipt(
  state: Pick<ControlState, 'idempotency'>,
  home: HomeRecord | undefined,
  edgeId: string,
  scope: string,
  key: string,
): IdempotencyRecord | undefined {
  const actor = `edge:${edgeId}`;
  const matches = (receipt: IdempotencyRecord) =>
    receipt.userId === actor && receipt.scope === scope && receipt.key === key;
  const publication = home?.publicationReceipt;
  if (home && publication && matches(publication) &&
      publication.event?.homeId === home.summary.id &&
      publication.event.worldRevision === home.summary.worldRevision) {
    return publication;
  }
  return home?.heartbeatReceipts?.find(matches) ?? state.idempotency.find(matches);
}

export interface AuditRecord {
  readonly id: string;
  readonly actorId: string;
  readonly householdId: string | null;
  readonly homeId: string | null;
  readonly action: string;
  readonly occurredAt: string;
  readonly metadata: unknown;
}

export interface ControlState {
  users: UserRecord[];
  households: HouseholdRecord[];
  memberships: MembershipRecord[];
  invitations: InvitationRecord[];
  refreshSessions: RefreshSessionRecord[];
  deviceAuthorizations: DeviceAuthorizationRecord[];
  totpChallenges: TotpChallengeRecord[];
  edgePairings: EdgePairingRecord[];
  edgeCredentials: EdgeCredentialRecord[];
  edgeSequences: EdgeSequenceRecord[];
  edgeCommands: EdgeCommandRecord[];
  homes: HomeRecord[];
  idempotency: IdempotencyRecord[];
  audit: AuditRecord[];
}

export function emptyControlState(): ControlState {
  return {
    users: [],
    households: [],
    memberships: [],
    invitations: [],
    refreshSessions: [],
    deviceAuthorizations: [],
    totpChallenges: [],
    edgePairings: [],
    edgeCredentials: [],
    edgeSequences: [],
    edgeCommands: [],
    homes: [],
    idempotency: [],
    audit: [],
  };
}

interface StoredState {
  readonly state: ControlState;
  readonly version: number;
}

export interface StatePersistence {
  initialize(): Promise<void>;
  /** Omit unchanged snapshots when refreshing. */
  changes?(version: number, base: ControlState): Promise<StoredState | undefined>;
  load(afterVersion?: number): Promise<StoredState | undefined>;
  save(state: ControlState, expectedVersion: number, prior?: ControlState, edgeId?: string): Promise<number>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

export class MemoryStatePersistence implements StatePersistence {
  #state: ControlState | undefined;
  #version = 0;

  async initialize(): Promise<void> {}

  changes(version: number) {
    return this.load(version);
  }

  async load(afterVersion?: number): Promise<StoredState | undefined> {
    return this.#state && (afterVersion === undefined || this.#version > afterVersion)
      ? {state: structuredClone(this.#state), version: this.#version}
      : undefined;
  }

  async save(state: ControlState, expectedVersion: number): Promise<number> {
    if (expectedVersion !== this.#version) {
      throw new StateVersionConflict();
    }
    // Repository commits are immutable before save. Direct persistence
    // callers can still pass mutable or only shallow-frozen snapshots.
    this.#state = frozenRecords.get(state) ? state : structuredClone(state);
    this.#version += 1;
    return this.#version;
  }

  async ready(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

// Only a direct repository read owns its snapshot. Public loads stay writable.
const initialSnapshot = Symbol('initialSnapshot');

export class PostgresStatePersistence implements StatePersistence {
  readonly #pool: Pool;

  constructor(databaseUrl: string, options: {
    readonly pool?: Pool;
    readonly onError?: (error: Error) => void;
    readonly environment?: ServerConfig['environment'];
  } = {}) {
    this.#pool = options.pool ?? new Pool({
      ...databasePoolConfig(databaseUrl, options.environment ?? 'production'),
      max: 10,
    });
    // Idle connections emit errors outside a query promise. Keep those failures
    // observable without turning a recoverable outage into a process crash.
    this.#pool.on('error', options.onError ?? (() => {}));
  }

  async initialize(): Promise<void> {
    // Direct development starts and production entrypoints use the same
    // serialized migrations. Already migrated databases apply no SQL twice.
    await runMigrations(this.#pool, fileURLToPath(new URL('./migrations', import.meta.url)));
  }

  load(afterVersion?: number) {
    return this.#read(afterVersion, undefined);
  }

  async [initialSnapshot]() {
    const loaded = await this.#read(undefined, undefined);
    if (loaded) {
      // Retain whole journals and the fields of each home. Registering every
      // historical row separately costs more than reading the history once.
      const {homes, ...collections} = loaded.state;
      for (const rows of Object.values(collections)) freezeParsedRecord(rows, 1);
      for (const home of homes) freezeParsedRecord(home);
      freezeRecord(loaded.state);
    }
    return loaded;
  }

  changes(version: number, base: ControlState) {
    return this.#read(version, base);
  }

  async #read(afterVersion: number | undefined, base: ControlState | undefined): Promise<StoredState | undefined> {
    // One statement snapshot covers both the clock and its changed rows. A
    // replica that missed intermediate commits needs only the latest values.
    const result = await this.#pool.query<PersistedRow>(
      `WITH head AS (
         SELECT version, sizes FROM control_state WHERE singleton
       )
       SELECT version AS revision, 'sizes' AS collection, '' AS owner, 0 AS ordinal,
              CASE WHEN version > $1 THEN sizes::text END AS body FROM head
       UNION ALL
       SELECT revision, collection, owner, ordinal, body::text
       FROM control_records WHERE revision > $2 AND EXISTS (SELECT FROM head WHERE version > $1)`,
      [afterVersion ?? -1, base ? afterVersion : -1],
    );
    const version = Number(result.rows.find(row => row.collection === 'sizes')?.revision);
    if (!Number.isSafeInteger(version) || version < 0) throw new Error('Invalid repository version.');
    if (afterVersion !== undefined && version <= afterVersion) {
      if (base && version < afterVersion) throw new Error('Repository version regressed.');
      return undefined;
    }
    // Parse once here so only fresh JSON gets the fast freeze. A driver or
    // custom adapter can otherwise supply accessors or mutable built-ins.
    const warm = base && frozenRecords.get(base);
    const rows = result.rows.map(row => {
      if (typeof row.body !== 'string') throw new Error('Missing persisted record body.');
      const body: unknown = JSON.parse(row.body);
      if (warm && body && typeof body === 'object') freezeParsedRecord(body);
      return {...row, body};
    });
    return {state: applyRecords(base ?? emptyControlState(), rows), version};
  }

  async save(state: ControlState, expectedVersion: number, prior?: ControlState, edgeId?: string): Promise<number> {
    const base = prior ?? (await this.load())?.state;
    if (!base) throw new StateVersionConflict();
    const changes = recordChanges(base, state);
    // A replay found after a conflict needs fresh authority but no new revision.
    if (edgeId && !changes.entries.length && !changes.trim.length) {
      const current = await this.#pool.query(
        'SELECT version FROM control_state WHERE singleton AND version = $1', [expectedVersion]);
      if (current.rowCount === 1) return expectedVersion;
      throw new StateVersionConflict();
    }
    const scope = edgeId ? runtimeScope(changes, base, edgeId) : undefined;
    // Every write depends on the successful compare-and-swap. An empty
    // advanced relation means a concurrent writer won and no records change.
    const result = await this.#pool.query<{version: string}>(
      `WITH locked AS MATERIALIZED (
         SELECT version, shared_version FROM control_state WHERE singleton LIMIT 1 FOR UPDATE
       ), disjoint AS (
         SELECT d.home_id FROM control_records d, locked
         WHERE locked.shared_version <= $1 AND d.home_id = $5 AND d.revision <= $1
         FOR UPDATE OF d
       ), advanced AS (
         UPDATE control_state c
         SET sizes = $2::jsonb, version = c.version + 1, updated_at = NOW(),
             shared_version = CASE WHEN $5::text IS NULL THEN c.version + 1 ELSE c.shared_version END
         FROM locked
         WHERE c.singleton AND (locked.version = $1 OR (locked.version > $1 AND EXISTS (SELECT FROM disjoint)))
         RETURNING c.version
       ), tails AS MATERIALIZED (
         SELECT q.name, COALESCE((
           SELECT ordinal + 1 FROM control_records d WHERE d.collection = q.name AND d.owner = ''
           ORDER BY ordinal DESC LIMIT 1
         ), 0) AS start
         FROM (VALUES ('audit'), ('idempotency')) AS q(name)
       ), trimmed AS (
         DELETE FROM control_records d USING advanced,
           jsonb_to_recordset($3::jsonb) AS t(collection text, owner text, first bigint, "end" bigint, keep bigint)
           LEFT JOIN tails ON tails.name = t.collection
         WHERE d.collection = t.collection AND d.owner = t.owner
           AND (d.ordinal < COALESCE(t.first, tails.start - t.keep) OR d.ordinal >= t."end")
       ), edited AS (
         INSERT INTO control_records(collection, owner, ordinal, revision, body)
         SELECT r.collection, r.owner, r.ordinal + COALESCE(tails.start, 0), advanced.version, r.body
         FROM advanced,
           json_to_recordset($4::json) AS r(collection text, owner text, ordinal bigint, body json)
           LEFT JOIN tails ON tails.name = r.collection
         ON CONFLICT (collection, owner, ordinal) DO UPDATE
           SET revision = excluded.revision, body = excluded.body
       )
       SELECT version FROM advanced`,
      [expectedVersion, JSON.stringify(changes.sizes), JSON.stringify(changes.trim), JSON.stringify(changes.entries), scope ?? null],
    );
    const version = result.rows[0]?.version;
    if (version === undefined) throw new StateVersionConflict();
    return Number(version);
  }

  async ready(): Promise<boolean> {
    try {
      const result = await this.#pool.query('SELECT version, shared_version FROM control_state WHERE singleton');
      return result.rowCount === 1;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

// Unchanged, immutable authorization lists need checking only at the next
// expiry. Never cache mutable drafts or let the cache retain discarded lists.
const expiry = new WeakMap<readonly {readonly expiresAt: string}[], number>();

function unexpired<T extends {readonly expiresAt: string}>(records: T[], now: number): T[] {
  if ((expiry.get(records) ?? -Infinity) > now) return records;
  let first = Infinity;
  const remaining = records.filter((record) => {
    const deadline = Date.parse(record.expiresAt);
    if (!(deadline > now)) return false;
    first = Math.min(first, deadline);
    return true;
  });
  if (remaining.length !== records.length) return remaining;
  if (frozenRecords.get(records)) expiry.set(records, first);
  return records;
}

export function withoutAuthenticatorReplacement(session: RefreshSessionRecord): RefreshSessionRecord {
  const {authenticatorReplacement: _pending, ...rest} = session;
  return rest;
}

function unexpiredSessions(records: RefreshSessionRecord[], now: number) {
  if ((expiry.get(records) ?? -Infinity) > now) return records;
  const live = unexpired(records, now);
  let first = expiry.get(live) ?? Infinity;
  let updated: RefreshSessionRecord[] | undefined;
  // Include the short-lived setup deadline in the immutable session list's cache.
  for (const [index, session] of live.entries()) {
    const pending = session.authenticatorReplacement;
    if (!pending) continue;
    const deadline = Date.parse(pending.expiresAt);
    if (session.revokedAt !== null || !(deadline > now)) {
      updated ??= live.slice();
      updated[index] = withoutAuthenticatorReplacement(session);
    } else {
      first = Math.min(first, deadline);
    }
  }
  if (updated) expiry.delete(live);
  else if (frozenRecords.get(live)) expiry.set(live, first);
  return updated ?? live;
}

/** Expired credentials cannot authorize a request; discard them on durable writes.
 * Keep unexpired consumed/revoked records and independent idempotency receipts.
 */
export function pruneExpiredAuthorizations(state: ControlState, now: number): void {
  state.refreshSessions = unexpiredSessions(state.refreshSessions, now);
  state.deviceAuthorizations = unexpired(state.deviceAuthorizations, now);
  state.totpChallenges = unexpired(state.totpChallenges, now);
  state.invitations = unexpired(state.invitations, now);
  state.edgePairings = unexpired(state.edgePairings, now);
}

export function edgeCommandPayloadDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload) ?? 'undefined').digest('base64url');
}

const compacted = new WeakSet<readonly EdgeCommandRecord[]>();
const dispatchQueues = new WeakMap<readonly EdgeCommandRecord[], {
  pending: EdgeCommandRecord[];
  scanned: number;
}>();

// Stop scanning at a ready head. Leases, ownership and sent heads stay live.
function* pendingCommands(commands: readonly EdgeCommandRecord[]) {
  let queue = dispatchQueues.get(commands);
  if (!queue) {
    queue = {pending: [], scanned: 0};
    dispatchQueues.set(commands, queue);
  }
  yield* queue.pending;
  while (queue.scanned < commands.length) {
    const command = commands[queue.scanned++];
    if (command?.completedAt === null) {
      queue.pending.push(command);
      yield command;
    }
  }
}

/** Keep permanent retry identities without copying completed catalog snapshots. */
export function compactCompletedEdgeCommands(state: ControlState): void {
  const commands = state.edgeCommands;
  if (compacted.has(commands)) return;
  if (!commands.some(record => record.completedAt !== null && record.payloadDigest === undefined)) {
    if (frozenRecords.get(commands)) compacted.add(commands);
    return;
  }
  state.edgeCommands = commands.map((record) => {
    if (record.completedAt === null || record.payloadDigest !== undefined) return record;
    const result = record.result;
    const failed = typeof result === 'object' && result !== null &&
      'ok' in result && result.ok === false;
    return {...record,
      payloadDigest: edgeCommandPayloadDigest(record.command.payload),
      command: {action: record.command.action, payload: null},
      result: {ok: !failed},
    };
  });
}

export interface EdgeDispatchSnapshot {
  readonly homeId: string;
  readonly edge: EdgeStatus;
  readonly commands: readonly EdgeCommandRecord[];
  readonly awaitingReceipt?: true;
}

/** Data needed to authenticate a user and read one property's runtime. */
export type RuntimeHomeRecord = Pick<HomeRecord,
  'summary' | 'edge' | 'cameras' | 'occupancy' | 'zones' | 'lights'>;

export type HomeAccessState<Home extends Pick<HomeRecord, 'summary'> = HomeRecord> =
  Pick<ControlState, 'users' | 'refreshSessions' | 'memberships'> & {homes: Home[]};

export type ActivationHome = Pick<HomeRecord, 'summary' | 'edge' | 'lights' | 'cameras' | 'worldConfiguration'>;

export type WorldHome = Pick<HomeRecord, 'summary' | 'edge' | 'snapshotDigest'>;

function worldHeader({summary, edge, snapshotDigest}: HomeRecord): WorldHome {
  return {summary, edge, snapshotDigest};
}

/** Hot edge writes can replace records but never mutate a retained object.
 * This permits structural sharing of immutable journals across queued reads. */
export type EdgeDraft = Pick<ControlState, 'homes' | 'audit' | 'idempotency'> &
  Readonly<Pick<ControlState, 'edgeCredentials' | 'edgeCommands' | 'edgeSequences'>>;

// Only verified plain data can be shared. A shallow freeze does not
// protect accessors, typed arrays or objects with mutable internal slots.
const frozenRecords = new WeakMap<object, boolean>();

// A private JSON.parse result is an acyclic tree of ordinary data slots.
// Hydrating a home replaces its envelope to attach events. Remember the
// row and its direct fields, including the authored world and catalogs.
function freezeParsedRecord(value: object, depth = 0): void {
  const children: readonly unknown[] = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    if (child && typeof child === 'object') freezeParsedRecord(child, depth + 1);
  }
  Object.freeze(value);
  if (depth <= 1) frozenRecords.set(value, true);
}

function freezeRecord(value: unknown, root = true): boolean {
  if (value === null || typeof value !== 'object') {
    return typeof value !== 'function' && typeof value !== 'symbol';
  }
  const known = frozenRecords.get(value);
  if (known !== undefined) return known;
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  // Cache roots, lists and revisited objects. Fresh nested records need no
  // permanent entry. A cycle returns to an already frozen object, so mark
  // that visit incomplete until all its children have been verified.
  const remember = root || array || Object.isFrozen(value);
  Object.freeze(value);
  if (remember) frozenRecords.set(value, false);
  let immutable = true;
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !property?.enumerable ||
        !('value' in property) || !freezeRecord(property.value, false)) {
      immutable = false;
    }
  }
  if (remember && immutable) frozenRecords.set(value, true);
  return immutable;
}

// Normalize changed lists to data slots. Rows shared with a verified list
// need no further descriptor checks, even after a history evicts its head.
function freezeRows<T>(rows: T[], prior: T[], prepare?: (row: T, previous: T) => T): T[];
function freezeRows<T>(rows: readonly T[], prior: readonly T[]): readonly T[];
function freezeRows<T>(
  rows: readonly T[], prior: readonly T[], prepare?: (row: T, previous: T) => T,
): readonly T[] {
  if (rows === prior || frozenRecords.get(rows) || !frozenRecords.get(prior)) return rows;
  Object.freeze(rows);
  const next = [...rows];
  const offset = next[0] !== prior[0] && next[0] === prior[1] ? 1 : 0;
  let identical = offset === 0 && next.length === prior.length;
  let immutable = true;
  for (let i = 0; i < next.length; ++i) {
    const row = next[i];
    const previous = prior[i + offset];
    if (row === previous) continue;
    identical = false;
    if (prepare && row && previous) next[i] = prepare(row, previous);
    if (!freezeRecord(next[i], false)) immutable = false;
  }
  if (identical) return prior;
  Object.freeze(next);
  frozenRecords.set(next, immutable);
  return next;
}

function freezeCollections(next: ControlState, prior: ControlState): void {
  next.homes = freezeRows(next.homes, prior.homes, (home, previous) => {
    if (home.summary.id !== previous.summary.id) return home;
    // Partial telemetry rebuilds a catalog but retains the unchanged rows.
    return {
      ...home,
      cameras: freezeRows(home.cameras, previous.cameras),
      lights: freezeRows(home.lights, previous.lights),
      occupancy: freezeRows(home.occupancy, previous.occupancy),
      zones: freezeRows(home.zones, previous.zones),
      events: freezeRows(home.events, previous.events),
    };
  });
  next.users = freezeRows(next.users, prior.users);
  next.households = freezeRows(next.households, prior.households);
  next.memberships = freezeRows(next.memberships, prior.memberships);
  next.invitations = freezeRows(next.invitations, prior.invitations);
  next.refreshSessions = freezeRows(next.refreshSessions, prior.refreshSessions);
  next.deviceAuthorizations = freezeRows(next.deviceAuthorizations, prior.deviceAuthorizations);
  next.totpChallenges = freezeRows(next.totpChallenges, prior.totpChallenges);
  next.edgePairings = freezeRows(next.edgePairings, prior.edgePairings);
  next.edgeCredentials = freezeRows(next.edgeCredentials, prior.edgeCredentials);
  next.edgeSequences = freezeRows(next.edgeSequences, prior.edgeSequences);
  next.edgeCommands = freezeRows(next.edgeCommands, prior.edgeCommands);
  next.audit = freezeRows(next.audit, prior.audit);
  next.idempotency = freezeRows(next.idempotency, prior.idempotency);
}

function protectedSnapshot(state: ControlState): ControlState {
  if (freezeRecord(state)) return state;
  // Structured cloning drops accessors and hidden properties. Mutable values
  // such as Date and binary views must stay private to this caller.
  const copy = structuredClone(state);
  freezeRecord(copy);
  return copy;
}

/** Commands replace immutable records. Retain unrelated histories by reference
 * even during actor reauthorization and replay. */
function commandDraft(base: ControlState, homeId: string | undefined, now: number): ControlState {
  const draft = {...base};
  // Prune by replacement before copying so unchanged lists keep their expiry cache.
  pruneExpiredAuthorizations(draft, now);
  for (const [name, records] of Object.entries(draft)) {
    if (name === 'homes' && homeId !== undefined) continue;
    Object.assign(draft, {[name]: [...records]});
  }
  if (homeId !== undefined) draft.homes = base.homes.filter(home => home.summary.id === homeId);
  return draft;
}

/** Only expose the selected writer's records. Keep untouched writers in
 * their original order when a queue changes or its first cursor is created. */
function edgeRows<T extends EdgeCommandRecord | EdgeSequenceRecord>(base: T[], matches: (row: T) => boolean) {
  let edits: T[] | undefined;
  return {
    get records() { return edits ??= base.filter(matches); },
    merge() {
      if (!edits) return base;
      if (!edits.every(matches)) {
        throw new Error('Edge records belong to a different property.');
      }
      const merged: T[] = [];
      let next = 0;
      for (const row of base) {
        const record = matches(row) ? edits[next++] : row;
        if (record) merged.push(record);
      }
      return merged.concat(edits.slice(next));
    },
  };
}

async function updateEdge<T>(
  base: ControlState, edgeId: string, operation: (draft: EdgeDraft) => T | Promise<T>,
) {
  const selected = base.homes.find(candidate => candidate.edge.id === edgeId);
  // Ordinary sensor traffic touches neither the command log nor the account
  // journals. Materialize these lists only when an operation actually needs them.
  let audit: AuditRecord[] | undefined;
  let idempotency: IdempotencyRecord[] | undefined;
  const matches = (row: {edgeId: string; homeId: string}) =>
    row.edgeId === edgeId && row.homeId === selected?.summary.id;
  const commands = edgeRows(base.edgeCommands, matches);
  const sequences = edgeRows(base.edgeSequences, matches);
  const edit: EdgeDraft = {
    homes: selected ? [selected] : [],
    edgeCredentials: base.edgeCredentials.filter(matches),
    get edgeSequences() { return sequences.records; },
    get audit() { return audit ??= [...base.audit]; },
    set audit(records) { audit = records; },
    get idempotency() { return idempotency ??= [...base.idempotency]; },
    set idempotency(records) { idempotency = records; },
    get edgeCommands() { return commands.records; },
  };
  Object.freeze(edit.edgeCredentials);
  const result = await operation(edit);
  const home = edit.homes[0];
  if (edit.homes.length !== 1 || !home || home.edge.id !== edgeId || selected?.summary.id !== home.summary.id ||
      home.edge.homeId !== home.summary.id || home.summary.householdId !== selected.summary.householdId) {
    throw new Error('Edge mutation cannot change property ownership.');
  }
  const draft = {...base, homes: base.homes.map(item => item === selected ? home : item),
    edgeCommands: commands.merge(), edgeSequences: sequences.merge(),
    audit: audit ?? base.audit, idempotency: idempotency ?? base.idempotency};
  pruneExpiredAuthorizations(draft, Date.now());
  return {draft, result, edgeId};
}

// Overriding loaders can retain mutable aliases, even when they call super.
function usesBuiltinReader(store: StatePersistence) {
  const prototype: unknown = Object.getPrototypeOf(store);
  return (prototype === MemoryStatePersistence.prototype || prototype === PostgresStatePersistence.prototype) &&
    !Object.hasOwn(store, 'load') && !Object.hasOwn(store, 'changes');
}

export class ControlRepository {
  readonly #persistence: StatePersistence;
  #state: ControlState = emptyControlState();
  #version = 0;
  #privateJournal: readonly EdgeCommandRecord[] | undefined;
  #tail: Promise<void> = Promise.resolve();
  #pendingRefresh: {tail: Promise<void>; work: Promise<void>} | undefined;

  constructor(persistence: StatePersistence = new MemoryStatePersistence()) {
    this.#persistence = persistence;
  }

  async initialize(): Promise<void> {
    const store = this.#persistence;
    await store.initialize();
    const loaded = store instanceof PostgresStatePersistence && usesBuiltinReader(store)
      ? await store[initialSnapshot]() : await store.load();
    this.#adopt(loaded?.state ?? emptyControlState(), loaded?.version ?? 0);
  }

  #adopt(state: ControlState, version: number): void {
    this.#state = state;
    this.#version = version;
    this.#privateJournal = usesBuiltinReader(this.#persistence) ? state.edgeCommands : undefined;
  }

  read<T>(operation: (state: ControlState) => T): T {
    return operation(structuredClone(this.#state));
  }

  /** Authorize and select synchronously against immutable records. Only the
   * result is detached. Scoped callers never see another property's home. */
  project<T>(homeId: string | undefined, operation: (state: ControlState) => T): T {
    const snapshot = protectedSnapshot(this.#state);
    const homes = homeId === undefined ? snapshot.homes
      : snapshot.homes.filter(home => home.summary.id === homeId);
    return structuredClone(operation({...snapshot, homes}));
  }

  userByEmail(email: string): UserRecord | undefined {
    return structuredClone(this.#state.users.find((user) => user.email === email));
  }

  /** A lookup hint only: callers must still authenticate and match the actor. */
  hasIdempotency(scope: string, key: string): boolean {
    return this.#state.idempotency.some((receipt) => receipt.scope === scope && receipt.key === key);
  }

  #accessRecords() {
    const {users, refreshSessions, memberships} = this.#state;
    return {users, refreshSessions, memberships};
  }

  accountDirectory(): Pick<ControlState, 'users' | 'refreshSessions' | 'memberships' | 'households'> {
    return structuredClone({...this.#accessRecords(), households: this.#state.households});
  }

  homeDirectory(): HomeAccessState<Pick<HomeRecord, 'summary' | 'edge'>> {
    const homes = this.#state.homes.map(({summary, edge}) => ({summary, edge}));
    return structuredClone({...this.#accessRecords(), homes});
  }

  worldAccess(homeId: string): HomeAccessState<WorldHome> {
    const home = this.#state.homes.find((candidate) => candidate.summary.id === homeId);
    return structuredClone({...this.#accessRecords(), homes: home ? [worldHeader(home)] : []});
  }

  edgeAccess(edgeId: string): Pick<ControlState, 'edgeCredentials'> & {homes: WorldHome[]} {
    const edgeCredentials = this.#state.edgeCredentials.filter((record) => record.edgeId === edgeId);
    const homes = this.#state.homes.filter((home) => home.edge.id === edgeId).map(worldHeader);
    return structuredClone({edgeCredentials, homes});
  }

  edgeIdForCredentialHash(hash: string): string | undefined {
    return this.#state.edgeCredentials.find((record) =>
      record.credentialHash === hash && record.revokedAt === null)?.edgeId;
  }

  edgeReceipt(edgeId: string, scope: string, key: string): IdempotencyRecord | undefined {
    const home = this.#state.homes.find((candidate) => candidate.edge.id === edgeId);
    return structuredClone(findEdgeReceipt(this.#state, home, edgeId, scope, key));
  }

  /** Preserve detached reads without copying unrelated properties or journals. */
  readHome<T>(homeId: string, operation: (state: HomeAccessState) => T): T {
    const home = this.#state.homes.find((candidate) => candidate.summary.id === homeId);
    return operation(structuredClone({
      ...this.#accessRecords(),
      homes: home ? [home] : [],
    }));
  }

  /** Commissioning needs authored topology, but no event, discovery or command journals. */
  activationAccess(homeId: string): HomeAccessState<ActivationHome> {
    const home = this.#state.homes.find((candidate) => candidate.summary.id === homeId);
    return structuredClone({...this.#accessRecords(), homes: home ? [{
      summary: home.summary, edge: home.edge, cameras: home.cameras, lights: home.lights,
      worldConfiguration: home.worldConfiguration ?? null,
    }] : []});
  }

  /** Latest runtime snapshots do not consume retained replay or authored data. */
  readHomeRuntime<T>(homeId: string, operation: (state: HomeAccessState<RuntimeHomeRecord>) => T): T {
    const home = this.#state.homes.find((candidate) => candidate.summary.id === homeId);
    const runtime = home && {
      summary: home.summary, edge: home.edge, cameras: home.cameras,
      occupancy: home.occupancy, zones: home.zones, lights: home.lights,
    };
    return operation(structuredClone({
      ...this.#accessRecords(),
      homes: runtime ? [runtime] : [],
    }));
  }

  /** Limit each projection to what its socket can dispatch in this turn. */
  edgeDispatch(
    edgeIds: readonly string[],
    limitPerEdge = Infinity,
    sent?: ReadonlyMap<string, string>,
  ): Map<string, EdgeDispatchSnapshot> {
    const requested = new Set(edgeIds);
    const snapshots = new Map<string, {
      homeId: string; edge: EdgeStatus; commands: EdgeCommandRecord[]; awaitingReceipt?: true;
    }>();
    if (requested.size === 0) return snapshots;
    for (const home of this.#state.homes) {
      const edgeId = home.edge.id;
      if (edgeId && requested.has(edgeId) && !snapshots.has(edgeId)) {
        snapshots.set(edgeId, {homeId: home.summary.id, edge: home.edge, commands: []});
      }
    }
    let remaining = snapshots.size;
    if (!remaining || !(limitPerEdge > 0)) return structuredClone(snapshots);
    // Avoid traversing or freezing unrelated payloads on a cold load.
    const journal = this.#state.edgeCommands;
    const candidates = frozenRecords.get(journal) || journal === this.#privateJournal
      ? pendingCommands(journal) : journal;
    for (const command of candidates) {
      if (command.completedAt !== null) continue;
      const snapshot = snapshots.get(command.edgeId);
      if (!snapshot || snapshot.awaitingReceipt || command.homeId !== snapshot.homeId ||
          snapshot.commands.length >= limitPerEdge) continue;
      // A sent head still blocks every later revision. Return its lease but
      // leave the potentially complete home.sync payload in the repository.
      if (!snapshot.commands.length && sent?.get(command.edgeId) === command.idempotencyKey) {
        snapshot.awaitingReceipt = true;
      } else {
        snapshot.commands.push(command);
      }
      if ((snapshot.awaitingReceipt || snapshot.commands.length >= limitPerEdge) && --remaining === 0) break;
    }
    return structuredClone(snapshots);
  }

  /** Re-resolve the edge on each attempt. The operation must authenticate its
   * credential and verify lease and revision before accepting any update. */
  mutateEdge<T>(edgeId: string, operation: (draft: EdgeDraft) => T | Promise<T>): Promise<T> {
    return this.#write(base => updateEdge(protectedSnapshot(base), edgeId, operation));
  }

  mutateCommand<T>(homeId: string | undefined, operation: (draft: ControlState) => T | Promise<T>): Promise<T> {
    return this.#write(async state => {
      const base = protectedSnapshot(state);
      const draft = commandDraft(base, homeId, Date.now());
      const result = await operation(draft);
      if (homeId !== undefined) {
        const home = draft.homes[0];
        if (!home || home.summary.id !== homeId || draft.homes.length !== 1) {
          throw new Error('Property commands cannot change property identity.');
        }
        draft.homes = base.homes.map(item => item.summary.id === homeId ? home : item);
      }
      return {draft, result};
    });
  }

  mutate<T>(operation: (draft: ControlState) => T | Promise<T>): Promise<T> {
    return this.#write(async base => {
      const draft = structuredClone(base);
      pruneExpiredAuthorizations(draft, Date.now());
      const result = await operation(draft);
      return {draft, result};
    });
  }

  async #changes(version: number, base: ControlState): Promise<StoredState | undefined> {
    const loaded = await this.#persistence.changes?.(version, base);
    if (!loaded || !frozenRecords.get(base)) return loaded;
    // A replica can append one row to a long, already verified history.
    // Keep the loader's outer snapshot intact, even when it is frozen.
    const state = {...loaded.state};
    freezeCollections(state, base);
    // Another refresh can follow without an intervening projection.
    freezeRecord(state);
    return {state, version: loaded.version};
  }

  async #write<T>(
    operation: (base: ControlState) => Promise<{draft: ControlState; result: T; edgeId?: string}>,
  ): Promise<T> {
    const turn = Promise.withResolvers<void>();
    const previous = this.#tail;
    this.#tail = previous.then(() => turn.promise);
    await previous;
    try {
      for (let attempt = 0; attempt < 8; ++attempt) {
        const cached = {state: this.#state, version: this.#version};
        const loaded = this.#persistence.changes
          ? await this.#changes(cached.version, cached.state) ?? cached
          : await this.#persistence.load() ?? {state: emptyControlState(), version: 0};
        const {draft, result, edgeId} = await operation(loaded.state);
        compactCompletedEdgeCommands(draft);
        freezeCollections(draft, loaded.state);
        // A callback can retain its draft. Protect the refresh base before I/O.
        const committed = protectedSnapshot(draft);
        if (frozenRecords.get(committed.edgeCommands)) compacted.add(committed.edgeCommands);
        try {
          const saved = await this.#persistence.save(committed, loaded.version, loaded.state, edgeId);
          // A runtime-only write may commit after unrelated homes advanced.
          // Never mark a cache current until it includes those commits too.
          const merged = saved > loaded.version + 1
            ? await this.#changes(loaded.version, loaded.state) : undefined;
          if (saved > loaded.version + 1 && (!merged || merged.version < saved)) {
            throw new Error('A concurrent commit could not be refreshed.');
          }
          if ((merged?.version ?? saved) > this.#version) {
            this.#adopt(merged?.state ?? committed, merged?.version ?? saved);
          }
          return result;
        } catch (error) {
          if (!(error instanceof StateVersionConflict)) throw error;
        }
      }
      throw new Error('Control state changed too frequently; retry the request.');
    } finally {
      turn.resolve();
    }
  }

  refresh(): Promise<void> {
    const tail = this.#tail;
    if (this.#pendingRefresh?.tail === tail) return this.#pendingRefresh.work;
    const work = tail.then(async () => {
      // Batch waiting readers, never readers arriving after the query starts:
      // a later request may need to observe a newly committed remote change.
      if (this.#pendingRefresh?.work === work) this.#pendingRefresh = undefined;
      const loaded = this.#persistence.changes
        ? await this.#changes(this.#version, this.#state)
        : await this.#persistence.load(this.#version);
      if (loaded && loaded.version > this.#version) {
        this.#adopt(loaded.state, loaded.version);
      }
    });
    this.#pendingRefresh = {tail, work};
    return work;
  }

  ready(): Promise<boolean> {
    return this.#persistence.ready();
  }

  async close(): Promise<void> {
    await this.#tail;
    await this.#persistence.close();
  }
}

class StateVersionConflict extends Error {
  constructor() {
    super('Control state version conflict.');
    this.name = 'StateVersionConflict';
  }
}

export interface EventBus {
  initialize(): Promise<void>;
  publish(event: RuntimeEvent): Promise<void>;
  subscribe(listener: (event: RuntimeEvent) => void): Promise<() => Promise<void>>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

export class MemoryEventBus implements EventBus {
  readonly #events = new EventEmitter();

  async initialize(): Promise<void> {}

  async publish(event: RuntimeEvent): Promise<void> {
    this.#events.emit('runtime', structuredClone(event));
  }

  async subscribe(
    listener: (event: RuntimeEvent) => void,
  ): Promise<() => Promise<void>> {
    this.#events.on('runtime', listener);
    return async () => {
      this.#events.off('runtime', listener);
    };
  }

  async ready(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.#events.removeAllListeners();
  }
}

export class RedisEventBus implements EventBus {
  readonly #publisher: RedisClientType;
  readonly #subscriber: RedisClientType;
  readonly #events = new EventEmitter();

  constructor(redisUrl: string, options: {
    readonly client?: RedisClientType;
    readonly onError?: (error: Error) => void;
  } = {}) {
    this.#publisher = options.client ?? createClient({url: redisUrl});
    this.#subscriber = this.#publisher.duplicate();
    const onError = options.onError ?? (() => {});
    this.#publisher.on('error', onError);
    this.#subscriber.on('error', onError);
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.#publisher.connect(),
      this.#subscriber.connect(),
    ]);
    await this.#subscriber.subscribe('lumen:runtime', (message) => {
      try {
        this.#events.emit('runtime', JSON.parse(message) as RuntimeEvent);
      } catch {
        // Ignore malformed messages from an untrusted/shared Redis channel.
      }
    });
  }

  async publish(event: RuntimeEvent): Promise<void> {
    await this.#publisher.publish('lumen:runtime', JSON.stringify(event));
  }

  async subscribe(
    listener: (event: RuntimeEvent) => void,
  ): Promise<() => Promise<void>> {
    this.#events.on('runtime', listener);
    return async () => {
      this.#events.off('runtime', listener);
    };
  }

  async ready(): Promise<boolean> {
    return this.#publisher.isReady && this.#subscriber.isReady;
  }

  async close(): Promise<void> {
    this.#events.removeAllListeners();
    if (this.#subscriber.isOpen) this.#subscriber.destroy();
    if (this.#publisher.isOpen) this.#publisher.destroy();
  }
}

export interface SnapshotStore {
  initialize(): Promise<void>;
  put(content: Uint8Array): Promise<string>;
  get(digest: string): Promise<Uint8Array | undefined>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

export interface RateLimiter {
  initialize(): Promise<void>;
  limited(key: string, maximum: number, windowSeconds: number): Promise<boolean>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

export class MemoryRateLimiter implements RateLimiter {
  readonly #values = new Map<string, {count: number; expiresAt: number}>();
  #nextSweepAt = 0;

  /** Retained windows, including expired entries awaiting the next request. */
  get retainedKeyCount(): number {
    return this.#values.size;
  }

  async initialize(): Promise<void> {}

  async limited(
    key: string,
    maximum: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const now = Date.now();
    if (now >= this.#nextSweepAt) {
      for (const [entryKey, entry] of this.#values) {
        if (entry.expiresAt <= now) this.#values.delete(entryKey);
      }
      this.#nextSweepAt = now + 1_000;
    }
    const current = this.#values.get(key);
    if (!current || current.expiresAt <= now) {
      this.#values.set(key, {
        count: 1,
        expiresAt: now + windowSeconds * 1000,
      });
      return false;
    }
    current.count += 1;
    return current.count > maximum;
  }

  async ready(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.#values.clear();
  }
}

export class RedisRateLimiter implements RateLimiter {
  readonly #client: RedisClientType;

  constructor(redisUrl: string, options: {
    readonly client?: RedisClientType;
    readonly onError?: (error: Error) => void;
  } = {}) {
    this.#client = options.client ?? createClient({url: redisUrl});
    this.#client.on('error', options.onError ?? (() => {}));
  }

  async initialize(): Promise<void> {
    await this.#client.connect();
  }

  async limited(
    key: string,
    maximum: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const value = await this.#client.eval(
      `local value = redis.call('INCR', KEYS[1])
       if value == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
       return value`,
      {
        keys: [`lumen:rate:${key}`],
        arguments: [String(windowSeconds)],
      },
    );
    return Number(value) > maximum;
  }

  async ready(): Promise<boolean> {
    return this.#client.isReady;
  }

  async close(): Promise<void> {
    if (this.#client.isOpen) this.#client.destroy();
  }
}

export class MemorySnapshotStore implements SnapshotStore {
  readonly #objects = new Map<string, Uint8Array>();

  async initialize(): Promise<void> {}

  async put(content: Uint8Array): Promise<string> {
    const digest = createHash('sha256').update(content).digest('hex');
    this.#objects.set(digest, Uint8Array.from(content));
    return digest;
  }

  async get(digest: string): Promise<Uint8Array | undefined> {
    const content = this.#objects.get(digest);
    return content ? Uint8Array.from(content) : undefined;
  }

  async ready(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

export class S3SnapshotStore implements SnapshotStore {
  readonly #client: S3Client;
  readonly #bucket: string;

  constructor(options: {
    readonly endpoint?: string;
    readonly region: string;
    readonly bucket: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly forcePathStyle: boolean;
  }) {
    this.#bucket = options.bucket;
    this.#client = new S3Client({
      ...(options.endpoint ? {endpoint: options.endpoint} : {}),
      region: options.region,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
      forcePathStyle: options.forcePathStyle,
    });
  }

  async initialize(): Promise<void> {}

  async put(content: Uint8Array): Promise<string> {
    const digest = createHash('sha256').update(content).digest('hex');
    await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: `worlds/${digest}.lumenworld`,
        Body: content,
        ContentType: 'application/octet-stream',
        Metadata: {sha256: digest},
      }),
    );
    return digest;
  }

  async get(digest: string): Promise<Uint8Array | undefined> {
    try {
      const result = await this.#client.send(
        new GetObjectCommand({
          Bucket: this.#bucket,
          Key: `worlds/${digest}.lumenworld`,
        }),
      );
      return result.Body
        ? await result.Body.transformToByteArray()
        : undefined;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        '$metadata' in error &&
        (error as {$metadata?: {httpStatusCode?: number}}).$metadata
          ?.httpStatusCode === 404
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async ready(): Promise<boolean> {
    try {
      await this.#client.send(new HeadBucketCommand({Bucket: this.#bucket}));
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.#client.destroy();
  }
}
