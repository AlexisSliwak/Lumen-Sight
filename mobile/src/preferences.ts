import {Platform} from 'react-native';
import {androidRelease, version} from '../package.json';
import {
  channelName, checkInterval, defaults, exportPreferences, firstCheckDelay, importPreferences, preferences, updateNotice,
  type Channel, type Preferences,
} from '../../shared/preferences';
import {
  androidPackageName, assetUrl, dataFormats, latestRelease, releaseFailure, releaseHeaders, requireAsset,
  runningChannel, supportedStoreUrl, updateInfo,
  type AndroidRelease, type UpdateInfo,
} from '../../shared/releases';
import {nativeRequest, type Requester} from './api';
import {platform as devicePlatform, type Credentials, type Platform as NativePlatform} from './platform';
import {integer, object, string} from './validation';
import {DISTRIBUTION} from './config';

export const mobileVersion = version;
const key = 'lumen_preferences_v1';
const unanswered = 'lumen_update_question_pending';
type MobilePlatform = 'ios' | 'android';
type MobileRelease = UpdateInfo & {url?: string; sha256?: string; apk?: boolean; versionCode?: number; store?: string};
type AndroidDelivery = {installed: AndroidRelease; native: Pick<NativePlatform, 'invoke'>};
const receiptKey = (channel: Channel) => 'lumen_update_' + channel;
const maximumApkBytes = 512 * 1024 * 1024;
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
  if (direct && (!apk || apk.bytes > maximumApkBytes || release.android?.signer !== direct.signer ||
      release.android.versionCode <= direct.versionCode)) {
    return {...update, state: 'blocked', blockedReason:
      'This channel has no newer Android package signed for this app. Keep this installation and check again after the next release. Uninstalling can erase saved passes.'};
  }
  return {...update, url: assetUrl(release, file), sha256: file.sha256,
    ...(apk && release.android ? {apk: true, versionCode: release.android.versionCode} : {})};
}

interface Settings {
  value: Preferences;
  askForUpdates: boolean;
  warning: string;
  busy: boolean;
  checking: boolean;
  checkedAt: number | null;
  update: MobileRelease | null;
  apkPhase: 'idle' | 'downloading' | 'ready' | 'installing' | 'permission' | 'pending';
  delivery: string;
  error: string;
  notification: string;
  canRetrySave: boolean;
}

export class PhoneSettings {
  private listeners = new Set<() => void>();
  private state: Settings = {value: defaults, askForUpdates: false, warning: '', busy: true, checking: false,
    checkedAt: null, update: null, apkPhase: 'idle', delivery: '', error: '', notification: '', canRetrySave: false};
  private transfer = 0;
  private active = true;
  private disposed = false;
  private generation = 0;
  private request?: AbortController;
  private retry?: () => Promise<boolean>;
  private timer?: ReturnType<typeof setTimeout>;
  private nextCheckAt = 0;
  private dismissedVersion?: string;
  constructor(private credentials: Credentials, private http: Requester = nativeRequest,
    private android: AndroidDelivery | undefined = directAndroid ? {installed: directAndroid, native: devicePlatform} : undefined) {}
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
    if (this.android && !this.state.warning) {
      await this.restoreDownload(this.state.value.channel);
      await this.refreshInstall();
    }
    this.publish({busy: false});
    this.schedule();
  }
  private async restoreDownload(channel: Channel) {
    if (!this.android) return;
    try {
      const stored = await this.credentials.read(receiptKey(channel));
      if (!stored || stored.length > 128 * 1024) return;
      const row = object(JSON.parse(stored) as unknown);
      const version = string(row.version);
      const versionCode = integer(row.versionCode);
      const sha256 = string(row.sha256);
      const bytes = integer(row.bytes);
      if (row.format !== dataFormats.mobile || row.signer !== this.android.installed.signer ||
          runningChannel(version) !== channel || version === mobileVersion || versionCode <= this.android.installed.versionCode ||
          versionCode > 2_100_000_000 || !/^[0-9a-f]{64}$/u.test(sha256) || bytes < 1 || bytes > maximumApkBytes ||
          this.state.value.channel !== channel) return;
      const file = await this.android.native.invoke('update.cached', {version, versionCode, bytes, sha256});
      if (this.disposed || this.state.value.channel !== channel) return;
      if (file === 'missing') {
        await this.credentials.delete(receiptKey(channel));
        this.publish({error: 'The saved update is missing or changed. Check for updates and download it again.'});
        return;
      }
      if (file !== 'ready') throw new Error();
      this.publish({apkPhase: 'ready', update: {channel, version, versionCode, bytes, sha256, apk: true,
        state: 'available', blockedReason: '', notes: string(row.notes).slice(0, 16_384)}});
    } catch {
      this.publish({error: 'Could not read the postponed update. Check for updates to download it again.'});
    }
  }
  private async refreshInstall() {
    if (!this.android) return;
    const token = this.transfer;
    const result = await this.android.native.invoke('update.status').catch(() => null);
    if (this.disposed || token !== this.transfer || !this.active) return;
    if (result === 'pending') {
      this.publish({apkPhase: 'pending', delivery: 'Waiting for Android to finish the update.'});
    } else if (result === 'installed') {
      this.publish({apkPhase: 'idle', delivery: 'Android installed the update. Check the running version above.'});
    } else if (result === 'failed' || result === 'cancelled' || (result === 'idle' && this.state.apkPhase === 'pending')) {
      this.publish({apkPhase: this.state.update?.apk ? 'ready' : 'idle',
        delivery: 'Android did not confirm installation. Check the running version before retrying.'});
    }
  }
  async checkInstallation() {
    await this.refreshInstall();
    this.schedule();
  }
  postpone() {
    if (this.state.apkPhase !== 'ready' && this.state.apkPhase !== 'permission') return;
    this.dismiss();
    this.publish({apkPhase: 'ready', delivery: 'Saved for later. Find this version under Updates.'});
  }
  private transferring() {
    return this.state.apkPhase === 'downloading' || this.state.apkPhase === 'installing' || this.state.apkPhase === 'pending';
  }
  cancelDownload() {
    if (!this.android || this.state.apkPhase !== 'downloading') return;
    ++this.transfer;
    void this.android.native.invoke('update.cancel').catch(() => {});
    this.publish({apkPhase: 'idle', delivery: 'Download cancelled. Your current app is unchanged.'});
    this.schedule();
  }
  async updateAndroid(action: 'download' | 'install' | 'permission', mappingBusy: boolean) {
    const {update, value, busy, checking, apkPhase} = this.state;
    if (!this.android || this.disposed || !this.active || busy || checking || mappingBusy || this.transferring() ||
        update?.state !== 'available' || !update.apk || !update.sha256 || !update.versionCode || update.channel !== value.channel ||
        (action === 'download' && apkPhase !== 'idle') || (action === 'permission' && apkPhase !== 'permission') ||
        (action === 'install' && apkPhase !== 'ready' && apkPhase !== 'permission')) return;
    const token = ++this.transfer;
    clearTimeout(this.timer);
    try {
      if (action === 'permission') {
        await this.android.native.invoke('update.permission');
        return;
      }
      const download = action === 'download';
      this.publish({apkPhase: download ? 'downloading' : 'installing', error: '', delivery: download
        ? 'Downloading and verifying the signed Android package…' : 'Verifying the package and preparing Android confirmation…'});
      const details = {version: update.version, versionCode: update.versionCode, bytes: update.bytes, sha256: update.sha256};
      const result = await this.android.native.invoke('update.' + action, details);
      if (this.disposed || token !== this.transfer) return;
      if (result === 'pending') {
        this.publish({apkPhase: 'pending', delivery: 'Waiting for Android. Reopen LumenSight if Android closes it.'});
      } else if (!download && result === 'postponed') {
        this.publish({apkPhase: 'ready', delivery: 'Installation paused. Finish any mapping and choose Install update when you’re ready.'});
      } else if (!download && result === 'permission') {
        this.publish({apkPhase: 'permission', delivery: 'Android needs your permission to update from LumenSight. Return here after reviewing the permission and choose Install update.'});
      } else if (download && result === 'ready') {
        await this.credentials.write(receiptKey(value.channel), JSON.stringify({...details, notes: update.notes,
          format: dataFormats.mobile, signer: this.android.installed.signer}));
        if (token === this.transfer) this.publish({apkPhase: 'ready', delivery: 'Verified. Install now or return to Updates later.'});
      } else throw new Error();
    } catch (error) {
      if (this.disposed || token !== this.transfer) return;
      if (error && typeof error === 'object' && 'code' in error && error.code === 'update_busy') {
        this.publish({apkPhase, delivery: '', error: 'Android is finishing another update task. Wait a moment and try again.'});
        return;
      }
      if (action === 'install') {
        await this.credentials.delete(receiptKey(value.channel)).catch(() => {});
      }
      if (token === this.transfer) this.publish({apkPhase: action === 'permission' ? 'permission' : 'idle',
        delivery: '', error: action === 'permission' ? 'Review Install unknown apps in Android settings for LumenSight.' :
          'Could not verify the Android update. Check your connection and free space, then download it again. Keep this app installed.'});
    } finally { if (token === this.transfer) this.schedule(); }
  }
  private schedule() {
    clearTimeout(this.timer);
    if (!this.disposed && this.active && !this.transferring() && this.state.value.automaticChecks && !this.state.checking && !this.state.busy) {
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
      this.cancelDownload();
      // Wait for the native outcome. Opening Android's confirmation also backgrounds us.
      if (this.android && this.state.apkPhase === 'installing') {
        void this.android.native.invoke('update.cancel').catch(() => {});
      }
      this.publish({checking: false});
    } else if (this.android && !this.state.busy && this.state.apkPhase === 'pending') {
      // Android uses a single transfer slot, including status reads.
      void this.refreshInstall().finally(() => this.schedule());
    }
    this.schedule();
  }
  dispose() {
    this.disposed = true;
    if (this.active) this.foreground(false);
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
    if (this.disposed || this.state.busy || this.transferring() || (this.state.warning && choice !== 'reset')) return false;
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
        ...(changed ? {checkedAt: null, update: null, apkPhase: 'idle' as const, delivery: ''} : {}),
        ...(!next.updateNotifications ? {notification: ''} : {})});
      if (changed && this.android) await this.restoreDownload(next.channel);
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
    if (this.disposed || !this.active || this.state.checking || this.state.busy || this.transferring() ||
        (automatic && !this.state.value.automaticChecks)) return;
    const generation = ++this.generation;
    const request = this.request = new AbortController();
    clearTimeout(this.timer);
    const saved = this.state.apkPhase === 'ready' || this.state.apkPhase === 'permission' ? this.state.update : null;
    this.publish({checking: true, update: saved, error: '', notification: ''});
    try {
      const update = await mobileRelease(mobileVersion, this.state.value.channel, async (url, options) => {
        if (generation !== this.generation) throw new Error('Check cancelled.');
        return this.http(url, {...options, signal: request.signal});
      }, this.android?.installed);
      if (generation !== this.generation) return;
      const retained = saved && update.apk && saved.version === update.version && saved.versionCode === update.versionCode &&
        saved.sha256 === update.sha256 && saved.bytes === update.bytes;
      this.publish({update, checkedAt: Date.now(), ...(!retained ? {apkPhase: 'idle' as const, delivery: ''} : {}),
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
