import {app, dialog, shell, type BrowserWindow} from 'electron';
import {isPortableStudio} from '../../dist/cli/services/package-runner.js';
import {watch} from 'node:fs';
import {prepareRestart, readUpdateResult, type PreparedRestart} from '../../dist/cli/services/managed-update.js';
import {
  checkInterval, channelName, defaults, exportPreferences, firstCheckDelay, importPreferences, preferences,
  updateNotice, type Preferences,
} from '../../shared/preferences';
import {
  editPreferences, loadPreferences, readSmallFile,
} from '../../dist/cli/services/studio-settings.js';
import {
  checkDesktop, readyInstaller, stageInstaller, verifyLocalRelease,
  type DesktopOffer, type DesktopTarget, type ReadyInstaller,
} from '../../dist/cli/services/studio-updates.js';
import type {SettingsState} from './contracts';
import {cancelledUpdate} from './application-updates';

function preferencePreview(value: Preferences) {
  const on = (enabled: boolean) => enabled ? 'On' : 'Off';
  return [
    'Update alerts · ' + on(value.updateNotifications),
    'Connection alerts · ' + on(value.connectionNotifications),
    'Automation alerts · ' + on(value.automationNotifications),
    'Compact sidebar · ' + on(value.collapsedSidebar),
    'Room view · ' + (value.elevation ? 'Elevation' : 'Plan'),
  ].join('\n');
}

export class SettingsDesk {
  readonly #win: BrowserWindow;
  readonly #directory: string;
  readonly #target: DesktopTarget;
  readonly #cache: string;
  readonly #saveJson: (name: string, contents: string) => Promise<string | undefined>;
  readonly #resetLayout: () => void;
  readonly #guardRestart: () => void;
  #restarting = false;
  #offer: DesktopOffer | undefined;
  #ready: ReadyInstaller | undefined;
  #operation: AbortController | undefined;
  #fileWork: Promise<void> | undefined;
  #automatic = false;
  #restorePending = false;
  #timer: NodeJS.Timeout | undefined;
  #dismissedVersion: string | undefined;
  #state: SettingsState;

  constructor(win: BrowserWindow, directory: string, cache: string, version: string,
    saveJson: (name: string, contents: string) => Promise<string | undefined>, resetLayout: () => void,
    guardRestart: () => void) {
    this.#win = win;
    this.#directory = directory;
    this.#cache = cache;
    this.#target = {version, platform: process.platform, arch: process.arch,
      portable: app.isPackaged && isPortableStudio(process.execPath)};
    this.#saveJson = saveJson;
    this.#resetLayout = resetLayout;
    this.#guardRestart = guardRestart;
    this.#state = {...loadPreferences(directory), phase: 'idle', progress: 0, info: null, ready: false, checkedAt: null,
      status: '', notification: '', failure: false};
    void this.#restore();
    void readUpdateResult('studio').then(result => {
      if (result && !win.isDestroyed()) this.#publish({outcome: result.status});
    });
    this.#schedule(true);
    win.on('focus', () => this.#refresh());
  }

  close() {
    clearTimeout(this.#timer);
    this.#operation?.abort();
    this.#operation = undefined;
    return this.#fileWork;
  }

  // Stable and Nightly share preferences. A background download must also
  // notice a withdrawal in the other app while this window is unfocused.
  #refresh() {
    const next = loadPreferences(this.#directory);
    if (JSON.stringify(next.value) !== JSON.stringify(this.#state.value) ||
        next.warning !== this.#state.warning || next.askForUpdates !== this.#state.askForUpdates ||
        next.automaticDownloads !== this.#state.automaticDownloads) this.#apply(next);
  }

  #publish(patch: Partial<SettingsState>) {
    this.#state = {...this.#state, ...patch};
    if (!this.#win.isDestroyed()) this.#win.webContents.send('settings-change', this.#state);
  }

  #apply(next: ReturnType<typeof loadPreferences>) {
    const old = this.#state;
    const {value} = next;
    const changed = value.channel !== old.value.channel;
    const stop = old.value.automaticChecks && !value.automaticChecks;
    const revoked = this.#automatic && (stop || (old.phase === 'downloading' && !next.automaticDownloads));
    if (changed || revoked) this.#operation?.abort();
    if (changed) {
      this.#dismissedVersion = undefined;
      this.#offer = undefined;
      this.#ready = undefined;
    }
    this.#publish({...next, ...(stop || !value.updateNotifications ? {notification: ''} : {}),
      ...(changed ? {info: null, ready: false, checkedAt: null, status: '', notification: '', failure: false} : {})});
    if (changed) {
      // The cancelled operation still owns its partial files until cleanup finishes.
      if (this.#operation) this.#restorePending = true;
      else void this.#restore();
    }
    if (changed || old.value.automaticChecks !== value.automaticChecks) this.#schedule(true);
  }

  async #edit(change: Parameters<typeof editPreferences>[1]) {
    try { await editPreferences(this.#directory, change); }
    finally { this.#refresh(); }
  }

  #schedule(soon: boolean) {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#state.value.automaticChecks && !this.#win.isDestroyed()) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#refresh();
        if (this.#timer || !this.#state.value.automaticChecks) return;
        if (this.#operation) this.#schedule(true);
        else void this.#check(true);
      }, soon ? firstCheckDelay : checkInterval);
    }
  }

  #observePermission(operation: AbortController) {
    const watcher = watch(this.#directory, {signal: operation.signal}, (_, name) => {
      if (!name || name === 'preferences.json') this.#refresh();
    });
    watcher.on('error', () => operation.abort());
    this.#refresh();
  }

  #begin(phase: SettingsState['phase'], automatic = false) {
    const operation = new AbortController();
    this.#operation = operation;
    this.#automatic = automatic;
    this.#publish({phase, progress: 0, status: '', failure: false});
    return operation;
  }

  #finish(operation: AbortController) {
    if (operation !== this.#operation) return;
    this.#operation = undefined;
    this.#fileWork = undefined;
    this.#automatic = false;
    // Some cancelled requests still resolve. Report the stop even when no exception was thrown.
    const cancelled = operation.signal.aborted;
    operation.abort();
    if (this.#restorePending) {
      this.#restorePending = false;
      void this.#restore();
    } else this.#publish({phase: 'idle', ...(cancelled ? {failure:false, status:cancelledUpdate} : {})});
  }

  #failure(operation: AbortController, error: unknown) {
    if (operation !== this.#operation || operation.signal.aborted) return;
    this.#publish({failure: true, status: error instanceof Error ? error.message : 'Check your connection and retry.'});
  }

  async #restore() {
    const operation = this.#begin('verifying');
    try {
      const saved = await readyInstaller(this.#cache, this.#target, this.#state.value.channel, operation.signal);
      if (!saved || operation.signal.aborted) return;
      this.#ready = saved;
      this.#publish({ready: true, info: saved.info, status: 'Verified update ready. Restart now or keep working.'});
    } catch (error) { this.#failure(operation, error); }
    finally { this.#finish(operation); }
  }

  async #check(automatic: boolean) {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const operation = this.#begin('checking', automatic);
    this.#publish({notification: ''});
    try {
      if (automatic) {
        this.#observePermission(operation);
        if (operation.signal.aborted || !this.#state.value.automaticChecks) return;
      }
      const offer = await checkDesktop(this.#target, this.#state.value.channel, fetch, operation.signal);
      this.#refresh();
      if (operation.signal.aborted) return;
      this.#offer = offer;
      const {info} = offer;
      if (info.state !== 'available' || this.#ready?.info.version !== info.version ||
          this.#ready.sha256 !== offer.installer.sha256) this.#ready = undefined;
      this.#publish({info, ready: Boolean(this.#ready), checkedAt: Date.now(),
        notification: automatic ? updateNotice(info, this.#state.value, this.#dismissedVersion) : ''});
      if (automatic && info.state === 'available' && !this.#ready && this.#state.automaticDownloads) {
        this.#finish(operation);
        this.#fileWork = this.#download(offer, true);
        await this.#fileWork;
      }
    } catch (error) { this.#failure(operation, error); }
    finally {
      this.#finish(operation);
      if (!this.#timer) this.#schedule(false);
    }
  }

  async #confirm(message: string, detail: string, action: string) {
    const result = await dialog.showMessageBox(this.#win, {type: 'question', message, detail,
      buttons: ['Cancel', action], defaultId: 0, cancelId: 0, noLink: true});
    return result.response === 1;
  }

  async #folder(title: string) {
    const {canceled, filePaths} = await dialog.showOpenDialog(this.#win, {title, properties: ['openDirectory']});
    return canceled ? undefined : filePaths[0];
  }

  async #local(folder: string) {
    const operation = this.#begin('verifying');
    try {
      const build = await verifyLocalRelease(folder, this.#target, this.#state.value.channel, operation.signal);
      if (operation.signal.aborted) return;
      shell.showItemInFolder(build.file);
      this.#publish({status: 'Checksums match ' + build.tag + ' · ' + build.sha +
        '. Compare the commit on GitHub and open the file only if you trust its source.'});
    } catch (error) { this.#failure(operation, error); }
    finally { this.#finish(operation); }
  }

  async #download(offer: DesktopOffer, automatic: boolean) {
    const operation = this.#begin('downloading', automatic);
    const {signal} = operation;
    const progress = (progress: number) => {
      if (!signal.aborted) this.#publish({progress});
    };
    try {
      if (automatic) {
        this.#observePermission(operation);
        if (signal.aborted || !this.#state.automaticDownloads) return;
      }
      const ready = await stageInstaller(offer, this.#cache, signal, progress);
      this.#refresh();
      if (signal.aborted) return;
      this.#ready = ready;
      this.#publish({ready: true, status: 'Verified installer ready. Save your work before installing.'});
    } catch (error) { this.#failure(operation, error); }
    finally { this.#finish(operation); }
  }

  async #restart(saved: ReadyInstaller) {
    const operation = this.#begin('verifying');
    const {signal} = operation;
    let restart: PreparedRestart | undefined;
    let verified = false;
    try {
      const checked = await readyInstaller(this.#cache, this.#target, this.#state.value.channel, signal);
      this.#refresh();
      if (signal.aborted) return;
      if (checked?.file !== saved.file || checked.sha256 !== saved.sha256) {
        throw new Error('The saved installer changed. Check for updates and download it again.');
      }
      verified = true;
      this.#guardRestart();
      this.#publish({phase: 'installing', status: 'Preparing a verified recovery package. Keep Studio open.'});
      restart = await prepareRestart({product: 'studio', executable: process.execPath, pid: process.pid,
        version: this.#target.version, file: checked.file, sha256: checked.sha256, portable: !!this.#target.portable,
        bytes: checked.info.bytes, target: checked.info.version}, signal,
        progress => { if (!signal.aborted) this.#publish({progress}); });
      this.#refresh();
      if (signal.aborted) return;
      this.#guardRestart();
      const choice = await dialog.showMessageBox(this.#win, {type: 'question', noLink: true,
        message: 'Restart Studio to install ' + channelName(checked.info.channel) + ' v' + checked.info.version + '?',
        detail: 'Finish your edits first. The system may ask for permission to replace this installation. If startup fails, it may ask again to restore v' + this.#target.version + '.',
        buttons: ['Later', 'Update and Restart'], defaultId: 0, cancelId: 0});
      this.#refresh();
      if (signal.aborted) return;
      if (choice.response !== 1) {
        this.#publish({status: 'Saved for later. Return to Application when you’re ready.'});
        return;
      }
      this.#guardRestart();
      this.#restarting = true;
      this.#publish({phase: 'restarting', status: 'Closing Studio for the system update…'});
      await restart.apply();
      restart = undefined;
      this.#win.close();
    } catch (error) {
      this.#restarting = false;
      if (!verified && operation === this.#operation && !signal.aborted) {
        this.#ready = undefined;
        this.#publish({ready: false, info: this.#offer?.info ?? null});
      }
      this.#failure(operation, error);
    } finally {
      await restart?.cancel();
      if (!this.#restarting) this.#finish(operation);
    }
  }

  get restarting() { return this.#restarting; }

  async request(action: unknown, value: unknown): Promise<SettingsState> {
    if (action === 'read') return this.#state;
    const viewed = this.#state;
    this.#refresh();
    if (action === 'dismissOutcome') {
      this.#publish({outcome: ''});
      return this.#state;
    }
    if (action === 'dismiss' || action === 'later') {
      this.#dismissedVersion = this.#state.info?.version;
      this.#publish({notification: '', ...(action === 'later' ? {failure: false,
        status: 'Saved for later. Find the installer here under Application.'} : {})});
      return this.#state;
    }
    if (action === 'cancel') {
      this.#operation?.abort();
      return this.#state;
    }
    if (this.#state.phase === 'installing' || this.#state.phase === 'restarting' ||
        (this.#operation && !['change', 'allowDownloads', 'stopDownloads'].includes(String(action)))) {
      throw new Error('Wait for the current update operation to finish or cancel it.');
    }
    switch (action) {
      case 'allowDownloads':
      case 'stopDownloads': {
        await this.#edit(saved => {
          if (saved.warning) throw new Error(saved.warning);
          if (action === 'allowDownloads' && !saved.value.automaticChecks) throw new Error('Enable automatic checks first.');
          if (action === 'allowDownloads' && (saved.value.channel !== viewed.value.channel ||
              saved.automaticDownloads !== viewed.automaticDownloads)) {
            throw new Error('Update settings changed in another window. Review the current choices and try again.');
          }
          return {...saved, automaticDownloads: action === 'allowDownloads'};
        });
        break;
      }
      case 'change': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid selection.');
        await this.#edit(saved => {
          if (saved.warning) throw new Error(saved.warning);
          if ('automaticChecks' in value && value.automaticChecks === true &&
              (saved.askForUpdates !== viewed.askForUpdates || saved.value.automaticChecks !== viewed.value.automaticChecks ||
               saved.value.channel !== viewed.value.channel)) {
            throw new Error('Update settings changed in another window. Review the current choices and try again.');
          }
          return {...saved, value: preferences({...saved.value, ...value}),
            askForUpdates: saved.askForUpdates && !('automaticChecks' in value)};
        });
        break;
      }
      case 'reset':
        if (await this.#confirm('Restore default preferences?',
          channelName(defaults.channel) + ' · Turn off automatic checks and downloads and reset window positions. ' +
          'Your accounts, properties, files and services stay as they are.\n\n' + preferencePreview(defaults), 'Restore defaults')) {
          await this.#edit(() => ({value: defaults, askForUpdates: false, automaticDownloads: false}));
          this.#resetLayout();
        }
        break;
      case 'export':
        await this.#saveJson('LumenSight-Preferences', exportPreferences(this.#state.value));
        break;
      case 'import': {
        const picked = await dialog.showOpenDialog(this.#win, {title: 'Restore preferences from a file',
          properties: ['openFile'], filters: [{name: 'LumenSight preferences', extensions: ['json']}]});
        const file = picked.filePaths[0];
        if (picked.canceled || !file) break;
        let imported: Preferences;
        try { imported = importPreferences(readSmallFile(file)); }
        catch { throw new Error('Choose a valid LumenSight preferences export. Your current settings are unchanged.'); }
        if (await this.#confirm('Replace your preferences?', channelName(imported.channel) +
          ' · This computer keeps its automatic check and download permissions.\n\n' + preferencePreview(imported), 'Import')) {
          await this.#edit(saved => ({...saved, value: {...imported, automaticChecks: saved.value.automaticChecks}}));
        }
        break;
      }
      case 'check': void this.#check(false); break;
      case 'verify': {
        const folder = await this.#folder('Choose the folder with the installer or archive, build.json and SHA256SUMS');
        this.#refresh();
        if (folder && !this.#operation) void this.#local(folder);
        break;
      }
      case 'restart': {
        const saved = this.#ready;
        if (!saved) throw new Error('Check for updates and download an installer first.');
        this.#fileWork = this.#restart(saved);
        break;
      }
      case 'download': {
        const offer = this.#offer;
        if (!offer || offer.info.state !== 'available') throw new Error('Check the selected channel again before downloading.');
        this.#fileWork = this.#download(offer, false);
        break;
      }
      default: throw new Error('Unknown application setting.');
    }
    return this.#state;
  }
}
