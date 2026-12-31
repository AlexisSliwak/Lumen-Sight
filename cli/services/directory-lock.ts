import {randomUUID} from 'node:crypto';
import {lstat, mkdir, open, readdir, rename, rmdir, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

/** Atomically publish an owned directory. A later process can reclaim it
 * after a crash only after verifying the process that created its marker is gone. */
export async function acquireDirectory(lock: string, waitMs: number, busyMessage: string) {
  const marker = `owner-${process.pid}-${randomUUID()}`;
  const staging = `${lock}-${marker}.tmp`;
  await mkdir(staging, {mode: 0o700});
  const deadline = performance.now() + waitMs;
  let acquired = false;
  try {
    await writeFile(join(staging, marker), '', {mode: 0o600});
    while (!acquired) {
      // Renaming over a live directory can stall the current owner on
      // Windows. Inspection is a hint. Only atomic rename grants ownership.
      if (!(await directoryBusy(lock))) {
        try {
          await rename(staging, lock);
          acquired = true;
          break;
        } catch (error) {
          const code = errnoCode(error);
          if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && !lockSharingViolation(code)) throw error;
        }
      }
      if (performance.now() >= deadline) {
        throw new Error(busyMessage);
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return () => release(lock);
  } catch (error) {
    await release(staging);
    throw error;
  }

  async function release(directory: string) {
    // Only the contender that removes its unique marker may remove the
    // directory. Never recursively remove a lock another writer may own.
    try {
      await retrySharingViolation(() => unlink(join(directory, marker)));
      await retrySharingViolation(() => rmdir(directory));
    } catch (error) {
      if (directory === staging && errnoCode(error) === 'ENOENT') await retrySharingViolation(() => rmdir(staging));
      else if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errnoCode(error) ?? '')) throw error;
    }
  }
}

function lockSharingViolation(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/** The caller holds the lock across staging, replacement and cleanup. */
export async function writeLockedFile(path: string, contents: string) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(contents).finally(() => file.close());
    await retrySharingViolation(() => rename(temporary, path));
  } catch (error) {
    await retrySharingViolation(() => unlink(temporary)).catch(() => {});
    throw error;
  }
}

// Windows readers can briefly block a rename or removal. Retry only the
// single file operation while the caller still owns its marker.
export async function retrySharingViolation(operation: () => Promise<void>, retries = 3, waitMs = 25): Promise<void> {
  for (let attempt = 0; ; ++attempt) {
    try {
      await operation();
      return;
    } catch (error) {
      if (!lockSharingViolation(errnoCode(error)) || attempt >= retries) throw error;
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
}

async function directoryBusy(lock: string): Promise<boolean> {
  try {
    if (!(await lstat(lock)).isDirectory()) return true;
    const entries = await readdir(lock);
    if (entries.length === 0) {
      await rmdir(lock);
      return false;
    }
    if (entries.length !== 1) return true;
    const marker = entries[0];
    const match = marker && /^owner-([1-9][0-9]*)-[0-9a-f-]{36}$/u.exec(marker);
    if (!match) return true;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (errnoCode(error) !== 'ESRCH') return true;
    }
    await unlink(join(lock, marker));
    await rmdir(lock);
    return false;
  } catch (error) {
    // A competing owner can release or replace the directory during any
    // inspection. The acquisition loop owns the deadline and retries.
    const code = errnoCode(error);
    if (code === 'ENOENT') return false;
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || lockSharingViolation(code)) return true;
    throw error;
  }
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}
