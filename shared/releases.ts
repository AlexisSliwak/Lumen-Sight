import type {Channel} from './preferences.js';

export const projectUrl = 'https://github.com/AlexisSliwak/Lumen-Sight';
const api = 'https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases';
export const releaseHeaders = {Accept: 'application/vnd.github+json', 'User-Agent': 'LumenSight-Updates'};
export const releasesUrl = projectUrl + '/releases';

export interface ReleaseAsset {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface Release {
  readonly tag: string;
  readonly changes: string;
  readonly desktopData: number;
  readonly sha: string;
  readonly channel: Channel;
  readonly version: string;
  readonly assets: readonly ReleaseAsset[];
}

export type VersionState = 'available' | 'current' | 'ahead';
export interface UpdateInfo {
  readonly version: string;
  readonly channel: Channel;
  readonly state: VersionState;
  readonly bytes: number;
}

function parseVersion(version: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.(\d{12})\.([1-9]\d*))?$/u.exec(version);
  if (!match || version.length > 80) return;
  const parts = match.slice(1).filter(v => v !== undefined).map(Number);
  if (!parts.every(Number.isSafeInteger)) return;
  const channel: Channel = match[4] ? 'nightly' : 'stable';
  return {parts, channel};
}

export function runningChannel(version: string): Channel {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error('Unrecognized app version. Use a published LumenSight build.');
  return parsed.channel;
}

export function compare(a: string, b: string) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right || left.channel !== right.channel) throw new Error('Release versions cannot be compared.');
  for (let i = 0; i < left.parts.length; ++i) {
    const delta = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

export function updateInfo(installed: string, release: Release, asset: ReleaseAsset): UpdateInfo {
  const {version, channel} = release;
  // A switch back to Stable must still work when its numeric version is lower.
  const delta = runningChannel(installed) === channel ? compare(installed, version) : -1;
  return {version, channel, state: delta < 0 ? 'available' : delta > 0 ? 'ahead' : 'current', bytes: asset.bytes};
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function publishedVersion(value: unknown, channel: Channel): string | undefined {
  if (!record(value) || value.draft !== false || value.prerelease !== (channel === 'nightly') ||
      typeof value.tag_name !== 'string' || !value.tag_name.startsWith('v')) return;
  const version = value.tag_name.slice(1);
  return parseVersion(version)?.channel === channel ? version : undefined;
}

export function releaseFrom(value: unknown, channel: Channel): Release {
  const version = publishedVersion(value, channel);
  if (!version || !record(value) || typeof value.target_commitish !== 'string' ||
      !/^[a-f0-9]{40}$/u.test(value.target_commitish) || !Array.isArray(value.assets) ||
      value.assets.length > 64) throw new Error('Release details do not match the selected channel. Check GitHub Releases.');
  const assets = value.assets.map((a: unknown) => {
    if (!record(a) || a.state !== 'uploaded' || typeof a.name !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,190}$/u.test(a.name) ||
        typeof a.size !== 'number' || !Number.isSafeInteger(a.size) || a.size < 1 || a.size > 2 ** 31 ||
        typeof a.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(a.digest)) {
      throw new Error('Release verification information is incomplete. Retry once publishing finishes.');
    }
    return {name: a.name, bytes: a.size, sha256: a.digest.slice(7)};
  });
  if (new Set(assets.map(a => a.name)).size !== assets.length) {
    throw new Error('The release has conflicting files. Wait for a corrected release.');
  }
  const body = typeof value.body === 'string' ? value.body.replaceAll('\r', '') : '';
  const revision = /^<!-- lumensight-desktop-data ([1-9]\d*) -->$/mu.exec(body)?.[1];
  const changes = (body.split('\n## Changes\n')[1] ?? '').trim();
  return {version, channel, tag: 'v' + version, sha: value.target_commitish, assets,
    changes, desktopData: Number(revision ?? 0)};
}

// Increment only when preferences, protected sessions or recoverable worlds
// stop round-tripping across builds. Until migration exists, refuse that switch.
export function checkDesktopData(release: Pick<Release, 'desktopData' | 'changes'>) {
  if (release.desktopData !== 1) throw new Error(
    'This build cannot confirm compatibility with your layouts, drafts and sign-ins. Keep this version and check for a compatible release.');
  if (!release.changes || release.changes.length > 65536) throw new Error(
    'The release notes are missing or incomplete. Check again after publication.');
}

export function requireAsset(release: Release, name: string): ReleaseAsset {
  const asset = release.assets.find(a => a.name === name);
  if (!asset) throw new Error('No matching package was published for this device. Check GitHub Releases.');
  return asset;
}

export function assetUrl(release: Release, asset: ReleaseAsset): string {
  // Construct from the fixed project and validated names. Never launch an API-supplied URL.
  return releasesUrl + '/download/' + release.tag + '/' + asset.name;
}

export async function latestRelease(
  channel: Channel, read: (url: string) => Promise<unknown>,
): Promise<Release> {
  if (channel === 'stable') return releaseFrom(await read(api + '/latest'), channel);
  // A run of stable-only releases must not make a Nightly request silently install Stable.
  for (let page = 1; page <= 5; ++page) {
    const rows = await read(api + '?per_page=30&page=' + page);
    if (!Array.isArray(rows)) throw new Error('The release list is unavailable. Try again later.');
    let newest: string | undefined;
    let row: unknown;
    for (const entry of rows) {
      const version = publishedVersion(entry, channel);
      if (version && (!newest || compare(version, newest) > 0)) {
        newest = version;
        row = entry;
      }
    }
    if (newest) return releaseFrom(row, channel);
    if (rows.length < 30) break;
  }
  throw new Error('No published Nightly was found. Check GitHub Releases or switch to Stable.');
}

export function releaseFailure(status: number): string {
  if (status === 404 || status === 401) return 'No public release is available. Sign in to GitHub in your browser to check private releases.';
  if (status === 429 || status === 403) return 'GitHub limited this check. Try again later or open Releases in your browser.';
  return 'Could not reach GitHub Releases. Check your connection and retry.';
}

export function feedbackDraft(kind: 'bug' | 'idea' | 'support', version: string, platform: string): string {
  const prompt = kind === 'bug'
    ? 'What did you expect?\n\nWhat happened?\n\nHow can we reproduce it?'
    : kind === 'idea' ? 'What do you want to do with your lights?\n\nHow would this help?'
    : 'What were you trying to do?\n\nWhat happened?\n\nWhat would help?';
  return 'LumenSight ' + version + ' · ' + platform + '\n\n' + prompt +
    '\n\nLeave out passwords, addresses, camera images, property data and access codes.';
}

export function feedbackUrl(kind: 'bug' | 'idea', version: string, platform: string): string {
  const body = feedbackDraft(kind, version, platform);
  return projectUrl + '/issues/new?title=' + encodeURIComponent(kind === 'bug' ? 'Bug · ' : 'Suggestion · ') +
    '&body=' + encodeURIComponent(body);
}
