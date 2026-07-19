import {mkdir, open, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import type {
  SupportedArch,
  SupportedPlatform,
} from './platform-paths.js';
import type {InstallerAdapter} from './installer.js';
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
  readonly confirm: (request: {
    readonly candidate: UpdateCandidate;
    readonly installerPath: string;
  }) => boolean | Promise<boolean>;
  readonly onState?: (state: UpdateState) => void;
  readonly beforeHandoff?: () => void | Promise<void>;
}

export class UpdateLock {
  readonly #path: string;
  #held = false;

  constructor(cacheDirectory: string) {
    this.#path = join(cacheDirectory, 'update.lock');
  }

  async acquire(): Promise<void> {
    try {
      const handle = await open(this.#path, 'wx');
      await handle.writeFile(
        JSON.stringify({pid: process.pid, acquiredAt: new Date().toISOString()}),
      );
      await handle.close();
      this.#held = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        let detail = '';
        try {
          detail = ` (${await readFile(this.#path, 'utf8')})`;
        } catch {
          // A competing updater may still be writing the lock.
        }
        throw new Error(`Another Lumen update is already active${detail}.`);
      }
      throw error;
    }
  }

  async release(): Promise<void> {
    if (!this.#held) return;
    this.#held = false;
    await rm(this.#path, {force: true});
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

  check(): Promise<UpdateState> {
    if (this.#inFlightCheck) {
      return this.#inFlightCheck;
    }
    const pending = this.#checkOnce().finally(() => {
      if (this.#inFlightCheck === pending) {
        this.#inFlightCheck = undefined;
      }
    });
    this.#inFlightCheck = pending;
    return pending;
  }

  async #checkOnce(): Promise<UpdateState> {
    try {
      const candidate = await this.#source.check(
        this.#currentVersion,
        this.#platform,
        this.#arch,
      );
      return candidate
        ? {status: 'available', version: candidate.version, candidate}
        : {status: 'current', version: this.#currentVersion};
    } catch (error) {
      return {
        status: 'unavailable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async install(options: InstallUpdateOptions): Promise<UpdateState> {
    const checked = await this.check();
    if (checked.status !== 'available') {
      return checked;
    }

    const lock = new UpdateLock(this.#cacheDirectory);
    try {
      await mkdir(this.#cacheDirectory, {recursive: true});
      await lock.acquire();
      const stagedDirectory = join(this.#cacheDirectory, 'updates');
      const installerPath = await this.#source.stage(
        checked.candidate,
        stagedDirectory,
        (progress) => {
          options.onState?.({
            status: 'staging',
            version: checked.version,
            progress,
          });
        },
      );
      const confirmed = await options.confirm({
        candidate: checked.candidate,
        installerPath,
      });
      if (!confirmed) {
        options.onState?.(checked);
        return checked;
      }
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
