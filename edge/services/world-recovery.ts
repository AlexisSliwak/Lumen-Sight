import {opendir, realpath, rm} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {worldHomeKey} from './active-world.js';
import type {EdgeStore} from './store.js';
import type {WorldCache} from './world-cache.js';

const swapSuffix = /^[.](?:next|previous)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const authored = /^(\d{16})-[a-f0-9]{64}\.lumenworld(?:\.tmp-\d+-\d+)?$/u;
const reconstructed = /^(\d{1,16})\.lumenworld\.tar(?:\.tmp-\d+)?$/u;

/**
 * Called once after a cached world starts, before accepting commands. SQLite
 * decides what committed. A process can die between either rename and that
 * commit, or after acknowledgement but before deleting an upload.
 */
export async function pruneInterruptedWorldWrites(
  dataDirectory: string,
  homeId: string,
  store: Pick<EdgeStore, 'worldDigest' | 'previousWorldDigest' | 'pendingWorldCommits'>,
  cache: Pick<WorldCache, 'bundle'>,
): Promise<void> {
  const current = store.worldDigest(homeId);
  if (!current) return;
  const previous = store.previousWorldDigest(homeId);
  const pending = store.pendingWorldCommits(homeId);
  const queued = new Set(pending.map(commit => commit.worldRevision));
  const protectedNames = new Set(pending.map(commit => basename(commit.archivePath)));
  const root = await realpath(dataDirectory);
  const key = worldHomeKey(homeId);
  const locations = [
    {directory: join(root, 'active-worlds'), archive: undefined},
    {directory: join(root, 'world-outbox', 'authored', key), archive: authored},
  ];
  if (/^[A-Za-z0-9_-]+$/u.test(homeId)) {
    locations.push({directory: join(root, 'reconstruction', 'world-outbox', homeId), archive: reconstructed});
  }
  let verified = false;
  for (const {directory, archive} of locations) {
    // A missing directory is normal. Never follow redirected storage outside this root.
    if (await realpath(directory).catch(() => undefined) !== directory) continue;
    for await (const entry of await opendir(directory)) {
      if (archive) {
        const revision = archive.exec(entry.name)?.[1];
        if (!entry.isFile() || !revision || queued.has(Number(revision)) ||
            protectedNames.has(entry.name)) continue;
      } else if (!entry.isDirectory() || !entry.name.startsWith(key) ||
          !swapSuffix.test(entry.name.slice(key.length))) continue;
      // No large bundle reads on a clean startup. Keep recovery copies if the
      // current or rollback archive is missing or its checksum no longer matches.
      if (!verified) {
        if (!await cache.bundle(current) || (previous && !await cache.bundle(previous))) return;
        verified = true;
      }
      await rm(join(directory, entry.name), {recursive: entry.isDirectory(), force: true});
    }
  }
}
