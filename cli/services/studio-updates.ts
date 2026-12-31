import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {lstat, mkdir, mkdtemp, open, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import type {Channel} from '../../shared/preferences.js';
import {
  assetUrl, dataFormats, desktopPackageName, formatMarker, incompatibleBuild, installerDownloadTimeoutMs, latestRelease, releaseFailure,
  releaseByVersion, ReleaseError, releaseFrom, releaseHeaders, requireAsset, runningChannel, updateInfo,
  type Release, type ReleaseAsset, type UpdateInfo,
} from '../../shared/releases.js';
import {fetchBoundedBytes} from './bounded-http.js';
import {preferredInstallerKinds} from './platform-paths.js';

export interface DesktopTarget {
  readonly platform: string;
  readonly arch: string;
  readonly version: string;
  readonly osRelease?: string;
  readonly portable?: boolean;
}

export interface DesktopOffer {
  readonly release: Release;
  readonly installer: ReleaseAsset;
  readonly portable?: boolean;
  readonly info: UpdateInfo;
}
const checkFailed = 'The release did not verify. Keep your current version and check for updates again.';
const metadataLimit = 64 * 1024;

function packageName(version: string, {platform, arch, osRelease}: DesktopTarget, portable = false) {
  if ((platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') || !['x64', 'arm64'].includes(arch)) {
    throw new Error('No desktop installer is available for this system. Open the build instructions.');
  }
  const kind = portable ? (platform === 'linux' ? 'tar.gz' : 'zip') : preferredInstallerKinds(platform, osRelease)[0];
  if (!kind) throw new Error('No matching installer was found. Check GitHub Releases.');
  return desktopPackageName(version, platform, arch, kind);
}

export async function checkDesktop(
  target: DesktopTarget, channel: Channel, http = fetch, signal?: AbortSignal, exact?: string,
): Promise<DesktopOffer> {
  const request: typeof fetch = (url, options) => {
    signal?.throwIfAborted();
    if (!signal) return http(url, options);
    return http(url, {...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal});
  };
  const read = async (url: string) => {
    try {
      const {response, bytes} = await fetchBoundedBytes(request, url, {headers: releaseHeaders, credentials: 'omit'}, 12_000, 4 * 1024 * 1024);
      if (!response.ok) throw new ReleaseError(releaseFailure(response.status));
      return JSON.parse(bytes.toString('utf8')) as unknown;
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new Error(releaseFailure(0));
    }
  };
  const release = exact ? await releaseByVersion(exact, read) : await latestRelease(channel, read);
  const installer = requireAsset(release, packageName(release.version, target, target.portable));
  for (const name of ['build.json', 'SHA256SUMS']) {
    if (requireAsset(release, name).bytes > metadataLimit) throw new Error(checkFailed);
  }
  return {release, installer, ...(target.portable ? {portable: true} : {}), info: updateInfo(target.version, release, installer)};
}

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function checksum(sums: Buffer, name: string): string {
  const lines = sums.toString('utf8').split(/\r?\n/u).filter(line => line.endsWith('  ' + name));
  const line = lines[0];
  if (lines.length !== 1 || !line || line.slice(64) !== '  ' + name || !/^[0-9a-f]{64}$/u.test(line.slice(0, 64))) {
    throw new ReleaseError(checkFailed);
  }
  return line.slice(0, 64);
}

function verifyBuild(bytes: Buffer, sums: Buffer, channel: Channel) {
  if (checksum(sums, 'build.json') !== digest(bytes)) throw new ReleaseError(checkFailed);
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new ReleaseError(checkFailed); }
  if (!value || typeof value !== 'object' || !('channel' in value) || value.channel !== channel ||
      !('sha' in value) || typeof value.sha !== 'string' || !/^[a-f0-9]{40}$/u.test(value.sha) ||
      !('tag' in value) || typeof value.tag !== 'string' || !value.tag.startsWith('v') ||
      runningChannel(value.tag.slice(1)) !== channel) {
    throw new ReleaseError('This build does not match the selected channel. Check the channel and release files.');
  }
  if (!('formats' in value) || !value.formats || typeof value.formats !== 'object' ||
      !('desktop' in value.formats) || value.formats.desktop !== dataFormats.desktop) {
    throw new ReleaseError(incompatibleBuild);
  }
  return {tag: value.tag, version: value.tag.slice(1), sha: value.sha, channel};
}

async function safeMetadata(path: string): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > metadataLimit) throw new ReleaseError(checkFailed);
  const file = await open(path, 'r');
  try {
    const buf = Buffer.alloc(metadataLimit + 1);
    const {bytesRead} = await file.read(buf);
    if (bytesRead !== stat.size) throw new ReleaseError(checkFailed);
    return buf.subarray(0, bytesRead);
  } finally { await file.close(); }
}

async function verifyFile(file: string, sha256: string, expectedSize?: number, signal?: AbortSignal) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > 2 ** 31 || (expectedSize !== undefined && stat.size !== expectedSize)) {
    throw new ReleaseError(checkFailed);
  }
  const hash = createHash('sha256');
  let size = 0;
  for await (const part of createReadStream(file, {signal})) {
    size += part.length;
    if (size > stat.size) throw new ReleaseError(checkFailed);
    hash.update(part);
  }
  if (size !== stat.size || hash.digest('hex') !== sha256) throw new ReleaseError(checkFailed);
}

/** Offline checks cannot authenticate a publisher. Do not extract or run a user-selected file. */
export async function verifyLocalRelease(folder: string, target: DesktopTarget, channel: Channel, signal?: AbortSignal) {
  try {
    const sums = await safeMetadata(join(folder, 'SHA256SUMS'));
    const build = verifyBuild(await safeMetadata(join(folder, 'build.json')), sums, channel);
    let name = packageName(build.version, target);
    try { await lstat(join(folder, name)); } catch (error) {
      if (!isMissing(error)) throw error;
      name = packageName(build.version, target, true);
    }
    const file = join(folder, name);
    await verifyFile(file, checksum(sums, name), undefined, signal);
    return {file, ...build};
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new Error('Choose a release folder containing build.json, SHA256SUMS and the installer or portable archive for this computer.');
  }
}

async function assetResponse(release: Release, asset: ReleaseAsset, signal: AbortSignal, http: typeof fetch) {
  let url = assetUrl(release, asset);
  // GitHub sends one signed redirect to asset storage. No account credentials accompany either request.
  for (let i = 0; i < 2; i++) {
    const response = await http(url, {signal, redirect: 'manual', credentials: 'omit'});
    if (response.status === 200 && response.body) return response.body;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (i || ![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw new ReleaseError(releaseFailure(response.status));
    }
    const next = new URL(location);
    if (next.protocol !== 'https:' || next.username || next.password || next.port ||
        !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(next.hostname)) {
      throw new ReleaseError(checkFailed);
    }
    url = next.href;
  }
  throw new ReleaseError(checkFailed);
}

export async function* verifiedBytes(release: Release, asset: ReleaseAsset, signal: AbortSignal, http: typeof fetch,
  progress?: (percent: number) => void) {
  const reader = (await assetResponse(release, asset, signal, http)).getReader();
  const hash = createHash('sha256');
  let received = 0;
  let prior = -1;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > asset.bytes) throw new ReleaseError(checkFailed);
      hash.update(chunk.value);
      const percent = Math.floor(100 * received / asset.bytes);
      if (prior !== percent) progress?.(percent);
      prior = percent;
      yield chunk.value;
    }
    if (received !== asset.bytes || hash.digest('hex') !== asset.sha256) throw new ReleaseError(checkFailed);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function verifyContents(list: string, directory: string, mac: boolean): void {
  const names = list.replace(/\r?\n$/u, '').split(/\r?\n/u);
  if (!names.length || names.length > 120_000) throw new Error(checkFailed);
  for (const name of names) {
    const parts = name.split('/');
    if ((parts[0] !== directory && !(mac && parts[0] === '__MACOSX')) ||
        parts.some(part => part === '..' || part === '.') || /[\\:\0]/u.test(name)) throw new Error(checkFailed);
  }
}

async function extractDesktop(archive: string, directory: string, release: Release, signal: AbortSignal): Promise<string> {
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const folder = (release.channel === 'nightly' ? 'LumenSight Nightly' : 'LumenSight') + (mac ? '.app' : '');
  const tar = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
  const run = promisify(execFile);
  const options = {cwd: directory, signal, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
    env: {LANG: 'C', ...(windows ? {SystemRoot: process.env.SystemRoot} : {PATH: '/usr/bin:/bin'})}};
  const {stdout} = await run(tar, ['-tf', archive], options);
  verifyContents(stdout, folder, mac);
  if (mac) await run('/usr/bin/ditto', ['-x', '-k', archive, directory], options);
  else await run(tar, ['-xf', archive], options);
  const app = join(directory, folder);
  const binary = mac ? join(app, 'Contents', 'MacOS', 'Electron') : join(app, windows ? 'LumenSight.exe' : 'LumenSight');
  const resources = mac ? join(app, 'Contents', 'Resources') : join(app, 'resources');
  const metadata: unknown = JSON.parse((await safeMetadata(join(resources, 'app', 'package.json'))).toString('utf8'));
  if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || metadata.version !== release.version ||
      !(await lstat(app)).isDirectory() || !(await lstat(binary)).isFile()) throw new Error(checkFailed);
  return mac ? app : binary;
}

async function checkedMetadata(offer: DesktopOffer, asset: ReleaseAsset, signal: AbortSignal, http: typeof fetch, recovery = false) {
  const {release} = offer;
  if (offer.info.state !== (recovery ? 'current' : 'available') || release.formats?.desktop !== dataFormats.desktop) {
    throw new ReleaseError(incompatibleBuild);
  }
  return verifyReleaseMetadata(release, asset, signal, http);
}

export async function verifyReleaseMetadata(release: Release, asset: ReleaseAsset, signal: AbortSignal, http: typeof fetch) {
  const readMetadata = async (name: string) => {
    const asset = requireAsset(release, name);
    if (asset.bytes > metadataLimit) throw new ReleaseError(checkFailed);
    const parts: Uint8Array[] = [];
    for await (const part of verifiedBytes(release, asset, AbortSignal.any([signal, AbortSignal.timeout(20_000)]), http)) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  };
  const sums = await readMetadata('SHA256SUMS');
  const metadata = await readMetadata('build.json');
  const build = verifyBuild(metadata, sums, release.channel);
  if (build.sha !== release.sha || build.tag !== release.tag || checksum(sums, asset.name) !== asset.sha256) {
    throw new ReleaseError(checkFailed);
  }
  return {sums, metadata};
}

async function download(release: Release, asset: ReleaseAsset, path: string, signal: AbortSignal,
  progress: (percent: number) => void, http: typeof fetch) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(installerDownloadTimeoutMs)]);
  await pipeline(verifiedBytes(release, asset, timeout, http, progress),
    createWriteStream(path, {flags: 'wx', mode: 0o600}), {signal: timeout});
  signal.throwIfAborted();
}

export interface ReadyInstaller {
  readonly info: UpdateInfo;
  readonly file: string;
  readonly sha256: string;
}

function updateFolder(cache: string, channel: Channel, portable = false) {
  return join(cache, (portable ? 'studio-portable-' : 'studio-update-') + channel);
}

async function savedInstaller(directory: string, target: DesktopTarget, channel: Channel) {
  const source = await safeMetadata(join(directory, 'ready.json'));
  const release = releaseFrom(JSON.parse(source.toString('utf8')), channel);
  const installer = requireAsset(release, packageName(release.version, target, target.portable));
  const info = updateInfo(target.version, release, installer);
  if (info.state === 'blocked') throw new ReleaseError(incompatibleBuild);
  return {info, file: join(directory, installer.name), sha256: installer.sha256};
}

/** Recheck a postponed package at launch and just before an explicit OS handoff. */
export async function readyInstaller(cache: string, target: DesktopTarget, channel: Channel, signal?: AbortSignal):
  Promise<ReadyInstaller | undefined> {
  const directory = updateFolder(cache, channel, target.portable);
  try {
    if (!(await lstat(directory)).isDirectory()) throw new ReleaseError(checkFailed);
    const ready = await savedInstaller(directory, target, channel);
    if (ready.info.state !== 'available') return;
    await verifyFile(ready.file, ready.sha256, ready.info.bytes, signal);
    return ready;
  } catch (error) {
    if (isMissing(error)) return;
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError('Could not verify the saved installer. Download a fresh copy.');
  }
}

/** No OS interaction here. Only a verified package may replace a postponed one. */
export async function stageInstaller(offer: DesktopOffer, cache: string, signal: AbortSignal,
  progress: (percent: number) => void, http = fetch): Promise<ReadyInstaller> {
  const {release, installer, info} = offer;
  if (installer.name !== packageName(release.version, process, offer.portable)) throw new ReleaseError(checkFailed);
  const directory = updateFolder(cache, release.channel, offer.portable);
  const file = join(directory, installer.name);
  const partial = join(directory, 'download.part');
  const receipt = join(directory, 'ready.tmp');
  let writing = false;
  try {
    await checkedMetadata(offer, installer, signal, http);
    signal.throwIfAborted();
    await mkdir(directory, {recursive: true, mode: 0o700});
    if (!(await lstat(directory)).isDirectory()) throw new ReleaseError(checkFailed);
    const previous = await savedInstaller(directory,
      {platform: process.platform, arch: process.arch, version: release.version, portable: !!offer.portable}, release.channel).catch(() => undefined);
    // A single Studio instance owns each running profile. Clear only its two
    // interrupted writes, never another build's files or a user-selected folder.
    writing = true;
    await rm(partial, {force: true});
    await rm(receipt, {force: true});
    await download(release, installer, partial, signal, progress, http);
    // Keep the verified publisher digest and identity in the same strict wire
    // shape accepted by releaseFrom. Paths are always derived from the target.
    await writeFile(receipt, JSON.stringify({
      tag_name: release.tag, target_commitish: release.sha, draft: false,
      prerelease: release.channel === 'nightly', body: formatMarker + '\n## Changes\n' + info.notes.slice(0, 8000),
      assets: [{name: installer.name, size: installer.bytes, digest: 'sha256:' + installer.sha256, state: 'uploaded'}],
    }), {flag: 'wx', mode: 0o600});
    signal.throwIfAborted();
    await rename(partial, file);
    await rename(receipt, join(directory, 'ready.json'));
    if (previous && previous.file !== file) {
      await verifyFile(previous.file, previous.sha256, previous.info.bytes, signal)
        .then(() => rm(previous.file, {force: true})).catch(() => {});
    }
    return {info, file, sha256: installer.sha256};
  } catch (error) {
    if (writing) {
      await rm(partial, {force: true}).catch(() => undefined);
      await rm(receipt, {force: true}).catch(() => undefined);
    }
    if (signal.aborted) throw new Error('Download cancelled. The running version is unchanged.');
    if (error instanceof ReleaseError) throw error;
    throw new Error('Could not save the installer. Check your connection and free space, then retry.');
  }
}

/** Revalidate the exact published archive before extracting it into private staging. */
export async function unpackReady(offer: DesktopOffer, file: string, directory: string,
  signal: AbortSignal, http = fetch) {
  if (!offer.portable) throw new ReleaseError(checkFailed);
  const {installer, release} = offer;
  await checkedMetadata(offer, installer, signal, http);
  await verifyFile(file, installer.sha256, installer.bytes, signal);
  return extractDesktop(file, directory, release, signal);
}

/** Extract a private copy for comparison, without touching the running app. */
export async function installDesktop(offer: DesktopOffer, destination: string, signal: AbortSignal,
  progress: (percent: number) => void, http = fetch, recovery = false): Promise<string> {
  const {release} = offer;
  const archive = requireAsset(release, packageName(release.version, process, true));
  let location: string | undefined;
  try {
    const {sums, metadata} = await checkedMetadata(offer, archive, signal, http, recovery);
    signal.throwIfAborted();
    location = await mkdtemp(join(destination, 'LumenSight-' + release.version + '-'));
    const archivePath = join(location, archive.name);
    await download(release, archive, archivePath, signal, progress, http);
    await writeFile(join(location, 'build.json'), metadata, {flag: 'wx'});
    await writeFile(join(location, 'SHA256SUMS'), sums, {flag: 'wx'});
    signal.throwIfAborted();
    progress(100);
    const installed = await extractDesktop(archivePath, location, release, signal);
    signal.throwIfAborted();
    return installed;
  } catch (error) {
    if (location && dirname(resolve(location)) === resolve(destination)) await rm(location, {recursive: true, force: true}).catch(() => undefined);
    if (signal.aborted) throw new Error('Update cancelled. The running version is unchanged.');
    if (error instanceof ReleaseError) throw error;
    throw new Error('Could not install the release. Check the connection, free space and system tar, then retry or use GitHub Releases.');
  }
}
