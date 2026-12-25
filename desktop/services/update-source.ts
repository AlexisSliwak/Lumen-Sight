import {createHash, randomUUID} from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  type Stats,
} from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {pipeline} from 'node:stream/promises';
import type {
  InstallerKind,
  SupportedArch,
  SupportedPlatform,
} from './platform-paths.js';

import type {Channel} from '../../shared/preferences.js';
import {checkDesktopData, compare, runningChannel} from '../../shared/releases.js';

const MAXIMUM_MANIFEST_BYTES = 1024 * 1024;
const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA_256 = /^[a-fA-F0-9]{64}$/;

export interface ReleaseArtifact {
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  readonly kind: InstallerKind;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface Release {
  readonly desktopData: number;
  readonly changes: string;
  readonly version: string;
  readonly artifacts: readonly ReleaseArtifact[];
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly releases: readonly Release[];
}

export interface UpdateCandidate {
  readonly changes?: string;
  readonly version: string;
  readonly artifact: ReleaseArtifact;
  readonly sourcePath: string;
}

export interface StageProgress {
  readonly copiedBytes: number;
  readonly totalBytes: number;
}

export interface UpdateSource {
  check(
    currentVersion: string,
    platform: SupportedPlatform,
    arch: SupportedArch,
    signal?: AbortSignal,
  ): Promise<UpdateCandidate | undefined>;
  stage(
    candidate: UpdateCandidate,
    destinationDirectory: string,
    onProgress?: (progress: StageProgress) => void,
    signal?: AbortSignal,
  ): Promise<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStableSemver(version: string): readonly [number, number, number] {
  const match = STABLE_SEMVER.exec(version);
  if (!match) {
    throw new Error(`Version "${version}" is not a stable SemVer version.`);
  }
  const values = match.slice(1).map(Number);
  if (values.some((value) => !Number.isSafeInteger(value))) {
    throw new Error(`Version "${version}" exceeds the supported numeric range.`);
  }
  return values as unknown as readonly [number, number, number];
}

export function compareVersions(left: string, right: string): number {
  const a = parseStableSemver(left);
  const b = parseStableSemver(right);
  for (let index = 0; index < a.length; index += 1) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
}

function parseArtifact(value: unknown): ReleaseArtifact {
  if (!isRecord(value)) {
    throw new Error('Each release artifact must be an object.');
  }
  const {platform, arch, kind, path, size, sha256} = value;
  if (!['win32', 'darwin', 'linux'].includes(String(platform))) {
    throw new Error('Artifact platform must be win32, darwin, or linux.');
  }
  if (!['x64', 'arm64'].includes(String(arch))) {
    throw new Error('Artifact architecture must be x64 or arm64.');
  }
  if (!['msi', 'pkg', 'deb', 'rpm'].includes(String(kind))) {
    throw new Error('Artifact kind must be msi, pkg, deb, or rpm.');
  }
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) {
    throw new Error('Artifact path must be a non-empty relative path.');
  }
  if (
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    throw new Error('Artifact size must be a non-negative safe integer.');
  }
  if (typeof sha256 !== 'string' || !SHA_256.test(sha256)) {
    throw new Error('Artifact sha256 must contain 64 hexadecimal characters.');
  }
  if (
    (platform === 'win32' && kind !== 'msi') ||
    (platform === 'darwin' && kind !== 'pkg') ||
    (platform === 'linux' && kind !== 'deb' && kind !== 'rpm')
  ) {
    throw new Error(`Artifact kind ${String(kind)} is invalid for ${String(platform)}.`);
  }
  return {
    platform: platform as SupportedPlatform,
    arch: arch as SupportedArch,
    kind: kind as InstallerKind,
    path,
    size,
    sha256: sha256.toLowerCase(),
  };
}

export function parseManifest(value: unknown): ReleaseManifest {
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new Error('Update manifest schemaVersion must be 1.');
  }
  if (!Array.isArray(value.releases)) {
    throw new Error('Update manifest releases must be an array.');
  }
  if (value.releases.length === 0) {
    throw new Error('Update manifest must contain at least one release.');
  }
  const seenVersions = new Set<string>();
  const releases = value.releases.map((entry): Release => {
    if (!isRecord(entry) || typeof entry.version !== 'string') {
      throw new Error('Each release must include a version string.');
    }
    runningChannel(entry.version);
    if (seenVersions.has(entry.version)) {
      throw new Error(`Duplicate release version "${entry.version}".`);
    }
    seenVersions.add(entry.version);
    if (!Array.isArray(entry.artifacts) || entry.artifacts.length === 0) {
      throw new Error(`Release ${entry.version} must contain artifacts.`);
    }
    return {
      version: entry.version,
      desktopData: typeof entry.desktopData === 'number' ? entry.desktopData : 0,
      changes: typeof entry.changes === 'string' ? entry.changes.trim() : '',
      artifacts: entry.artifacts.map(parseArtifact),
    };
  });
  return {schemaVersion: 1, releases};
}

function assertKindMatchesPlatform(artifact: ReleaseArtifact): boolean {
  if (artifact.platform === 'win32') return artifact.kind === 'msi';
  if (artifact.platform === 'darwin') return artifact.kind === 'pkg';
  return artifact.kind === 'deb' || artifact.kind === 'rpm';
}

function safeArtifactSegments(artifactPath: string): string[] {
  if (isAbsolute(artifactPath) || /^[a-zA-Z]:/.test(artifactPath)) {
    throw new Error(`Artifact path "${artifactPath}" must be relative.`);
  }
  const segments = artifactPath.split(/[\\/]/);
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Artifact path "${artifactPath}" contains unsafe segments.`);
  }
  return segments;
}

async function assertNoSymlink(
  root: string,
  segments: readonly string[],
): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) {
      throw new Error(`Update artifact path contains a symbolic link: ${current}`);
    }
  }
  const canonicalRoot = await realpath(root);
  const canonicalArtifact = await realpath(current);
  const fromRoot = relative(canonicalRoot, canonicalArtifact);
  if (
    fromRoot === '' ||
    fromRoot === '..' ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    throw new Error('Update artifact resolves outside the update feed.');
  }
  return canonicalArtifact;
}

async function sha256(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    digest.update(chunk as Buffer);
  }
  return digest.digest('hex');
}

async function verifyArtifact(
  path: string,
  artifact: ReleaseArtifact,
): Promise<Stats> {
  const metadata = await stat(path);
  if (!metadata.isFile()) {
    throw new Error(`Update artifact is not a regular file: ${path}`);
  }
  if (metadata.size !== artifact.size) {
    throw new Error(
      `Update artifact size mismatch: expected ${artifact.size}, received ${metadata.size}.`,
    );
  }
  const actualDigest = await sha256(path);
  if (actualDigest !== artifact.sha256.toLowerCase()) {
    throw new Error('Update artifact SHA-256 verification failed.');
  }
  return metadata;
}

export async function prepareDestination(root: string, candidate: UpdateCandidate) {
  runningChannel(candidate.version);
  const file = basename(candidate.artifact.path);
  safeArtifactSegments(file);
  await mkdir(join(root, candidate.version), {recursive: true, mode: 0o700});
  return join(await assertNoSymlink(root, [candidate.version]), file);
}

/** Cache paths are derived from current release metadata. A previous download
 * never grants permission to open a different version or a substituted file. */
export async function verifiedCache(root: string, candidate: UpdateCandidate) {
  try {
    runningChannel(candidate.version);
    const path = await assertNoSymlink(root, [candidate.version, ...safeArtifactSegments(basename(candidate.artifact.path))]);
    await verifyArtifact(path, candidate.artifact);
    return path;
  } catch { return undefined; }
}

export class DirectoryUpdateSource implements UpdateSource {
  readonly #root: string;
  readonly #channel: Channel;
  readonly #preferredKinds: readonly InstallerKind[];

  constructor(
    root: string,
    options: {preferredKinds?: readonly InstallerKind[]; channel?: Channel} = {},
  ) {
    this.#root = resolve(root);
    this.#channel = options.channel ?? 'stable';
    this.#preferredKinds = options.preferredKinds ?? ['msi', 'pkg', 'deb', 'rpm'];
  }

  get root(): string {
    return this.#root;
  }

  async #manifest(): Promise<ReleaseManifest> {
    const manifestPath = join(this.#root, 'manifest.json');
    const metadata = await lstat(manifestPath);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error('Update manifest must be a regular non-symlink file.');
    }
    if (metadata.size > MAXIMUM_MANIFEST_BYTES) {
      throw new Error('Update manifest exceeds the 1 MiB safety limit.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch (error) {
      throw new Error(
        `Unable to parse update manifest: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return parseManifest(parsed);
  }

  async check(
    currentVersion: string,
    platform: SupportedPlatform,
    arch: SupportedArch,
  ): Promise<UpdateCandidate | undefined> {
    const switching = runningChannel(currentVersion) !== this.#channel;
    const manifest = await this.#manifest();
    const compatibleReleases = manifest.releases
      .filter(release => runningChannel(release.version) === this.#channel &&
        (switching || compare(release.version, currentVersion) > 0))
      .sort((left, right) => compare(right.version, left.version))
      .map((release) => {
        const artifacts = release.artifacts.filter(
          (artifact) =>
            artifact.platform === platform &&
            artifact.arch === arch &&
            assertKindMatchesPlatform(artifact),
        );
        const artifact = this.#preferredKinds
          .map((kind) => artifacts.find((entry) => entry.kind === kind))
          .find((entry) => entry !== undefined);
        return {release, artifact};
      });
    const compatible = compatibleReleases.find(
      (
        value,
      ): value is {release: Release; artifact: ReleaseArtifact} =>
        value.artifact !== undefined,
    );
    if (!compatible) {
      if (switching || !manifest.releases.some(r => runningChannel(r.version) === this.#channel &&
          r.artifacts.some(a => a.platform === platform && a.arch === arch && this.#preferredKinds.includes(a.kind)))) {
        throw new Error('No matching installer in this feed. Check the selected channel and platform.');
      }
      return undefined;
    }

    const segments = safeArtifactSegments(compatible.artifact.path);
    const sourcePath = await assertNoSymlink(this.#root, segments);
    await verifyArtifact(sourcePath, compatible.artifact);
    checkDesktopData(compatible.release);
    return {
      version: compatible.release.version,
      changes: compatible.release.changes,
      artifact: compatible.artifact,
      sourcePath,
    };
  }

  async stage(
    candidate: UpdateCandidate,
    destinationDirectory: string,
    onProgress?: (progress: StageProgress) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const segments = safeArtifactSegments(candidate.artifact.path);
    const sourcePath = await assertNoSymlink(this.#root, segments);
    if (sourcePath !== candidate.sourcePath) {
      throw new Error('Update artifact path changed after it was selected.');
    }
    await verifyArtifact(sourcePath, candidate.artifact);

    const destination = await prepareDestination(destinationDirectory, candidate);
    const temporary = `${destination}.${randomUUID()}.partial`;
    let copiedBytes = 0;
    const totalBytes = candidate.artifact.size;
    try {
      const reader = createReadStream(sourcePath);
      reader.on('data', (chunk: string | Buffer) => {
        copiedBytes += Buffer.byteLength(chunk);
        onProgress?.({copiedBytes, totalBytes});
      });
      await pipeline(reader, createWriteStream(temporary, {flags: 'wx', mode: 0o600}), {signal});
      await verifyArtifact(temporary, candidate.artifact);
      signal?.throwIfAborted();
      await rename(temporary, destination);
      onProgress?.({copiedBytes: totalBytes, totalBytes});
      return destination;
    } catch (error) {
      await rm(temporary, {force: true}).catch(() => undefined);
      throw error;
    }
  }
}

export const updateSourceLimits = {
  maximumManifestBytes: MAXIMUM_MANIFEST_BYTES,
} as const;
