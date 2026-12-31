import type {Channel} from './preferences.js';

export const projectUrl = 'https://github.com/AlexisSliwak/Lumen-Sight';
const api = 'https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases';
export const releaseHeaders = {Accept: 'application/vnd.github+json', 'User-Agent': 'LumenSight-Updates'};
export const releasesUrl = projectUrl + '/releases';
export const localFeedMaximumBytes = 1024 * 1024;
export const installerDownloadTimeoutMs = 15 * 60_000;

// Ship the highlights with the clients so reading them never needs network consent.
export const notesVersion = '0.9.0';
export const runningNotes = [
  'Explore a room without hardware. Compare ways to clear a sightline in Light study and test a late return to view.',
  'Pin live readings, find active zones and trace a light change to its camera or occupancy evidence.',
  'Edit a path at the playhead, review zone assignments and correct calibration markers individually.',
  'On the phone, return to count edits, prepare three survey positions and check a missing mapping result.',
  'Compare service checks, review update activity and return to the exact setup step after troubleshooting offline.',
  'Replace a lost authenticator using a spare recovery code, review sessions and retire paired phones.',
  'Review Stable or Nightly releases in the app. Choose Later or Update and Restart on desktop. The same shortcut opens the new build.',
].join('\n\n');

// Each number identifies a mutually readable family of persisted data. Change it before
// shipping incompatible layout/recovery or encrypted mapping journal formats.
export const dataFormats = Object.freeze({desktop: 1, mobile: 3});
export const formatMarker = `<!-- lumensight-data desktop=${dataFormats.desktop} mobile=${dataFormats.mobile} -->`;
type Client = keyof typeof dataFormats;
/** Only use app-authored messages here. These can be shown during restart without exposing file paths. */
export class ReleaseError extends Error {}

export const incompatibleBuild = 'This build cannot be verified with your saved data and drafts. Keep the current version and check another release or channel.';

export function desktopPackageName(version: string, platform: string, arch: string, extension: string) {
  return `LumenSight-Desktop-${version}-${platform}-${arch}.${extension}`;
}

export interface ReleaseAsset {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface AndroidRelease {
  readonly versionCode: number;
  readonly signer: string;
}

export function androidPackageName(version: string) {
  return 'LumenSight-Mobile-' + version + '-android.apk';
}

export function androidMarker({versionCode, signer}: AndroidRelease) {
  return `<!-- lumensight-android code=${versionCode} signer=${signer} -->`;
}

type StorePlatform = 'android' | 'ios';
type Stores = Readonly<Partial<Record<StorePlatform, string>>>;

export function supportedStoreUrl(platform: StorePlatform, channel: Channel, url: unknown): string | undefined {
  if (typeof url !== 'string') return;
  const allowed = platform === 'android'
    ? url === (channel === 'stable' ? 'https://play.google.com/store/apps/details?id=dev.lumensight.mobile'
      : 'https://play.google.com/apps/testing/dev.lumensight.mobile')
    : channel === 'stable' ? /^https:\/\/apps\.apple\.com\/app\/id[1-9]\d{5,14}$/u.test(url)
      : /^https:\/\/testflight\.apple\.com\/join\/[a-zA-Z0-9]{8}$/u.test(url);
  return allowed ? url : undefined;
}

// A desktop publication does not establish that either phone store approved its build.
export function storeAvailability(data: unknown, version: string, channel: Channel): Stores | undefined {
  if (!record(data) || data.version !== version ||
      Object.keys(data).some(key => !['version', 'android', 'ios'].includes(key))) return;
  const android = supportedStoreUrl('android', channel, data.android);
  const ios = supportedStoreUrl('ios', channel, data.ios);
  if ((!android && !ios) || ('android' in data && !android) || ('ios' in data && !ios)) return;
  return {...(android ? {android} : {}), ...(ios ? {ios} : {})};
}

function publishedStores(body: string, version: string, channel: Channel): Stores | undefined {
  const rows = body.split('\n').filter(line => line.startsWith('<!-- lumensight-stores'));
  const value = rows.length === 1 && /^<!-- lumensight-stores (.+) -->$/u.exec(rows[0] ?? '')?.[1];
  if (!value) return;
  try { return storeAvailability(JSON.parse(value), version, channel); }
  catch { return; }
}

export interface Release {
  readonly tag: string;
  readonly sha: string;
  readonly channel: Channel;
  readonly version: string;
  readonly assets: readonly ReleaseAsset[];
  readonly notes: string;
  readonly formats: Record<Client, number> | undefined;
  readonly android: AndroidRelease | undefined;
  readonly stores?: Stores;
}

export type VersionState = 'available' | 'current' | 'ahead' | 'blocked';
export interface UpdateInfo {
  readonly version: string;
  readonly channel: Channel;
  readonly state: VersionState;
  readonly bytes: number;
  readonly notes: string;
  readonly blockedReason: string;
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

export function compareReleaseVersions(a: string, b: string) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right || left.channel !== right.channel) throw new Error('Use two valid stable or Nightly versions from the same channel.');
  for (let i = 0; i < left.parts.length; ++i) {
    const delta = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

export function updateInfo(installed: string, release: Release, asset: ReleaseAsset, client: Client = 'desktop'): UpdateInfo {
  const {version, channel, notes} = release;
  // A switch back to Stable must still work when its numeric version is lower.
  const delta = runningChannel(installed) === channel ? compareReleaseVersions(installed, version) : -1;
  const blockedReason = delta < 0 && release.formats?.[client] !== dataFormats[client] ? incompatibleBuild : '';
  const state = blockedReason ? 'blocked' : delta < 0 ? 'available' : delta > 0 ? 'ahead' : 'current';
  return {version, channel, state, bytes: asset.bytes, notes, blockedReason};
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
  const body = typeof value.body === 'string' ? value.body.replace(/\r\n?/gu, '\n') : '';
  const markers = body.split('\n').filter(line => line.startsWith('<!-- lumensight-data'));
  const marker = markers.length === 1 &&
    /^<!-- lumensight-data desktop=([1-9]\d{0,8}) mobile=([1-9]\d{0,8}) -->$/u.exec(markers[0] ?? '');
  const formats = marker ? {desktop: Number(marker[1]), mobile: Number(marker[2])} : undefined;
  const androidRows = body.split('\n').filter(line => line.startsWith('<!-- lumensight-android'));
  const signed = androidRows.length === 1 &&
    /^<!-- lumensight-android code=([1-9]\d{0,9}) signer=([0-9a-f]{64}) -->$/u.exec(androidRows[0] ?? '');
  const android = signed && signed[2] && Number(signed[1]) <= 2_100_000_000
    ? {versionCode: Number(signed[1]), signer: signed[2]} : undefined;
  const stores = publishedStores(body, version, channel);
  // Display plain text only. Never open links or render markup supplied by the feed.
  const changes = body.split(/^## Changes\s*$/mu)[1] ?? body;
  const notes = changes.replace(/^<!-- lumensight-(?:data|android|stores|guide-data|desktop-data).*$/gmu, '').replace(/^#{1,6} +/gmu, '')
    .replace(/\[([^\]\n]+)\]\([^\n)]*\)/gu, '$1').replace(/\n +/gu, ' ').trim().slice(0, 16_384);
  return {version, channel, tag: 'v' + version, sha: value.target_commitish, assets, formats, android,
    ...(stores ? {stores} : {}),
    notes: notes || 'The publisher did not include release notes. Check GitHub Releases before updating.'};
}

export function requireAsset(release: Release, name: string): ReleaseAsset {
  const asset = release.assets.find(a => a.name === name);
  if (!asset) throw new ReleaseError('No matching package was published for this device. Check again when a compatible build is available.');
  return asset;
}

export function assetUrl(release: Release, asset: ReleaseAsset): string {
  // Construct from the fixed project and validated names. Never launch an API-supplied URL.
  return releasesUrl + '/download/' + release.tag + '/' + asset.name;
}

/** Re-read an exact published tag before replacing an installation or preparing recovery. */
export async function releaseByVersion(version: string, read: (url: string) => Promise<unknown>): Promise<Release> {
  const channel = runningChannel(version);
  const release = releaseFrom(await read(api + '/tags/v' + version), channel);
  if (release.version !== version) throw new ReleaseError('The published version changed. Check for updates again.');
  return release;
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
      if (version && (!newest || compareReleaseVersions(version, newest) > 0)) {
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
