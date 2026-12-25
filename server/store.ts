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
import type {PasswordHash} from './security.js';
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
  readonly client?: import('../shared/account.js').SessionClient;
  readonly id: string;
  readonly userId: string;
  readonly refreshHash: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export interface DeviceAuthorizationRecord {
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
}

export interface EdgeCommandRecord {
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
  readonly createdAt: string;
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

export interface StatePersistence {
  initialize(): Promise<void>;
  load(): Promise<
    {readonly state: ControlState; readonly version: number} | undefined
  >;
  save(state: ControlState, expectedVersion: number): Promise<number>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

export class MemoryStatePersistence implements StatePersistence {
  #state: ControlState | undefined;
  #version = 0;

  async initialize(): Promise<void> {}

  async load(): Promise<
    {readonly state: ControlState; readonly version: number} | undefined
  > {
    return this.#state
      ? {state: structuredClone(this.#state), version: this.#version}
      : undefined;
  }

  async save(state: ControlState, expectedVersion: number): Promise<number> {
    if (expectedVersion !== this.#version) {
      throw new StateVersionConflict();
    }
    this.#state = structuredClone(state);
    this.#version += 1;
    return this.#version;
  }

  async ready(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

export class PostgresStatePersistence implements StatePersistence {
  readonly #pool: Pool;

  constructor(databaseUrl: string) {
    this.#pool = new Pool({
      connectionString: databaseUrl,
      max: 10,
      ssl:
        process.env.NODE_ENV === 'production'
          ? {rejectUnauthorized: false}
          : undefined,
    });
  }

  async initialize(): Promise<void> {
    await this.#pool.query(`
      CREATE TABLE IF NOT EXISTS control_state (
        singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
        state JSONB NOT NULL,
        version BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.#pool.query(`
      ALTER TABLE control_state
      ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 0
    `);
    await this.#pool.query(
      `INSERT INTO control_state(singleton, state, version, updated_at)
       VALUES(TRUE, $1::jsonb, 0, NOW())
       ON CONFLICT(singleton) DO NOTHING`,
      [JSON.stringify(emptyControlState())],
    );
  }

  async load(): Promise<
    {readonly state: ControlState; readonly version: number} | undefined
  > {
    const result = await this.#pool.query<{
      state: ControlState;
      version: string;
    }>(
      'SELECT state, version FROM control_state WHERE singleton = TRUE',
    );
    const row = result.rows[0];
    return row
      ? {state: row.state, version: Number(row.version)}
      : undefined;
  }

  async save(state: ControlState, expectedVersion: number): Promise<number> {
    const result = await this.#pool.query<{version: string}>(
      `UPDATE control_state
       SET state=$1::jsonb, version=version + 1, updated_at=NOW()
       WHERE singleton=TRUE AND version=$2
       RETURNING version`,
      [JSON.stringify(state), expectedVersion],
    );
    const version = result.rows[0]?.version;
    if (version === undefined) throw new StateVersionConflict();
    return Number(version);
  }

  async ready(): Promise<boolean> {
    try {
      await this.#pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

export class ControlRepository {
  readonly #persistence: StatePersistence;
  #state: ControlState = emptyControlState();
  #version = 0;
  #tail: Promise<void> = Promise.resolve();

  constructor(persistence: StatePersistence = new MemoryStatePersistence()) {
    this.#persistence = persistence;
  }

  async initialize(): Promise<void> {
    await this.#persistence.initialize();
    const loaded = await this.#persistence.load();
    this.#state = loaded?.state ?? emptyControlState();
    this.#version = loaded?.version ?? 0;
  }

  read<T>(operation: (state: ControlState) => T): T {
    return operation(structuredClone(this.#state));
  }

  async mutate<T>(
    operation: (draft: ControlState) => T | Promise<T>,
  ): Promise<T> {
    let resolveTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      resolveTurn = resolve;
    });
    const previous = this.#tail;
    this.#tail = previous.then(() => turn);
    await previous;
    try {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const loaded = await this.#persistence.load();
        const base = loaded?.state ?? emptyControlState();
        const version = loaded?.version ?? 0;
        const draft = structuredClone(base);
        const result = await operation(draft);
        try {
          const savedVersion = await this.#persistence.save(draft, version);
          this.#state = draft;
          this.#version = savedVersion;
          return result;
        } catch (error) {
          if (!(error instanceof StateVersionConflict)) throw error;
        }
      }
      throw new Error(
        'Control state changed too frequently; retry the request.',
      );
    } finally {
      resolveTurn();
    }
  }

  async refresh(): Promise<void> {
    await this.#tail;
    const loaded = await this.#persistence.load();
    if (loaded && loaded.version > this.#version) {
      this.#state = loaded.state;
      this.#version = loaded.version;
    }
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

  constructor(redisUrl: string) {
    this.#publisher = createClient({url: redisUrl});
    this.#subscriber = this.#publisher.duplicate();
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
    if (this.#subscriber.isOpen) await this.#subscriber.quit();
    if (this.#publisher.isOpen) await this.#publisher.quit();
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

  async initialize(): Promise<void> {}

  async limited(
    key: string,
    maximum: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const now = Date.now();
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

  constructor(redisUrl: string) {
    this.#client = createClient({url: redisUrl});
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
    if (this.#client.isOpen) await this.#client.quit();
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
        ? Uint8Array.from(await result.Body.transformToByteArray())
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
