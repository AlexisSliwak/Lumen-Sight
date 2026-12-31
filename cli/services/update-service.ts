import {mkdir, open, readFile, rm, type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import type {
  SupportedArch,
  SupportedPlatform,
} from './platform-paths.js';
import type {Channel} from '../../shared/preferences.js';
import {forgetPending, postponedUpdate, rememberPending, verifiedCache} from './update-source.js';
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

export function updateIdentity({version, artifact}: UpdateCandidate) {
  return [version, artifact.platform, artifact.arch, artifact.kind, artifact.size, artifact.sha256].join('/');
}

export interface InstallUpdateOptions {
  readonly reviewed?: string;
  readonly signal?: AbortSignal;
  readonly requireCached?: boolean;
  readonly confirm: (request: {
    readonly candidate: UpdateCandidate;
    readonly installerPath: string;
  }) => boolean | Promise<boolean>;
  readonly onState?: (state: UpdateState) => void;
  readonly beforeHandoff?: () => void | Promise<void>;
  readonly prepareRestart?: (candidate: UpdateCandidate, path: string) => Promise<void>;
}

export class UpdateLock {
  readonly #path: string;
  #held = false;

  constructor(
    cacheDirectory: string,
    private readonly openLock: (path: string) => Promise<Pick<FileHandle, 'writeFile' | 'close'>> =
      (path) => open(path, 'wx'),
  ) {
    this.#path = join(cacheDirectory, 'update.lock');
  }

  async acquire(): Promise<void> {
    let handle: Pick<FileHandle, 'writeFile' | 'close'> | undefined;
    try {
      handle = await this.openLock(this.#path);
      try {
        await handle.writeFile(
          JSON.stringify({pid: process.pid, acquiredAt: new Date().toISOString()}),
        );
      } finally {
        await handle.close();
      }
      this.#held = true;
    } catch (error) {
      // Only remove a file created by this acquisition, never a competing lock.
      if (handle) await rm(this.#path, {force: true});
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        let detail = 'Its owner could not be identified.';
        try {
          const record: unknown = JSON.parse(await readFile(this.#path, 'utf8'));
          if (typeof record === 'object' && record !== null && 'pid' in record &&
              typeof record.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid > 0) {
            try {
              process.kill(record.pid, 0);
              detail = `Owner process ${record.pid} is still present.`;
            } catch (probeError) {
              detail = probeError instanceof Error && 'code' in probeError && probeError.code === 'ESRCH'
                ? `Owner process ${record.pid} is no longer present; this may be a leftover crash lock.`
                : `Owner process ${record.pid} could not be checked.`;
            }
          }
        } catch {
          // A competing updater may still be writing the lock.
        }
        throw new Error(
          `Another Lumen update is already active or left a lock. ${detail} ` +
          `Lock: ${this.#path}. Stop all Lumen updaters before manually removing this file, then retry.`,
        );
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

  async restore(channel: Channel, signal?: AbortSignal): Promise<UpdateState | undefined> {
    const candidate = await postponedUpdate(join(this.#cacheDirectory, 'updates'), this.#currentVersion,
      channel, this.#platform, this.#arch, signal);
    if (candidate) return {status: 'available', version: candidate.version, candidate, downloaded: true};
    return undefined;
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
          downloaded: !!await verifiedCache(join(this.#cacheDirectory, 'updates'), candidate, signal)}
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

    if (options.reviewed !== undefined && options.reviewed !== updateIdentity(checked.candidate)) {
      return {status: 'failed', reason: 'The package changed after review. Check for updates and confirm the new version.'};
    }

    const lock = new UpdateLock(this.#cacheDirectory);
    try {
      await mkdir(this.#cacheDirectory, {recursive: true});
      await lock.acquire();
      const stagedDirectory = join(this.#cacheDirectory, 'updates');
      options.signal?.throwIfAborted();
      const cached = checked.downloaded && await verifiedCache(stagedDirectory, checked.candidate, options.signal);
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
      const verifyStaged = async () => {
        options.signal?.throwIfAborted();
        if (await verifiedCache(stagedDirectory, checked.candidate, options.signal) !== installerPath) {
          throw new Error('The saved installer changed before opening. Verify the package again.');
        }
      };
      // A review can stay open while the package changes. Check before replacing
      // the pending receipt or stopping services, and again after shutdown.
      if (!confirmed || options.beforeHandoff) await verifyStaged();
      if (!confirmed) {
        if (!cached) await rememberPending(stagedDirectory, checked.candidate, options.signal);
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
      await verifyStaged();
      if (options.prepareRestart) {
        // A postponed update remains available if the editor declines to close.
        await options.prepareRestart(checked.candidate, installerPath);
        return installing;
      }
      await forgetPending(stagedDirectory, checked.version);
      options.signal?.throwIfAborted();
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
