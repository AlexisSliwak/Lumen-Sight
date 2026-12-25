import {mkdir} from 'node:fs/promises';
import {acquireDirectory} from './directory-lock.js';
import {join} from 'node:path';
import type {
  SupportedArch,
  SupportedPlatform,
} from './platform-paths.js';
import type {InstallerAdapter} from './installer.js';
import {verifiedCache} from './update-source.js';
import type {
  StageProgress,
  UpdateCandidate,
  UpdateSource,
} from './update-source.js';

export type UpdateState =
  | {readonly status: 'checking'}
  | {readonly status: 'current'; readonly version: string}
  | {
      readonly status: 'available';
      readonly downloaded?: boolean;
      readonly version: string;
      readonly candidate: UpdateCandidate;
    }
  | {
      readonly status: 'staging';
      readonly version: string;
      readonly progress: StageProgress;
    }
  | {
      readonly status: 'installing';
      readonly version: string;
      readonly installerPath: string;
    }
  | {readonly status: 'unavailable'; readonly reason: string}
  | {readonly status: 'failed'; readonly reason: string};

export interface InstallUpdateOptions {
  /** A subsequent release must be reviewed separately before any download. */
  readonly reviewed?: UpdateCandidate;
  readonly signal?: AbortSignal;
  readonly requireCached?: boolean;
  readonly confirm: (request: {
    readonly candidate: UpdateCandidate;
    readonly installerPath: string;
  }) => boolean | Promise<boolean>;
  readonly onState?: (state: UpdateState) => void;
  readonly beforeHandoff?: () => void | Promise<void>;
}

export class UpdateLock {
  readonly #path: string;
  #release: (() => Promise<void>) | undefined;

  constructor(cacheDirectory: string) {
    this.#path = join(cacheDirectory, 'installer.lock');
  }

  async acquire(): Promise<void> {
    this.#release = await acquireDirectory(this.#path, 0,
      'Another LumenSight update is already active. Let it finish and try again.');
  }

  async release(): Promise<void> {
    const release = this.#release;
    this.#release = undefined;
    await release?.();
  }
}

export class UpdateService {
  readonly #source: UpdateSource;
  readonly #installer: InstallerAdapter;
  readonly #currentVersion: string;
  readonly #platform: SupportedPlatform;
  readonly #arch: SupportedArch;
  readonly #cacheDirectory: string;
  #inFlightCheck: Promise<UpdateState> | undefined;

  constructor(options: {
    source: UpdateSource;
    installer: InstallerAdapter;
    currentVersion: string;
    platform: SupportedPlatform;
    arch: SupportedArch;
    cacheDirectory: string;
  }) {
    this.#source = options.source;
    this.#installer = options.installer;
    this.#currentVersion = options.currentVersion;
    this.#platform = options.platform;
    this.#arch = options.arch;
    this.#cacheDirectory = options.cacheDirectory;
  }

  check(signal?: AbortSignal): Promise<UpdateState> {
    if (this.#inFlightCheck) {
      return this.#inFlightCheck;
    }
    const pending = this.#checkOnce(signal).finally(() => {
      if (this.#inFlightCheck === pending) {
        this.#inFlightCheck = undefined;
      }
    });
    this.#inFlightCheck = pending;
    return pending;
  }

  async #checkOnce(signal?: AbortSignal): Promise<UpdateState> {
    try {
      const candidate = await this.#source.check(
        this.#currentVersion,
        this.#platform,
        this.#arch,
        signal,
      );
      signal?.throwIfAborted();
      return candidate
        ? {status: 'available', version: candidate.version, candidate,
          downloaded: !!await verifiedCache(join(this.#cacheDirectory, 'updates'), candidate)}
        : {status: 'current', version: this.#currentVersion};
    } catch (error) {
      return {
        status: 'unavailable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async install(options: InstallUpdateOptions): Promise<UpdateState> {
    const checked = await this.check(options.signal);
    if (checked.status !== 'available') {
      return checked;
    }

    const prior = options.reviewed;
    if (prior && (checked.version !== prior.version ||
        checked.candidate.artifact.sha256 !== prior.artifact.sha256 ||
        checked.candidate.artifact.kind !== prior.artifact.kind ||
        checked.candidate.artifact.size !== prior.artifact.size)) {
      return {status: 'failed', reason: 'The release changed. Check again to review the new installer.'};
    }
    const lock = new UpdateLock(this.#cacheDirectory);
    try {
      await mkdir(this.#cacheDirectory, {recursive: true});
      await lock.acquire();
      const stagedDirectory = join(this.#cacheDirectory, 'updates');
      options.signal?.throwIfAborted();
      const cached = checked.downloaded && await verifiedCache(stagedDirectory, checked.candidate);
      if (options.requireCached && !cached) {
        throw new Error('The saved installer changed or is missing. Check for updates, then download a verified copy.');
      }
      const installerPath = cached || await this.#source.stage(
        checked.candidate,
        stagedDirectory,
        (progress) => {
          options.onState?.({
            status: 'staging',
            version: checked.version,
            progress,
          });
        },
        options.signal,
      );
      options.signal?.throwIfAborted();
      const confirmed = await options.confirm({
        candidate: checked.candidate,
        installerPath,
      });
      if (!confirmed) {
        const downloaded = {...checked, downloaded: true};
        options.onState?.(downloaded);
        return downloaded;
      }
      options.signal?.throwIfAborted();
      const installing: UpdateState = {
        status: 'installing',
        version: checked.version,
        installerPath,
      };
      options.onState?.(installing);
      await options.beforeHandoff?.();
      await this.#installer.handoff(
        installerPath,
        checked.candidate.artifact.kind,
      );
      return installing;
    } catch (error) {
      const failed: UpdateState = {
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      };
      options.onState?.(failed);
      return failed;
    } finally {
      await lock.release();
    }
  }
}
