import {spawn} from 'node:child_process';
import {isUtf8} from 'node:buffer';
import {createHash, randomUUID} from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {
  extract as extractTar,
  list as listTar,
  type ReadEntry,
} from 'tar';
import {renameWorld} from './active-world.js';

export interface WorldDownload {
  fetchWorld(homeId: string): Promise<Uint8Array>;
}

export interface WorldCacheLimits {
  readonly maxEntries?: number;
  readonly maxExpandedBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD = 0x0001;
const ZIP_UNICODE_PATH_EXTRA_FIELD = 0x7075;

interface RequiredWorldCacheLimits {
  readonly maxEntries: number;
  readonly maxExpandedBytes: number;
}

interface ArchiveBudget {
  entries: number;
  expandedBytes: number;
  readonly paths: Set<string>;
  readonly limits: RequiredWorldCacheLimits;
}

export class WorldCache {
  readonly #root: string;
  readonly #download: WorldDownload;
  readonly #limits: RequiredWorldCacheLimits;
  #dirty = true;
  #retained: string | undefined;

  constructor(
    root: string,
    download: WorldDownload,
    limits: WorldCacheLimits = {},
  ) {
    this.#root = resolve(root);
    this.#download = download;
    this.#limits = requiredLimits(limits);
  }

  /**
   * Only the store's idle barrier calls this. Retain the active and preceding
   * world for each property. An older pending upload needs its verified bundle
   * and separate durable archive, not a second expanded tree.
   */
  async prune(installed: ReadonlySet<string>, queued: ReadonlySet<string>): Promise<void> {
    const retained = JSON.stringify([[...installed].sort(), [...queued].sort()]);
    if (!this.#dirty && this.#retained === retained) return;
    this.#dirty = true;
    await mkdir(this.#root, {recursive: true, mode: 0o700});
    for (const entry of await readdir(this.#root, {withFileTypes: true})) {
      const match = /^([a-f0-9]{64})([.]bundle)?$/u.exec(entry.name);
      const digest = match?.[1];
      const temporary = /^[.](?:install|bundle)-[a-f0-9]{64}-[a-f0-9-]{36}(?:[.]lumenworld)?$/u.test(entry.name);
      if (entry.isSymbolicLink() || (!digest && !temporary)) continue;
      if (digest && (installed.has(digest) || (match?.[2] && queued.has(digest)))) continue;
      // The strict single-component grammar excludes arbitrary files, path traversal
      // and the world outbox. A partially removed entry remains eligible next run.
      if (entry.isDirectory() && !match?.[2]) {
        await rm(join(this.#root, entry.name), {recursive: true, force: true});
      } else if (entry.isFile() && (match?.[2] || temporary)) {
        await rm(join(this.#root, entry.name), {force: true});
      }
    }
    this.#retained = retained;
    this.#dirty = false;
  }

  async cached(expectedSha256: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/iu.test(expectedSha256)) return undefined;
    const target = join(this.#root, expectedSha256.toLowerCase());
    try {
      const manifest = await lstat(join(target, 'manifest.json'));
      if (!manifest.isFile() || manifest.isSymbolicLink()) return undefined;
      await inspectExtractedWorldTree(target, this.#limits);
      return target;
    } catch {
      return undefined;
    }
  }

  async install(homeId: string, expectedSha256: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/iu.test(expectedSha256)) {
      throw new Error('World snapshot digest must be a SHA-256 value.');
    }
    const digest = expectedSha256.toLowerCase();
    const cached = await this.cached(digest);
    if (cached && await this.bundle(digest)) return cached;
    const content = await this.#download.fetchWorld(homeId);
    return await this.installContent(digest, content);
  }

  async installContent(
    expectedSha256: string,
    content: Uint8Array,
  ): Promise<string> {
    if (!/^[a-f0-9]{64}$/iu.test(expectedSha256)) {
      throw new Error('World snapshot digest must be a SHA-256 value.');
    }
    const digest = expectedSha256.toLowerCase();
    const actual = createHash('sha256').update(content).digest('hex');
    if (actual !== digest) {
      throw new Error(`World snapshot digest mismatch (expected ${digest}, got ${actual}).`);
    }
    this.#dirty = true;
    const cached = await this.cached(digest);
    if (cached) {
      await this.#persistBundle(digest, content);
      return cached;
    }

    const target = join(this.#root, digest);
    await mkdir(this.#root, {recursive: true, mode: 0o700});
    const temporary = join(
      this.#root,
      `.install-${digest}-${randomUUID()}`,
    );
    const bundle = `${temporary}.lumenworld`;
    await rm(temporary, {recursive: true, force: true});
    try {
      await mkdir(temporary, {recursive: true, mode: 0o700});
      await writeFile(bundle, content, {mode: 0o600});
      const zip = isZip(content);
      if (zip) inspectZip(content, this.#limits);
      else await inspectTar(bundle, this.#limits);

      if (zip) await extractZip(bundle, temporary);
      else await safeExtractTar(bundle, temporary);
      await inspectExtractedWorldTree(temporary, this.#limits);

      const root = await locateManifestRoot(temporary);
      const manifest = await lstat(join(root, 'manifest.json'));
      if (!manifest.isFile() || manifest.isSymbolicLink()) {
        throw new Error('World snapshot archive contains no regular manifest.json.');
      }
      try {
        await renameWorld(root, target);
      } catch (error) {
        const concurrentlyInstalled = await this.cached(digest);
        if (concurrentlyInstalled) {
          await rm(temporary, {recursive: true, force: true});
        } else {
          throw error;
        }
      }
      await this.#persistBundle(digest, content);
      return target;
    } finally {
      await rm(bundle, {force: true});
      await rm(temporary, {recursive: true, force: true});
    }
  }

  async bundle(expectedSha256: string): Promise<Uint8Array | undefined> {
    if (!/^[a-f0-9]{64}$/iu.test(expectedSha256)) return undefined;
    const digest = expectedSha256.toLowerCase();
    const path = join(this.#root, `${digest}.bundle`);
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.size || entry.size > 64 * 1024 * 1024) {
        return undefined;
      }
      const content = await readFile(path);
      if (createHash('sha256').update(content).digest('hex') !== digest) {
        return undefined;
      }
      return content;
    } catch {
      return undefined;
    }
  }

  async #persistBundle(
    digest: string,
    content: Uint8Array,
  ): Promise<void> {
    const target = join(this.#root, `${digest}.bundle`);
    const existing = await this.bundle(digest);
    if (existing) return;
    const temporary = join(
      this.#root,
      `.bundle-${digest}-${randomUUID()}`,
    );
    try {
      await writeFile(temporary, content, {mode: 0o600});
      try {
        await renameWorld(temporary, target);
      } catch (error) {
        if (!(await this.bundle(digest))) throw error;
      }
    } finally {
      await rm(temporary, {force: true});
    }
  }
}

export async function validateExtractedWorldTree(
  directory: string,
  limits: WorldCacheLimits = {},
): Promise<void> {
  await inspectExtractedWorldTree(resolve(directory), requiredLimits(limits));
}

async function inspectTar(
  bundle: string,
  limits: RequiredWorldCacheLimits,
): Promise<void> {
  const budget = archiveBudget(limits);
  await listTar({
    file: bundle,
    strict: true,
    onEntry: (entry) => {
      assertTarFilesystemEntry(entry);
      addArchiveEntry(budget, entry.path, entry.type === 'Directory', entry.size);
    },
  });
  if (budget.entries === 0) {
    throw new Error('World snapshot archive is empty.');
  }
}

async function safeExtractTar(bundle: string, directory: string): Promise<void> {
  await extractTar({
    file: bundle,
    cwd: directory,
    strict: true,
    preservePaths: false,
    preserveOwner: false,
    chmod: false,
    noMtime: true,
    unlink: false,
    filter: (path, entry) => {
      validateArchivePath(path);
      assertTarFilesystemEntry(entry);
      return true;
    },
  });
}

function assertTarFilesystemEntry(entry: ReadEntry): void {
  if (entry.type === 'Link') {
    throw new Error('World snapshot archives may not contain hard links.');
  }
  if (entry.type === 'SymbolicLink') {
    throw new Error('World snapshot archives may not contain symbolic links.');
  }
  if (
    entry.type !== 'File' &&
    entry.type !== 'OldFile' &&
    entry.type !== 'ContiguousFile' &&
    entry.type !== 'Directory'
  ) {
    throw new Error(`World snapshot archive contains unsupported ${entry.type} entry.`);
  }
  if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
    throw new Error('World snapshot archive contains an invalid entry size.');
  }
}

function inspectZip(
  content: Uint8Array,
  limits: RequiredWorldCacheLimits,
): void {
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  const eocd = findZipEnd(bytes);
  const disk = bytes.readUInt16LE(eocd + 4);
  const centralDisk = bytes.readUInt16LE(eocd + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocd + 8);
  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  const commentLength = bytes.readUInt16LE(eocd + 20);
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    throw new Error('World snapshot ZIP must be a single-disk, non-ZIP64 archive.');
  }
  if (eocd + 22 + commentLength !== bytes.length) {
    throw new Error('World snapshot ZIP end record is malformed.');
  }
  if (
    centralOffset + centralSize !== eocd ||
    centralOffset + centralSize > bytes.length
  ) {
    throw new Error('World snapshot ZIP central directory is malformed.');
  }

  const budget = archiveBudget(limits);
  const localRanges: Array<readonly [number, number]> = [];
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (
      offset + 46 > eocd ||
      bytes.readUInt32LE(offset) !== ZIP_CENTRAL_SIGNATURE
    ) {
      throw new Error('World snapshot ZIP central entry is malformed.');
    }
    const madeByHost = bytes.readUInt16LE(offset + 4) >>> 8;
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const expandedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const entryCommentLength = bytes.readUInt16LE(offset + 32);
    const startDisk = bytes.readUInt16LE(offset + 34);
    const externalAttributes = bytes.readUInt32LE(offset + 38);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLength + extraLength + entryCommentLength;
    if (end > eocd || startDisk !== 0) {
      throw new Error('World snapshot ZIP entry exceeds its central directory.');
    }
    if (
      compressedSize === 0xffffffff ||
      expandedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new Error('World snapshot ZIP64 entries are not supported.');
    }
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      throw new Error('Encrypted world snapshot ZIP entries are not supported.');
    }
    if (method !== 0 && method !== 8) {
      throw new Error('World snapshot ZIP entries must use store or deflate compression.');
    }

    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const path = decodeZipPath(nameBytes, flags);
    const canonical = validateArchivePath(path);
    const extra = bytes.subarray(
      offset + 46 + nameLength,
      offset + 46 + nameLength + extraLength,
    );
    inspectZipExtraFields(extra, canonical);

    const unixMode = madeByHost === 3 ? externalAttributes >>> 16 : 0;
    const unixKind = unixMode & 0o170000;
    const reparsePoint = (externalAttributes & 0x00000400) !== 0;
    if (unixKind === 0o120000 || reparsePoint) {
      throw new Error('World snapshot archives may not contain symbolic links.');
    }
    if (
      unixKind !== 0 &&
      unixKind !== 0o100000 &&
      unixKind !== 0o040000
    ) {
      throw new Error('World snapshot ZIP contains a non-regular filesystem entry.');
    }
    const directory =
      path.replaceAll('\\', '/').endsWith('/') ||
      unixKind === 0o040000 ||
      (externalAttributes & 0x10) !== 0;
    if (directory && expandedSize !== 0) {
      throw new Error('World snapshot ZIP directory has a non-zero size.');
    }
    addArchiveEntry(budget, canonical, directory, expandedSize);

    if (
      localOffset + 30 > centralOffset ||
      bytes.readUInt32LE(localOffset) !== ZIP_LOCAL_SIGNATURE
    ) {
      throw new Error('World snapshot ZIP local entry is malformed.');
    }
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const localNameStart = localOffset + 30;
    const dataStart = localNameStart + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (
      localFlags !== flags ||
      localMethod !== method ||
      dataEnd > centralOffset ||
      !bytes.subarray(localNameStart, localNameStart + localNameLength).equals(nameBytes)
    ) {
      throw new Error('World snapshot ZIP local and central entries disagree.');
    }
    localRanges.push([localOffset, dataEnd]);
    offset = end;
  }
  if (offset !== centralOffset + centralSize || budget.entries === 0) {
    throw new Error('World snapshot ZIP central directory is incomplete.');
  }
  localRanges.sort((left, right) => left[0] - right[0]);
  for (let index = 1; index < localRanges.length; index += 1) {
    if (localRanges[index]![0] < localRanges[index - 1]![1]) {
      throw new Error('World snapshot ZIP entries overlap.');
    }
  }
}

function inspectZipExtraFields(extra: Buffer, canonicalPath: string): void {
  let offset = 0;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) {
      throw new Error('World snapshot ZIP extra field is malformed.');
    }
    const id = extra.readUInt16LE(offset);
    const length = extra.readUInt16LE(offset + 2);
    const end = offset + 4 + length;
    if (end > extra.length) {
      throw new Error('World snapshot ZIP extra field exceeds its entry.');
    }
    if (id === ZIP64_EXTRA_FIELD) {
      throw new Error('World snapshot ZIP64 entries are not supported.');
    }
    if (id === ZIP_UNICODE_PATH_EXTRA_FIELD) {
      const value = extra.subarray(offset + 4, end);
      if (value.length < 5 || value[0] !== 1 || !isUtf8(value.subarray(5))) {
        throw new Error('World snapshot ZIP Unicode path field is malformed.');
      }
      if (validateArchivePath(value.subarray(5).toString('utf8')) !== canonicalPath) {
        throw new Error('World snapshot ZIP contains conflicting path metadata.');
      }
    }
    offset = end;
  }
}

function findZipEnd(bytes: Buffer): number {
  const minimum = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === ZIP_END_SIGNATURE) return offset;
  }
  throw new Error('World snapshot ZIP has no valid end record.');
}

function decodeZipPath(bytes: Buffer, flags: number): string {
  if ((flags & 0x0800) !== 0) {
    if (!isUtf8(bytes)) {
      throw new Error('World snapshot ZIP contains an invalid UTF-8 path.');
    }
  } else if ([...bytes].some((value) => value > 0x7f)) {
    throw new Error('World snapshot ZIP paths must be ASCII or declared UTF-8.');
  }
  return bytes.toString('utf8');
}

async function extractZip(bundle: string, directory: string): Promise<void> {
  try {
    await command('unzip', ['-q', bundle, '-d', directory]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Windows ships bsdtar, which can safely extract ZIP after the same
    // central-directory validation used by the Unix unzip path.
    await command('tar', ['-xf', bundle, '-C', directory]);
  }
}

async function inspectExtractedWorldTree(
  directory: string,
  limits: RequiredWorldCacheLimits,
): Promise<void> {
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error('World snapshot root must be a regular directory.');
  }
  const pending = [directory];
  let entries = 0;
  let expandedBytes = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of await readdir(current, {withFileTypes: true})) {
      if (entry.name === '.save-journal') {
        throw new Error('World snapshot contains an unfinished save journal.');
      }
      const path = join(current, entry.name);
      const metadata = await lstat(path);
      entries += 1;
      if (entries > limits.maxEntries) {
        throw new Error(
          `World snapshot exceeds the ${limits.maxEntries} entry limit after extraction.`,
        );
      }
      if (metadata.isSymbolicLink()) {
        throw new Error('World snapshot archives may not contain symbolic links.');
      }
      if (metadata.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!metadata.isFile()) {
        throw new Error('World snapshot contains a non-regular filesystem entry.');
      }
      if (metadata.nlink !== 1) {
        throw new Error('World snapshot archives may not contain hard links.');
      }
      expandedBytes += metadata.size;
      if (expandedBytes > limits.maxExpandedBytes) {
        throw new Error(
          `World snapshot exceeds the ${limits.maxExpandedBytes} byte expansion limit.`,
        );
      }
    }
  }
  if (entries === 0) throw new Error('World snapshot archive is empty.');
}

function archiveBudget(limits: RequiredWorldCacheLimits): ArchiveBudget {
  return {entries: 0, expandedBytes: 0, paths: new Set(), limits};
}

function addArchiveEntry(
  budget: ArchiveBudget,
  path: string,
  directory: boolean,
  size: number,
): void {
  const canonical = validateArchivePath(path);
  if (budget.paths.has(canonical)) {
    throw new Error('World snapshot archive contains duplicate paths.');
  }
  budget.paths.add(canonical);
  budget.entries += 1;
  if (budget.entries > budget.limits.maxEntries) {
    throw new Error(
      `World snapshot exceeds the ${budget.limits.maxEntries} entry limit.`,
    );
  }
  if (!directory) {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('World snapshot archive contains an invalid entry size.');
    }
    budget.expandedBytes += size;
    if (budget.expandedBytes > budget.limits.maxExpandedBytes) {
      throw new Error(
        `World snapshot exceeds the ${budget.limits.maxExpandedBytes} byte expansion limit.`,
      );
    }
  }
}

function validateArchivePath(original: string): string {
  const entry = original.replaceAll('\\', '/');
  if (
    entry.length === 0 ||
    entry.includes('\0') ||
    entry.startsWith('/') ||
    /^[a-zA-Z]:\//u.test(entry)
  ) {
    throw new Error('World snapshot archive contains an unsafe path.');
  }
  const parts = entry
    .split('/')
    .filter((part) => part.length > 0 && part !== '.');
  if (
    parts.length === 0 ||
    parts.length > 64 ||
    parts.some((part) => part === '..' || part.includes(':'))
  ) {
    throw new Error('World snapshot archive contains an unsafe path.');
  }
  const canonical = parts.join('/');
  if (Buffer.byteLength(canonical, 'utf8') > 1024) {
    throw new Error('World snapshot archive path is too long.');
  }
  return canonical;
}

function requiredLimits(limits: WorldCacheLimits): RequiredWorldCacheLimits {
  return {
    maxEntries: positiveLimit(
      limits.maxEntries ?? DEFAULT_MAX_ENTRIES,
      'maxEntries',
    ),
    maxExpandedBytes: positiveLimit(
      limits.maxExpandedBytes ?? DEFAULT_MAX_EXPANDED_BYTES,
      'maxExpandedBytes',
    ),
  };
}

function positiveLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return value;
}

function isZip(content: Uint8Array): boolean {
  return content[0] === 0x50 && content[1] === 0x4b;
}

async function locateManifestRoot(directory: string): Promise<string> {
  try {
    const manifest = await lstat(join(directory, 'manifest.json'));
    if (manifest.isFile() && !manifest.isSymbolicLink()) return directory;
  } catch {
    // Try a single enclosing archive directory.
  }
  const entries = await readdir(directory, {withFileTypes: true});
  const directories = entries.filter((entry) => entry.isDirectory());
  if (directories.length !== 1 || entries.length !== 1) {
    throw new Error('World snapshot must have manifest.json at its archive root.');
  }
  const candidate = join(directory, directories[0]!.name);
  if (isAbsolute(basename(candidate)) || dirname(candidate) !== directory) {
    throw new Error('World snapshot root is invalid.');
  }
  return candidate;
}

async function command(executable: string, args: readonly string[]): Promise<string> {
  return await new Promise<string>((resolveCommand, reject) => {
    const child = spawn(executable, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolveCommand(Buffer.concat(stdout).toString('utf8'));
      else {
        reject(new Error(
          `${executable} rejected the world bundle: ${Buffer.concat(stderr).toString('utf8').trim()}`,
        ));
      }
    });
  });
}
