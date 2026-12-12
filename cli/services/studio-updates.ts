import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {lstat, mkdtemp, open, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import type {Channel} from '../../shared/preferences.js';
import {
  assetUrl, latestRelease, releaseFailure, releaseHeaders, requireAsset, runningChannel, updateInfo,
  type Release, type ReleaseAsset, type UpdateInfo,
} from '../../shared/releases.js';
import {fetchBoundedBytes} from './bounded-http.js';

export interface DesktopTarget {
  readonly platform: string;
  readonly arch: string;
  readonly version: string;
}

export interface DesktopOffer {
  readonly release: Release;
  readonly archive: ReleaseAsset;
  readonly info: UpdateInfo;
}
const checkFailed = 'The release did not verify. Delete the incomplete download and get a fresh copy from GitHub Releases.';
const metadataLimit = 64 * 1024;

function archiveName(version: string, {platform, arch}: DesktopTarget) {
  if (!['win32', 'darwin', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    throw new Error('No desktop installer is available for this system. Open the build instructions.');
  }
  return 'LumenSight-Desktop-' + version + '-' + platform + '-' + arch + (platform === 'linux' ? '.tar.gz' : '.zip');
}

export async function checkDesktop(
  target: DesktopTarget, channel: Channel, http = fetch, signal?: AbortSignal,
): Promise<DesktopOffer> {
  const request: typeof fetch = (url, options) => {
    signal?.throwIfAborted();
    if (!signal) return http(url, options);
    return http(url, {...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal});
  };
  const release = await latestRelease(channel, async url => {
    try {
      const {response, bytes} = await fetchBoundedBytes(request, url, {headers: releaseHeaders, credentials: 'omit'}, 12_000, 4 * 1024 * 1024);
      if (!response.ok) throw new ReleaseError(releaseFailure(response.status));
      return JSON.parse(bytes.toString('utf8')) as unknown;
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new Error(releaseFailure(0));
    }
  });
  const archive = requireAsset(release, archiveName(release.version, target));
  for (const name of ['build.json', 'SHA256SUMS']) {
    if (requireAsset(release, name).bytes > metadataLimit) throw new Error(checkFailed);
  }
  return {release, archive, info: updateInfo(target.version, release, archive)};
}

class ReleaseError extends Error {}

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

/** Offline checks cannot authenticate a publisher. Do not extract or run a user-selected file. */
export async function verifyLocalRelease(folder: string, target: DesktopTarget, channel: Channel) {
  try {
    const sums = await safeMetadata(join(folder, 'SHA256SUMS'));
    const build = verifyBuild(await safeMetadata(join(folder, 'build.json')), sums, channel);
    const name = archiveName(build.version, target);
    const file = join(folder, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size < 1 || stat.size > 2 ** 31) throw new ReleaseError(checkFailed);
    const hash = createHash('sha256');
    let size = 0;
    for await (const part of createReadStream(file)) {
      size += part.length;
      if (size > stat.size) throw new ReleaseError(checkFailed);
      hash.update(part);
    }
    if (size !== stat.size || hash.digest('hex') !== checksum(sums, name)) throw new ReleaseError(checkFailed);
    return {file, ...build};
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new Error('Choose a release folder containing build.json, SHA256SUMS and the archive for this computer.');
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

async function* verifiedBytes(release: Release, asset: ReleaseAsset, signal: AbortSignal, http: typeof fetch,
  progress?: (percent: number) => void) {
  const reader = (await assetResponse(release, asset, signal, http)).getReader();
  const hash = createHash('sha256');
  let received = 0;
  let prior = -1;
  try {
    for (;;) {
      const chunk = await reader.read();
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

async function extractDesktop(archive: string, directory: string, release: Release): Promise<string> {
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const folder = (release.channel === 'nightly' ? 'LumenSight Nightly' : 'LumenSight') + (mac ? '.app' : '');
  const tar = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
  const run = promisify(execFile);
  const options = {cwd: directory, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
    env: {LANG: 'C', ...(windows ? {SystemRoot: process.env.SystemRoot} : {PATH: '/usr/bin:/bin'})}};
  const {stdout} = await run(tar, ['-tf', archive], options);
  verifyContents(stdout, folder, mac);
  await run(tar, ['-xf', archive], options);
  const app = join(directory, folder);
  const binary = mac ? join(app, 'Contents', 'MacOS', 'Electron') : join(app, windows ? 'LumenSight.exe' : 'LumenSight');
  const resources = mac ? join(app, 'Contents', 'Resources') : join(app, 'resources');
  const metadata: unknown = JSON.parse((await safeMetadata(join(resources, 'app', 'package.json'))).toString('utf8'));
  if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || metadata.version !== release.version ||
      !(await lstat(app)).isDirectory() || !(await lstat(binary)).isFile()) throw new Error(checkFailed);
  return mac ? app : binary;
}

/** The running installation is never replaced. Only offer a launch location after full verification. */
export async function installDesktop(offer: DesktopOffer, destination: string, signal: AbortSignal,
  progress: (percent: number) => void, http = fetch): Promise<string> {
  const {release, archive} = offer;
  if (offer.info.state !== 'available' ||
      archive.name !== archiveName(release.version, process)) throw new Error(checkFailed);
  const readMetadata = async (name: string) => {
    const asset = requireAsset(release, name);
    if (asset.bytes > metadataLimit) throw new ReleaseError(checkFailed);
    const parts: Uint8Array[] = [];
    for await (const part of verifiedBytes(release, asset, AbortSignal.any([signal, AbortSignal.timeout(20_000)]), http)) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  };
  let location: string | undefined;
  try {
    const sums = await readMetadata('SHA256SUMS');
    const metadata = await readMetadata('build.json');
    const build = verifyBuild(metadata, sums, release.channel);
    if (build.sha !== release.sha || build.tag !== release.tag || checksum(sums, archive.name) !== archive.sha256) {
      throw new ReleaseError(checkFailed);
    }
    signal.throwIfAborted();
    location = await mkdtemp(join(destination, 'LumenSight-' + release.version + '-'));
    const archivePath = join(location, archive.name);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]);
    await pipeline(verifiedBytes(release, archive, timeout, http, progress),
      createWriteStream(archivePath, {flags: 'wx', mode: 0o600}), {signal: timeout});
    await writeFile(join(location, 'build.json'), metadata, {flag: 'wx'});
    await writeFile(join(location, 'SHA256SUMS'), sums, {flag: 'wx'});
    signal.throwIfAborted();
    progress(100);
    const installed = await extractDesktop(archivePath, location, release);
    signal.throwIfAborted();
    return installed;
  } catch (error) {
    if (location && dirname(resolve(location)) === resolve(destination)) await rm(location, {recursive: true, force: true}).catch(() => undefined);
    if (signal.aborted) throw new Error('Update cancelled. The running version is unchanged.');
    if (error instanceof ReleaseError) throw error;
    throw new Error('Could not install the release. Check the connection, free space and system tar, then retry or use GitHub Releases.');
  }
}
