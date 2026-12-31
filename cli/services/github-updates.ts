import {randomUUID} from 'node:crypto';
import {open, rename, rm} from 'node:fs/promises';
import type {Channel} from '../../shared/preferences.js';
import {
  assetUrl, dataFormats, desktopPackageName, incompatibleBuild, installerDownloadTimeoutMs, latestRelease,
  releaseByVersion, ReleaseError, releaseFailure, releaseHeaders, requireAsset, updateInfo, type Release,
} from '../../shared/releases.js';
import {verifiedBytes, verifyReleaseMetadata} from './studio-updates.js';
import {fetchBoundedBytes} from './bounded-http.js';
import {preferredInstallerKinds, type SupportedArch, type SupportedPlatform} from './platform-paths.js';
import {prepareDestination, type StageProgress, type UpdateCandidate, type UpdateSource} from './update-source.js';

/** Only fixed project URLs and the matching native installer can reach the OS. */
export class GitHubUpdateSource implements UpdateSource {
  readonly #channel: Channel;
  readonly #http: typeof fetch;
  readonly #osRelease: string | undefined;
  #offer: {candidate: UpdateCandidate; release: Release; checked: boolean} | undefined;

  constructor(channel: Channel, http = fetch, osRelease?: string) {
    this.#channel = channel;
    this.#http = http;
    this.#osRelease = osRelease;
  }

  #read(signal?: AbortSignal) {
    return async (url: string) => {
      const {response, bytes} = await fetchBoundedBytes(this.#http, url,
        {headers: releaseHeaders, credentials: 'omit', signal: signal ?? null}, 12_000, 4 * 1024 * 1024)
        .catch(() => { throw new ReleaseError(releaseFailure(0)); });
      if (!response.ok) throw new ReleaseError(releaseFailure(response.status));
      try { return JSON.parse(bytes.toString('utf8')) as unknown; }
      catch { throw new Error('The release list is incomplete. Try again later.'); }
    };
  }

  async check(installed: string, platform: SupportedPlatform, arch: SupportedArch, signal?: AbortSignal) {
    this.#offer = undefined;
    const release = await latestRelease(this.#channel, this.#read(signal));
    const offer = this.#package(release, platform, arch, 'editor');
    const result = updateInfo(installed, release, requireAsset(release, offer.artifact.path));
    if (result.state === 'blocked') throw new Error(result.blockedReason);
    if (result.state !== 'available') return;
    this.#offer = {candidate: offer, release, checked: false};
    return offer;
  }

  async exact(version: string, platform: SupportedPlatform, arch: SupportedArch, signal: AbortSignal,
    product: 'studio' | 'editor' = 'editor') {
    this.#offer = undefined;
    const release = await releaseByVersion(version, this.#read(signal));
    if (release.formats?.desktop !== dataFormats.desktop) throw new Error(incompatibleBuild);
    const candidate = this.#package(release, platform, arch, product);
    await verifyReleaseMetadata(release, requireAsset(release, candidate.artifact.path), signal, this.#http);
    this.#offer = {candidate, release, checked: true};
    return candidate;
  }

  #package(release: Release, platform: SupportedPlatform, arch: SupportedArch, product: 'studio' | 'editor') {
    const kind = preferredInstallerKinds(platform, this.#osRelease)[0];
    if (!kind) throw new Error('No supported package manager. Check Releases for your system.');
    const name = product === 'studio' ? desktopPackageName(release.version, platform, arch, kind) :
      `LumenSight-${release.version}-${platform}-${arch}.${kind}`;
    const asset = requireAsset(release, name);
    return {version: release.version, notes: release.notes, sourcePath: assetUrl(release, asset),
      artifact: {kind, platform, arch, path: name, size: asset.bytes, sha256: asset.sha256}};
  }

  async stage(candidate: UpdateCandidate, destination: string, progress?: (value: StageProgress) => void, signal?: AbortSignal) {
    if (candidate !== this.#offer?.candidate) throw new Error('Check for updates again before downloading.');
    signal?.throwIfAborted();
    const {release, checked} = this.#offer;
    const asset = requireAsset(release, candidate.artifact.path);
    if (asset.bytes !== candidate.artifact.size || asset.sha256 !== candidate.artifact.sha256) {
      throw new ReleaseError('The release changed. Check for updates again.');
    }
    if (!checked) await verifyReleaseMetadata(release, asset, signal ?? new AbortController().signal, this.#http);
    const installer = await prepareDestination(destination, candidate);
    const temporary = installer + '.' + randomUUID() + '.partial';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), installerDownloadTimeoutMs);
    try {
      const timeout = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const file = await open(temporary, 'wx', 0o600);
      let copiedBytes = 0;
      try {
        for await (const part of verifiedBytes(release, asset, timeout, this.#http)) {
          copiedBytes += part.length;
          await file.writeFile(part);
          progress?.({copiedBytes, totalBytes: asset.bytes});
        }
      } finally { await file.close(); }
      timeout.throwIfAborted();
      await rename(temporary, installer);
      return installer;
    } catch {
      abort.abort();
      await rm(temporary, {force: true}).catch(() => {});
      throw new ReleaseError('The installer could not be downloaded and verified. Check your connection and disk space, then retry.');
    } finally { clearTimeout(timer); }
  }
}
