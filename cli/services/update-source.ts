import {createHash, randomUUID} from 'node:crypto';
import type {Channel} from '../../shared/preferences.js';
import {compareReleaseVersions, dataFormats, incompatibleBuild, runningChannel} from '../../shared/releases.js';
import {
  createReadStream,
  createWriteStream,
  type BigIntStats,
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
import {basename, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {pipeline} from 'node:stream/promises';
import type {
  InstallerKind,
  SupportedArch,
  SupportedPlatform,
} from './platform-paths.js';

const MAXIMUM_MANIFEST_BYTES = 1024 * 1024;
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
  readonly version: string;
  readonly desktopFormat: number | undefined;
  readonly notes: string;
  readonly artifacts: readonly ReleaseArtifact[];
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly releases: readonly Release[];
}

export interface UpdateCandidate {
  readonly version: string;
  readonly notes?: string;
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

export function compareVersions(left: string, right: string): number {
  return Math.sign(compareReleaseVersions(left, right));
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
      desktopFormat: typeof entry.desktopFormat === 'number' ? entry.desktopFormat : undefined,
      notes: typeof entry.notes === 'string' ? entry.notes.slice(0, 16_384) : '',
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

async function sha256(path: string, signal?: AbortSignal): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path, signal ? {signal} : undefined)) {
    digest.update(chunk);
  }
  return digest.digest('hex');
}

async function checkArtifactSize(
  path: string,
  artifact: ReleaseArtifact,
): Promise<void> {
  const metadata = await stat(path);
  if (!metadata.isFile()) {
    throw new Error(`Update artifact is not a regular file: ${path}`);
  }
  if (metadata.size !== artifact.size) {
    throw new Error(
      `Update artifact size mismatch: expected ${artifact.size}, received ${metadata.size}.`,
    );
  }
}

function checkArtifactDigest(actualDigest: string, artifact: ReleaseArtifact): void {
  if (actualDigest !== artifact.sha256.toLowerCase()) {
    throw new Error('Update artifact SHA-256 verification failed.');
  }
}

async function verifyArtifact(path: string, artifact: ReleaseArtifact, signal?: AbortSignal): Promise<void> {
  await checkArtifactSize(path, artifact);
  checkArtifactDigest(await sha256(path, signal), artifact);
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
export async function verifiedCache(root: string, candidate: UpdateCandidate, signal?: AbortSignal) {
  try {
    runningChannel(candidate.version);
    const path = await assertNoSymlink(root, [candidate.version, ...safeArtifactSegments(basename(candidate.artifact.path))]);
    await verifyArtifact(path, candidate.artifact, signal);
    return path;
  } catch { signal?.throwIfAborted(); return undefined; }
}

export class DirectoryUpdateSource implements UpdateSource {
  readonly #channel: Channel;
  readonly #root: string;
  readonly #preferredKinds: readonly InstallerKind[];
  #availability: {verified?: {identity: string; metadata: BigIntStats}} = {};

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
    signal?: AbortSignal,
  ): Promise<UpdateCandidate | undefined> {
    const availability = this.#availability;
    const previouslyVerified = availability.verified;
    delete availability.verified;
    signal?.throwIfAborted();
    const switching = runningChannel(currentVersion) !== this.#channel;
    const manifest = await this.#manifest();
    const compatibleReleases = manifest.releases
      .filter(release => runningChannel(release.version) === this.#channel &&
        (switching || compareVersions(release.version, currentVersion) > 0))
      .sort((left, right) => compareVersions(right.version, left.version))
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
      return undefined;
    }

    if (compatible.release.desktopFormat !== dataFormats.desktop) throw new Error(incompatibleBuild);
    const segments = safeArtifactSegments(compatible.artifact.path);
    const sourcePath = await assertNoSymlink(this.#root, segments);
    const identity = JSON.stringify([
      sourcePath, compatible.release.version, compatible.artifact,
    ]);
    const before = await stat(sourcePath, {bigint: true});
    // Availability polling may reuse one prior verification of an unchanged
    // file. This is not an installation trust boundary: stage always hashes
    // both the source and the copied installer again.
    if (!before.isFile() || previouslyVerified?.identity !== identity ||
        !sameArtifactMetadata(previouslyVerified.metadata, before)) {
      await verifyArtifact(sourcePath, compatible.artifact, signal);
      const after = await stat(sourcePath, {bigint: true});
      if (!sameArtifactMetadata(before, after)) {
        throw new Error('Update artifact changed during verification. Retry the update check.');
      }
    }
    signal?.throwIfAborted();
    availability.verified = {identity, metadata: before};
    return {
      version: compatible.release.version,
      notes: compatible.release.notes,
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
    // An already-running poll may finish after staging discovers corruption.
    // Its result belongs to the previous cache and must not repopulate this one.
    this.#availability = {};
    const segments = safeArtifactSegments(candidate.artifact.path);
    const sourcePath = await assertNoSymlink(this.#root, segments);
    if (sourcePath !== candidate.sourcePath) {
      throw new Error('Update artifact path changed after it was selected.');
    }
    await checkArtifactSize(sourcePath, candidate.artifact);

    signal?.throwIfAborted();
    const destination = await prepareDestination(destinationDirectory, candidate);
    const temporary = `${destination}.${randomUUID()}.partial`;
    let copiedBytes = 0;
    const totalBytes = candidate.artifact.size;
    try {
      const digest = createHash('sha256');
      await pipeline(
        createReadStream(sourcePath),
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            copiedBytes += chunk.length;
            if (copiedBytes > totalBytes) throw new Error('Update artifact grew during staging.');
            digest.update(chunk);
            if (copiedBytes < totalBytes) onProgress?.({copiedBytes, totalBytes});
            yield chunk;
          }
        },
        createWriteStream(temporary, {flags: 'wx', mode: 0o600}),
        signal ? {signal} : {},
      );
      checkArtifactDigest(digest.digest('hex'), candidate.artifact);
      await verifyArtifact(temporary, candidate.artifact, signal);
      // Keep the previous verified artifact until replacement commits.
      onProgress?.({copiedBytes: totalBytes, totalBytes});
      signal?.throwIfAborted();
      await rename(temporary, destination);
      return destination;
    } catch (error) {
      this.#availability = {};
      await rm(temporary, {force: true}).catch(() => undefined);
      throw error;
    }
  }
}

function sameArtifactMetadata(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs && left.mode === right.mode;
}

export const updateSourceLimits = {
  maximumManifestBytes: MAXIMUM_MANIFEST_BYTES,
} as const;
