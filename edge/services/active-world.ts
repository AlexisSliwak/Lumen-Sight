import {createHash, randomUUID} from 'node:crypto';
import {cp, mkdir, rename, rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {ActiveWorldConfiguration} from './world-configuration.js';

export function worldHomeKey(homeId: string): string {
  return createHash('sha256').update(homeId).digest('hex');
}

/**
 * Atomically copies an immutable snapshot into the mutable property runtime.
 * Reconstruction may modify the returned directory without corrupting the
 * content-addressed cache it came from.
 */
export async function materializeActiveWorld(
  dataDirectory: string,
  homeId: string,
  sourcePath: string,
): Promise<string> {
  const prepared = await prepareActiveWorld(dataDirectory, homeId, sourcePath);
  await prepared.commit();
  return prepared.path;
}

export interface PreparedWorldActivation {
  readonly configuration?: ActiveWorldConfiguration;
  /** Recheck publication against the live catalog inside the metadata transaction. */
  validate?(): void;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export async function prepareActiveWorld(
  dataDirectory: string,
  homeId: string,
  sourcePath: string,
): Promise<PreparedWorldActivation & {readonly path: string}> {
  const root = resolve(dataDirectory, 'active-worlds');
  await mkdir(root, {recursive: true, mode: 0o700});
  const target = resolve(root, worldHomeKey(homeId));
  return await prepareWorldReplacement(target, sourcePath);
}

export async function renameWorld(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      // Windows readers can briefly lock a new world or bundle. Keep publication atomic.
      if (process.platform !== 'win32' || attempt >= 5 || !(error instanceof Error) ||
          !('code' in error) || !['EPERM', 'EACCES', 'EBUSY'].includes(String(error.code))) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

/** Prepare replacement at an existing adapter-owned world path. */
export async function prepareWorldReplacement(
  targetPath: string,
  sourcePath: string,
): Promise<PreparedWorldActivation & {readonly path: string}> {
  const target = resolve(targetPath);
  const source = resolve(sourcePath);
  if (source === target) return {path: target, commit: async () => {}, rollback: async () => {}};

  const suffix = randomUUID();
  const staging = `${target}.next-${suffix}`;
  const backup = `${target}.previous-${suffix}`;
  await rm(staging, {recursive: true, force: true});
  await rm(backup, {recursive: true, force: true});
  let replaced = false;
  let preserveBackup = false;
  let prepared = false;
  try {
    await cp(source, staging, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: false,
    });
    try {
      await renameWorld(target, backup);
      replaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await renameWorld(staging, target);
    } catch (error) {
      if (replaced) {
        try {
          await renameWorld(backup, target);
        } catch {
          preserveBackup = true;
          throw new Error(
            `Active world replacement failed and its prior copy remains at ${backup}.`,
            {cause: error},
          );
        }
      }
      throw error;
    }
    prepared = true;
    let settled = false;
    return {
      path: target,
      commit: async () => {
        if (settled) return;
        settled = true;
        // The world is committed. A cleanup failure must not undo its metadata.
        await rm(backup, {recursive: true, force: true}).catch(() => undefined);
      },
      rollback: async () => {
        if (settled) return;
        await rm(target, {recursive: true, force: true});
        if (replaced) await renameWorld(backup, target);
        settled = true;
      },
    };
  } finally {
    await rm(staging, {recursive: true, force: true});
    if (!preserveBackup && !prepared) {
      await rm(backup, {recursive: true, force: true});
    }
  }
}
