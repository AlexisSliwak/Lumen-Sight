import {createHash} from 'node:crypto';
import {mkdir, rename, rm, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {EdgeRuntime} from '../runtime.js';
import type {EdgeStore} from './store.js';
import type {WorldCache} from './world-cache.js';

export interface AuthoredWorldReceipt {
  readonly digest: string;
  readonly worldRevision: number;
  readonly cloudSync: 'complete' | 'queued';
}

export interface AuthoredWorldSnapshot {
  readonly digest: string;
  readonly worldRevision: number;
  readonly content: Uint8Array;
}

export interface AuthoredWorldOptions {
  readonly root: string;
  readonly runtime: EdgeRuntime;
  readonly store: EdgeStore;
  readonly cache: WorldCache;
  readonly onWorldInstalled: (
    homeId: string,
    path: string,
  ) => Promise<void>;
  readonly flushPending: () => Promise<void>;
}

interface StoredWorldCommand {
  readonly requestDigest: string;
  readonly expectedWorldRevision: number;
  readonly receipt: AuthoredWorldReceipt;
}

/**
 * Serializes authored world commits through the active property edge.
 *
 * The portable core remains unaware of files, clocks, HTTP, and object
 * storage. This adapter validates and installs a content-addressed bundle,
 * activates it locally, and only then advances the edge revision and queues
 * the cloud commit.
 */
export class AuthoredWorldService {
  readonly #options: AuthoredWorldOptions;
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: AuthoredWorldOptions) {
    this.#options = options;
  }

  async current(homeId: string): Promise<AuthoredWorldSnapshot> {
    const home = this.#options.runtime.snapshot(homeId).home;
    const digest = this.#options.store.worldDigest(homeId);
    if (!digest) {
      throw new WorldSnapshotUnavailableError(
        'No active world snapshot is cached for this home.',
      );
    }
    const content = await this.#options.cache.bundle(digest);
    if (!content) {
      throw new WorldSnapshotUnavailableError(
        'The active world bundle is not available in the edge cache.',
      );
    }
    return {
      digest,
      worldRevision: home.worldRevision,
      content,
    };
  }

  async commit(input: {
    readonly homeId: string;
    readonly expectedWorldRevision: number;
    readonly content: Uint8Array;
    readonly idempotencyKey: string;
  }): Promise<AuthoredWorldReceipt> {
    if (!/^[a-zA-Z0-9._:-]{8,200}$/u.test(input.idempotencyKey)) {
      throw new Error('A valid idempotency key is required.');
    }
    if (
      !Number.isSafeInteger(input.expectedWorldRevision) ||
      input.expectedWorldRevision < 0
    ) {
      throw new Error(
        'Expected world revision must be a non-negative integer.',
      );
    }
    if (
      input.content.byteLength === 0 ||
      input.content.byteLength > 64 * 1024 * 1024
    ) {
      throw new Error('World snapshot size is invalid.');
    }
    return await this.#serialized(input.homeId, async () => {
      const requestDigest = createHash('sha256')
        .update(input.content)
        .digest('hex');
      const ledgerKey = `authored-world:${input.idempotencyKey}`;
      const stored = this.#options.store.commandResult(ledgerKey);
      if (stored !== undefined) {
        const command = parseStoredCommand(stored);
        if (
          command.requestDigest !== requestDigest ||
          command.expectedWorldRevision !== input.expectedWorldRevision
        ) {
          throw new Error(
            'The idempotency key was already used for another world commit.',
          );
        }
        return command.receipt;
      }

      const before = this.#options.runtime.snapshot(input.homeId);
      if (!before.activeLease) {
        throw new InactiveEdgeLeaseError();
      }
      if (before.home.worldRevision !== input.expectedWorldRevision) {
        throw new WorldRevisionConflictError(
          input.expectedWorldRevision,
          before.home.worldRevision,
        );
      }

      const installed = await this.#options.cache.installContent(
        requestDigest,
        input.content,
      );
      // Starting the deterministic oracle is the final validation gate. Do
      // this before changing durable revision metadata or the cloud outbox.
      await this.#options.onWorldInstalled(input.homeId, installed);

      const archivePath = await this.#stageOutboxArchive(
        input.homeId,
        input.expectedWorldRevision + 1,
        requestDigest,
        input.content,
      );
      const queued = this.#options.store.enqueueWorldCommit({
        homeId: input.homeId,
        baseRevision: input.expectedWorldRevision,
        worldRevision: input.expectedWorldRevision + 1,
        archivePath,
      });
      try {
        this.#options.runtime.syncWorldRevision(
          input.homeId,
          input.expectedWorldRevision + 1,
        );
        this.#options.store.setWorldDigest(input.homeId, requestDigest);
      } catch (error) {
        this.#options.store.acknowledgeWorldCommit(queued.id);
        await rm(archivePath, {force: true});
        throw error;
      }

      await this.#options.flushPending().catch(() => {
        // The durable commit stays queued and is retried on cloud reconnect.
      });
      const cloudSync = this.#options.store
        .pendingWorldCommits(input.homeId)
        .some(
          (candidate) =>
            candidate.worldRevision === input.expectedWorldRevision + 1,
        )
        ? 'queued' as const
        : 'complete' as const;
      const receipt: AuthoredWorldReceipt = {
        digest: requestDigest,
        worldRevision: input.expectedWorldRevision + 1,
        cloudSync,
      };
      this.#options.store.recordCommand(
        ledgerKey,
        input.homeId,
        {
          requestDigest,
          expectedWorldRevision: input.expectedWorldRevision,
          receipt,
        } satisfies StoredWorldCommand,
      );
      return receipt;
    });
  }

  async #stageOutboxArchive(
    homeId: string,
    revision: number,
    digest: string,
    content: Uint8Array,
  ): Promise<string> {
    const homeDirectory = createHash('sha256')
      .update(homeId)
      .digest('hex');
    const directory = resolve(this.#options.root, homeDirectory);
    await mkdir(directory, {recursive: true, mode: 0o700});
    const target = resolve(
      directory,
      `${String(revision).padStart(16, '0')}-${digest}.lumenworld`,
    );
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
    await rm(target, {force: true});
    await writeFile(temporary, content, {mode: 0o600});
    try {
      await rename(temporary, target);
    } finally {
      await rm(temporary, {force: true});
    }
    return target;
  }

  async #serialized<T>(
    homeId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const prior = this.#queues.get(homeId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    const queued = prior.catch(() => undefined).then(() => gate);
    this.#queues.set(homeId, queued);
    await prior.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.#queues.get(homeId) === queued) {
        this.#queues.delete(homeId);
      }
    }
  }
}

export class WorldRevisionConflictError extends Error {
  readonly expected: number;
  readonly actual: number;

  constructor(expected: number, actual: number) {
    super(
      `World revision conflict: expected ${expected}, current ${actual}.`,
    );
    this.name = 'WorldRevisionConflictError';
    this.expected = expected;
    this.actual = actual;
  }
}

export class InactiveEdgeLeaseError extends Error {
  constructor() {
    super('This edge no longer holds the active lease for the home.');
    this.name = 'InactiveEdgeLeaseError';
  }
}

export class WorldSnapshotUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorldSnapshotUnavailableError';
  }
}

function parseStoredCommand(value: string): StoredWorldCommand {
  const parsed = JSON.parse(value) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored world command receipt is invalid.');
  }
  const record = parsed as Record<string, unknown>;
  const receipt = record.receipt;
  if (
    typeof record.requestDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(record.requestDigest) ||
    !Number.isSafeInteger(record.expectedWorldRevision) ||
    receipt === null ||
    typeof receipt !== 'object' ||
    Array.isArray(receipt)
  ) {
    throw new Error('Stored world command receipt is invalid.');
  }
  const result = receipt as Record<string, unknown>;
  if (
    result.digest !== record.requestDigest ||
    !Number.isSafeInteger(result.worldRevision) ||
    (result.cloudSync !== 'complete' && result.cloudSync !== 'queued')
  ) {
    throw new Error('Stored world command receipt is invalid.');
  }
  return parsed as StoredWorldCommand;
}
