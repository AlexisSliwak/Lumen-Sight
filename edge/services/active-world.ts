import {createHash} from 'node:crypto';
import {cp, mkdir, rename, rm} from 'node:fs/promises';
import {resolve} from 'node:path';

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
  const root = resolve(dataDirectory, 'active-worlds');
  await mkdir(root, {recursive: true, mode: 0o700});
  const homeKey = createHash('sha256').update(homeId).digest('hex');
  const target = resolve(root, homeKey);
  const source = resolve(sourcePath);
  if (source === target) return target;

  const suffix = `${process.pid}-${Date.now()}`;
  const staging = resolve(root, `.${homeKey}.next-${suffix}`);
  const backup = resolve(root, `.${homeKey}.previous-${suffix}`);
  await rm(staging, {recursive: true, force: true});
  await rm(backup, {recursive: true, force: true});
  await cp(source, staging, {
    recursive: true,
    force: false,
    errorOnExist: true,
    preserveTimestamps: false,
  });
  let replaced = false;
  let preserveBackup = false;
  try {
    try {
      await rename(target, backup);
      replaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(staging, target);
    } catch (error) {
      if (replaced) {
        try {
          await rename(backup, target);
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
    await rm(backup, {recursive: true, force: true});
    return target;
  } finally {
    await rm(staging, {recursive: true, force: true});
    if (!preserveBackup) {
      await rm(backup, {recursive: true, force: true});
    }
  }
}
