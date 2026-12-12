import {createHash} from 'node:crypto';
import {mkdir, rename, rm, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {EdgeRuntime} from '../runtime.js';
import type {EdgeStore} from './store.js';
import type {WorldCache} from './world-cache.js';
import type {PreparedWorldActivation} from './active-world.js';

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
  ) => Promise<PreparedWorldActivation | void>;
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
 * prepares its local activation, commits the edge revision and cloud outbox,
 * and then switches the serving runtime to the prepared world.
 */
export class AuthoredWorldService {
  readonly #options: AuthoredWorldOptions;

  constructor(options: AuthoredWorldOptions) {
    this.#options = options;
    options.store.manageWorldCache(options.cache);
  }

  metadata(homeId: string) {
    const home = this.#options.runtime.snapshot(homeId).home;
    return {worldRevision: home.worldRevision, digest: this.#options.store.worldDigest(homeId),
      previousDigest: this.#options.store.previousWorldDigest(homeId)};
  }

  async current(homeId: string): Promise<AuthoredWorldSnapshot> {
    return await this.#options.store.serializeWorldMutation(homeId,
      () => this.#current(homeId));
  }

  async #current(homeId: string): Promise<AuthoredWorldSnapshot> {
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
    readonly idempotencyKey: string;
  } & ({readonly content: Uint8Array} | {readonly previousDigest: string})): Promise<AuthoredWorldReceipt> {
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
    if ('previousDigest' in input && !/^[0-9a-f]{64}$/u.test(input.previousDigest)) {
      throw new Error('Invalid previous world digest.');
    }
    if ('content' in input && (
      input.content.byteLength === 0 ||
      input.content.byteLength > 64 * 1024 * 1024
    )) {
      throw new Error('World snapshot size is invalid.');
    }
    const authority = this.#options.store.authorityGeneration;
    return await this.#options.store.serializeWorldMutation(input.homeId, async () => {
      const restore = 'previousDigest' in input;
      const requestDigest = restore ? input.previousDigest : createHash('sha256').update(input.content).digest('hex');
      const ledgerKey = `authored-world:${JSON.stringify([input.homeId, input.idempotencyKey])}`;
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
        return {
          ...command.receipt,
          cloudSync: this.#options.store.pendingWorldCommits(input.homeId)
            .some((value) => value.worldRevision === command.receipt.worldRevision)
            ? 'queued' : 'complete',
        };
      }

      const before = this.#options.runtime.snapshot(input.homeId);
      if (!this.#options.store.activeLease(authority)) {
        throw new InactiveEdgeLeaseError();
      }
      if (before.home.worldRevision !== input.expectedWorldRevision) {
        throw new WorldRevisionConflictError(
          input.expectedWorldRevision,
          before.home.worldRevision,
        );
      }

      if (restore && (before.home.lifecycle === 'active' ||
          this.#options.store.previousWorldDigest(input.homeId) !== requestDigest)) {
        throw new Error('Pause automation and review the retained world again before restoring.');
      }
      // Restore the checked archive as a new publication. Both paths share
      // validation, outbox bounds, rollback and lost-response recovery.
      const content = restore ? await this.#options.cache.bundle(requestDigest) : input.content;
      if (!content) throw new WorldSnapshotUnavailableError('The retained world is no longer available.');
      this.#options.store.assertWorldCapacity(content.byteLength);
      const installed = await this.#options.cache.installContent(requestDigest, content);
      const archivePath = await this.#stageOutboxArchive(
        input.homeId,
        input.expectedWorldRevision + 1,
        requestDigest,
        content,
      );
      let activation: PreparedWorldActivation | void = undefined;
      try {
        // Stage every fallible file write before replacing the serving world.
        activation = await this.#options.onWorldInstalled(input.homeId, installed);
        this.#options.store.transaction(() => {
          // Release/revocation can arrive while the candidate is being prepared.
          if (!this.#options.store.activeLease(authority)) throw new InactiveEdgeLeaseError();
          const current = this.#options.store.home(input.homeId);
          if (!current || current.worldRevision !== input.expectedWorldRevision) {
            throw new WorldRevisionConflictError(input.expectedWorldRevision, current?.worldRevision ?? 0);
          }
          if (current.lifecycle !== before.home.lifecycle || current.configRevision !== before.home.configRevision) {
            throw new Error('Configuration revision conflict while the world was being prepared.');
          }
          activation?.validate?.();
          this.#options.runtime.assertWorldPublication(input.homeId, activation?.configuration);
          if (activation?.configuration) this.#options.store.pruneWorldRuntime(input.homeId,
            activation.configuration.zones.map((zone) => zone.id),
            activation.configuration.sections.map((section) => section.id));
          this.#options.store.enqueueWorldCommit({
            homeId: input.homeId,
            baseRevision: input.expectedWorldRevision,
            worldRevision: input.expectedWorldRevision + 1,
            archivePath,
            archiveBytes: content.byteLength,
            archiveDigest: requestDigest,
          });
          this.#options.runtime.syncWorldRevision(
            input.homeId,
            input.expectedWorldRevision + 1,
          );
          this.#options.store.setWorldDigest(input.homeId, requestDigest);
          this.#options.store.recordCommand(ledgerKey, input.homeId, {
            requestDigest,
            expectedWorldRevision: input.expectedWorldRevision,
            receipt: {digest: requestDigest, worldRevision: input.expectedWorldRevision + 1, cloudSync: 'queued'},
          } satisfies StoredWorldCommand);
        });
      } catch (error) {
        await activation?.rollback();
        await rm(archivePath, {force: true});
        throw error;
      }
      await activation?.commit();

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
    try {
      await writeFile(temporary, content, {mode: 0o600});
      await rename(temporary, target);
    } finally {
      await rm(temporary, {force: true});
    }
    return target;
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
