import {Platform} from 'react-native';
import {androidRelease, version} from '../package.json';
import {
  channelName, checkInterval, defaults, exportPreferences, firstCheckDelay, importPreferences, preferences, updateNotice,
  type Channel, type Preferences,
} from '../../shared/preferences';
import {
  androidPackageName, assetUrl, latestRelease, releaseFailure, releaseHeaders, requireAsset, supportedStoreUrl, updateInfo,
  type AndroidRelease, type UpdateInfo,
} from '../../shared/releases';
import {nativeRequest, type Requester} from './api';
import type {Credentials} from './platform';
import {DISTRIBUTION} from './config';

export const mobileVersion = version;
const key = 'lumen_preferences_v1';
const unanswered = 'lumen_update_question_pending';
type MobilePlatform = 'ios' | 'android';
type MobileRelease = UpdateInfo & {url?: string; sha256?: string; apk?: boolean; store?: string};
const device = {platform: Platform.OS === 'ios' ? 'ios' : 'android', links: DISTRIBUTION} as const;

export function storeUrl(platform: MobilePlatform, channel: Channel, urls = DISTRIBUTION): string | undefined {
  return supportedStoreUrl(platform, channel, urls[platform][channel]);
}

export function storeBuild(platform: MobilePlatform, urls = DISTRIBUTION): boolean {
  // A missing or mistyped second track must never switch a store app to another delivery method.
  return !!(urls[platform].stable || urls[platform].nightly);
}

// Self-built and store apps never inherit a publisher’s direct installation path.
export const directAndroid = Platform.OS === 'android' && !!androidRelease.signer &&
  !storeBuild('android') ? androidRelease : undefined;

export async function mobileRelease(installed: string, channel: Channel, http: Requester = nativeRequest,
  direct: AndroidRelease | undefined = directAndroid,
  {platform, links}: {platform: MobilePlatform; links: typeof DISTRIBUTION} = device): Promise<MobileRelease> {
  const release = await latestRelease(channel, async url => {
    const response = await http(url, {method: 'GET', headers: releaseHeaders, timeout: 12_000})
      .catch(() => { throw new Error(releaseFailure(0)); });
    if (!response.ok) throw new Error(releaseFailure(response.status));
    const source = await response.text().catch(() => { throw new Error(releaseFailure(0)); });
    if (source.length > 4 * 1024 * 1024) throw new Error('Release list is too large. Open GitHub Releases.');
    try { return JSON.parse(source) as unknown; }
    catch { throw new Error('Could not read release information. Check the connection and try again.'); }
  });
  const source = requireAsset(release, 'LumenSight-Mobile-' + release.version + '-source.tar.gz');
  const store = storeBuild(platform, links);
  const apk = !store && direct ? release.assets.find(item => item.name === androidPackageName(release.version)) : undefined;
  const file = apk ?? source;
  const update = updateInfo(installed, release, file, 'mobile');
  if (update.state !== 'available') return update;
  if (store) {
    const url = storeUrl(platform, channel, links);
    if (url && url === release.stores?.[platform]) return {...update, store: url};
    const app = platform === 'ios' ? 'iOS' : 'Android';
    return {...update, state: 'blocked', blockedReason:
      `No verified ${app} store listing for this ${channelName(channel)} track. Keep this installation and check again later.`};
  }
  if (direct && (!apk || release.android?.signer !== direct.signer ||
      release.android.versionCode <= direct.versionCode)) {
    return {...update, state: 'blocked', blockedReason:
      'This channel has no newer Android package signed for this app. Keep this installation and check again after the next release. Uninstalling can erase saved passes.'};
  }
  return {...update, url: assetUrl(release, file), sha256: file.sha256, ...(apk ? {apk: true} : {})};
}

interface Settings {
  value: Preferences;
  askForUpdates: boolean;
  warning: string;
  busy: boolean;
  checking: boolean;
  checkedAt: number | null;
  update: MobileRelease | null;
  error: string;
  notification: string;
  canRetrySave: boolean;
}

export class PhoneSettings {
  private listeners = new Set<() => void>();
  private state: Settings = {value: defaults, askForUpdates: false, warning: '', busy: true, checking: false,
    checkedAt: null, update: null, error: '', notification: '', canRetrySave: false};
  private active = true;
  private disposed = false;
  private generation = 0;
  private request?: AbortController;
  private retry?: () => Promise<boolean>;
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
    if (this.disposed) return;
    this.publish({busy: true});
    try {
      const stored = await this.credentials.read(key);
      const askForUpdates = stored === null || await this.credentials.read(unanswered) !== null;
      const value = stored === null ? defaults : importPreferences(stored);
      this.publish({value: askForUpdates ? {...value, automaticChecks: false} : value,
        askForUpdates, warning: '', error: '', canRetrySave: false});
      this.retry = undefined;
    } catch {
      this.publish({warning: 'Could not load settings. Unlock this phone and retry. Restore defaults only to replace the saved preferences.'});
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
  private cancelCheck() {
    ++this.generation;
    this.request?.abort();
    this.request = undefined;
    clearTimeout(this.timer);
  }
  foreground(value: boolean) {
    this.active = value;
    if (!value) {
      this.cancelCheck();
      this.publish({checking: false});
    }
    this.schedule();
  }
  dispose() {
    this.disposed = true;
    this.cancelCheck();
    this.listeners.clear();
  }
  dismiss() {
    if (this.state.notification) this.dismissedVersion = this.state.update?.version;
    this.publish({notification: ''});
  }
  save(value: Preferences, answersUpdateQuestion = true): Promise<boolean> {
    return this.persist(value, answersUpdateQuestion ? 'answer' : 'keep');
  }
  restoreDefaults(): Promise<boolean> {
    return this.persist(defaults, 'reset');
  }
  retrySave(): Promise<boolean> {
    return this.retry?.() ?? Promise.resolve(false);
  }
  private async persist(value: Preferences, choice: 'answer' | 'keep' | 'reset'): Promise<boolean> {
    if (this.disposed || this.state.busy || (this.state.warning && choice !== 'reset')) return false;
    const previous = this.state.value;
    const askForUpdates = this.state.askForUpdates && choice !== 'answer';
    const next = preferences(choice === 'keep' ? {...value, automaticChecks: previous.automaticChecks} : value);
    const changed = next.channel !== previous.channel || choice === 'reset';
    const withdrawing = previous.automaticChecks && !next.automaticChecks;
    const cancel = changed || withdrawing;
    if (cancel) this.cancelCheck();
    this.publish({busy: true, ...(cancel ? {checking: false, notification: ''} : {})});
    try {
      // An interrupted edit must never turn an unanswered question into consent.
      if (this.state.askForUpdates) await this.credentials.write(unanswered, '1');
      await this.credentials.write(key, exportPreferences(next));
      if (!askForUpdates && this.state.askForUpdates) await this.credentials.delete(unanswered);
      if (changed) this.dismissedVersion = undefined;
      if (changed || next.automaticChecks !== previous.automaticChecks) this.nextCheckAt = 0;
      this.retry = undefined;
      this.publish({value: next, askForUpdates, warning: '', error: '', canRetrySave: false,
        ...(changed ? {checkedAt: null, update: null} : {}),
        ...(!next.updateNotifications ? {notification: ''} : {})});
      return true;
    } catch {
      this.retry = () => this.persist(value, choice);
      this.publish({canRetrySave: true, ...(withdrawing ? {value: {...previous, automaticChecks: false}} : {}),
        error: withdrawing ? 'Automatic checks stopped for this session. Unlock this phone and retry saving before closing.' :
          'Settings were not saved. Unlock this phone, check storage and retry.'});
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
    const request = this.request = new AbortController();
    clearTimeout(this.timer);
    this.publish({checking: true, update: null, error: '', notification: ''});
    try {
      const update = await mobileRelease(mobileVersion, this.state.value.channel, async (url, options) => {
        if (generation !== this.generation) throw new Error('Check cancelled.');
        return this.http(url, {...options, signal: request.signal});
      });
      if (generation !== this.generation) return;
      this.publish({update, checkedAt: Date.now(),
        notification: automatic ? updateNotice(update, this.state.value, this.dismissedVersion) : ''});
    } catch (error) {
      if (generation === this.generation) this.publish({error: error instanceof Error ? error.message : releaseFailure(0)});
    } finally {
      if (generation === this.generation) {
        // An interrupted foreground check is still due when the user returns.
        this.request = undefined;
        this.nextCheckAt = Date.now() + checkInterval;
        this.publish({checking: false});
        this.schedule();
      }
    }
  }
}
