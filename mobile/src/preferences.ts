import {version} from '../package.json';
import {
  checkInterval, defaults, exportPreferences, firstCheckDelay, importPreferences, preferences, updateNotice,
  type Channel, type Preferences,
} from '../../shared/preferences';
import {
  assetUrl, latestRelease, releaseFailure, releaseHeaders, requireAsset, updateInfo, type UpdateInfo,
} from '../../shared/releases';
import {nativeRequest, type Requester} from './api';
import type {Credentials} from './platform';
import {DISTRIBUTION} from './config';

export const mobileVersion = version;
const key = 'lumen_preferences_v1';
type MobilePlatform = 'ios' | 'android';

export function storeUrl(platform: MobilePlatform, channel: Channel, urls = DISTRIBUTION): string | undefined {
  const url = urls[platform][channel];
  if (!url) return;
  const allowed = platform === 'android'
    ? url === (channel === 'stable' ? 'https://play.google.com/store/apps/details?id=dev.lumensight.mobile'
      : 'https://play.google.com/apps/testing/dev.lumensight.mobile')
    : channel === 'stable' ? /^https:\/\/apps\.apple\.com\/app\/id[0-9]+$/.test(url)
      : /^https:\/\/testflight\.apple\.com\/join\/[a-zA-Z0-9]+$/.test(url);
  return allowed ? url : undefined;
}

export async function mobileRelease(installed: string, channel: Channel, http: Requester = nativeRequest) {
  const release = await latestRelease(channel, async url => {
    const response = await http(url, {method: 'GET', headers: releaseHeaders, timeout: 12_000})
      .catch(() => { throw new Error(releaseFailure(0)); });
    if (!response.ok) throw new Error(releaseFailure(response.status));
    const source = await response.text().catch(() => { throw new Error(releaseFailure(0)); });
    if (source.length > 4 * 1024 * 1024) throw new Error('Release list is too large. Open GitHub Releases.');
    try { return JSON.parse(source) as unknown; }
    catch { throw new Error('Could not read release information. Check the connection and try again.'); }
  });
  const file = requireAsset(release, 'LumenSight-Mobile-' + release.version + '-source.tar.gz');
  return {...updateInfo(installed, release, file), url: assetUrl(release, file), sha256: file.sha256};
}

interface Settings {
  value: Preferences;
  askForUpdates: boolean;
  warning: string;
  busy: boolean;
  checking: boolean;
  checkedAt: number | null;
  update: (UpdateInfo & {url: string; sha256: string}) | null;
  error: string;
  notification: string;
}

export class PhoneSettings {
  private listeners = new Set<() => void>();
  private state: Settings = {value: defaults, askForUpdates: false, warning: '', busy: true, checking: false,
    checkedAt: null, update: null, error: '', notification: ''};
  private active = true;
  private disposed = false;
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private nextCheckAt = 0;
  private dismissedVersion?: string;
  constructor(private credentials: Credentials, private http: Requester = nativeRequest) {}
  getSnapshot = (): Settings => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<Settings>) {
    if (this.disposed) return;
    this.state = {...this.state, ...patch};
    for (const listener of this.listeners) listener();
  }
  async initialize(): Promise<void> {
    try {
      const stored = await this.credentials.read(key);
      this.publish({value: stored === null ? defaults : importPreferences(stored), askForUpdates: stored === null});
    } catch {
      this.publish({warning: 'Could not load settings. Restore defaults or import your saved preferences.'});
    }
    this.publish({busy: false});
    this.schedule();
  }
  private schedule() {
    clearTimeout(this.timer);
    if (!this.disposed && this.active && this.state.value.automaticChecks && !this.state.checking && !this.state.busy) {
      const wait = Math.min(checkInterval, Math.max(firstCheckDelay, this.nextCheckAt - Date.now()));
      this.timer = setTimeout(() => { void this.check(true); }, wait);
    }
  }
  foreground(value: boolean) {
    this.active = value;
    if (!value) {
      ++this.generation;
      this.publish({checking: false});
    }
    this.schedule();
  }
  dispose() {
    this.disposed = true;
    ++this.generation;
    clearTimeout(this.timer);
    this.listeners.clear();
  }
  dismiss() {
    if (this.state.notification) this.dismissedVersion = this.state.update?.version;
    this.publish({notification: ''});
  }
  async save(value: Preferences): Promise<boolean> {
    if (this.disposed || this.state.busy) return false;
    this.publish({busy: true});
    try {
      const next = preferences(value);
      await this.credentials.write(key, exportPreferences(next));
      const changed = next.channel !== this.state.value.channel;
      const cancel = changed || (this.state.value.automaticChecks && !next.automaticChecks);
      if (changed) this.dismissedVersion = undefined;
      if (changed || next.automaticChecks !== this.state.value.automaticChecks) this.nextCheckAt = 0;
      if (cancel) ++this.generation;
      this.publish({value: next, askForUpdates: false, warning: '', error: '',
        ...(changed ? {checkedAt: null, update: null} : {}),
        ...(cancel ? {checking: false} : {}),
        ...(cancel || !next.updateNotifications ? {notification: ''} : {})});
      return true;
    } catch {
      this.publish({error: 'Settings were not saved. Unlock this phone, check storage and retry.'});
      return false;
    } finally {
      this.publish({busy: false});
      this.schedule();
    }
  }
  async check(automatic = false): Promise<void> {
    if (this.disposed || !this.active || this.state.checking || this.state.busy ||
        (automatic && !this.state.value.automaticChecks)) return;
    const generation = ++this.generation;
    clearTimeout(this.timer);
    this.publish({checking: true, update: null, error: '', notification: ''});
    try {
      const update = await mobileRelease(mobileVersion, this.state.value.channel, async (url, options) => {
        if (generation !== this.generation) throw new Error('Check cancelled.');
        return this.http(url, options);
      });
      if (generation !== this.generation) return;
      this.publish({update, checkedAt: Date.now(),
        notification: automatic ? updateNotice(update, this.state.value, this.dismissedVersion) : ''});
    } catch (error) {
      if (generation === this.generation) this.publish({error: error instanceof Error ? error.message : releaseFailure(0)});
    } finally {
      if (generation === this.generation) {
        // An interrupted foreground check is still due when the user returns.
        this.nextCheckAt = Date.now() + checkInterval;
        this.publish({checking: false});
        this.schedule();
      }
    }
  }
}
