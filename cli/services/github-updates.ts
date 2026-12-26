import {createHash, randomUUID} from 'node:crypto';
import {open, rename, rm} from 'node:fs/promises';
import type {Channel} from '../../shared/preferences.js';
import {
  assetUrl, installerDownloadTimeoutMs, latestRelease, releaseFailure, releaseHeaders, requireAsset, updateInfo,
} from '../../shared/releases.js';
import {fetchBoundedBytes} from './bounded-http.js';
import {preferredInstallerKinds, type SupportedArch, type SupportedPlatform} from './platform-paths.js';
import {prepareDestination, type StageProgress, type UpdateCandidate, type UpdateSource} from './update-source.js';

/** Only fixed project URLs and the matching native installer can reach the OS. */
export class GitHubUpdateSource implements UpdateSource {
  readonly #channel: Channel;
  readonly #http: typeof fetch;
  readonly #osRelease: string | undefined;
  #offer: UpdateCandidate | undefined;

  constructor(channel: Channel, http = fetch, osRelease?: string) {
    this.#channel = channel;
    this.#http = http;
    this.#osRelease = osRelease;
  }

  async check(installed: string, platform: SupportedPlatform, arch: SupportedArch, signal?: AbortSignal) {
    this.#offer = undefined;
    const release = await latestRelease(this.#channel, async url => {
      const {response, bytes} = await fetchBoundedBytes(this.#http, url,
        {headers: releaseHeaders, credentials: 'omit', signal: signal ?? null}, 12_000, 4 * 1024 * 1024)
        .catch(() => { throw new Error(releaseFailure(0)); });
      if (!response.ok) throw new Error(releaseFailure(response.status));
      try { return JSON.parse(bytes.toString('utf8')) as unknown; }
      catch { throw new Error('The release list is incomplete. Try again later.'); }
    });
    const kind = preferredInstallerKinds(platform, this.#osRelease)[0];
    if (!kind) throw new Error('No supported package manager. Check Releases for your system.');
    const name = `LumenSight-${release.version}-${platform}-${arch}.${kind}`;
    const asset = requireAsset(release, name);
    const result = updateInfo(installed, release, asset);
    if (result.state === 'blocked') throw new Error(result.blockedReason);
    if (result.state !== 'available') return;
    this.#offer = {version: release.version, notes: release.notes, sourcePath: assetUrl(release, asset),
      artifact: {kind, platform, arch, path: name, size: asset.bytes, sha256: asset.sha256}};
    return this.#offer;
  }

  async stage(candidate: UpdateCandidate, destination: string, progress?: (value: StageProgress) => void, signal?: AbortSignal) {
    if (candidate !== this.#offer) throw new Error('Check for updates again before downloading.');
    signal?.throwIfAborted();
    const {size, sha256} = candidate.artifact;
    const installer = await prepareDestination(destination, candidate);
    const temporary = installer + '.' + randomUUID() + '.partial';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), installerDownloadTimeoutMs);
    try {
      const response = await this.#http(candidate.sourcePath, {
        signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal, credentials: 'omit', headers: {'User-Agent': 'LumenSight-Updates'},
      });
      if (!response.ok || !response.body || (response.url && !response.url.startsWith('https://'))) {
        throw new Error('Download failed');
      }
      const hash = createHash('sha256');
      const file = await open(temporary, 'wx', 0o600);
      let copiedBytes = 0;
      try {
        for await (const part of response.body) {
          signal?.throwIfAborted();
          copiedBytes += part.length;
          if (copiedBytes > size) throw new Error('Wrong size');
          hash.update(part);
          await file.writeFile(part);
          progress?.({copiedBytes, totalBytes: size});
        }
        if (copiedBytes !== size || hash.digest('hex') !== sha256) throw new Error('Integrity mismatch');
      } finally { await file.close(); }
      signal?.throwIfAborted();
      await rename(temporary, installer);
      return installer;
    } catch {
      abort.abort();
      await rm(temporary, {force: true}).catch(() => {});
      throw new Error('The installer could not be downloaded and verified. Check your connection and disk space, then retry.');
    } finally { clearTimeout(timer); }
  }
}
