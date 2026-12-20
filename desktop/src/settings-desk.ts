import {dialog, shell, type BrowserWindow} from 'electron';
import {dirname} from 'node:path';
import {
  checkInterval, channelName, defaults, exportPreferences, firstCheckDelay, importPreferences, preferences,
  updateNotice, type Preferences,
} from '../../shared/preferences';
import {
  loadPreferences, readSmallFile, savePreferences,
} from '../../dist/cli/services/studio-settings.js';
import {
  checkDesktop, installDesktop, verifyLocalRelease, type DesktopOffer,
} from '../../dist/cli/services/studio-updates.js';
import type {SettingsState} from './contracts';

export class SettingsDesk {
  readonly #win: BrowserWindow;
  readonly #directory: string;
  readonly #version: string;
  readonly #saveJson: (name: string, contents: string) => Promise<string | undefined>;
  readonly #resetLayout: () => void;
  #offer: DesktopOffer | undefined;
  #checking: AbortController | undefined;
  #download: AbortController | undefined;
  #timer: NodeJS.Timeout | undefined;
  #dismissedVersion: string | undefined;
  #generation = 0;
  #state: SettingsState;

  constructor(win: BrowserWindow, directory: string, version: string,
    saveJson: (name: string, contents: string) => Promise<string | undefined>, resetLayout: () => void) {
    this.#win = win;
    this.#directory = directory;
    this.#version = version;
    this.#saveJson = saveJson;
    this.#resetLayout = resetLayout;
    this.#state = {...loadPreferences(directory), phase: 'idle', progress: 0, info: null, checkedAt: null,
      status: '', notification: '', failure: false};
    this.#schedule(true);
    win.once('closed', () => {
      ++this.#generation;
      clearTimeout(this.#timer);
      this.#checking?.abort();
      this.#download?.abort();
    });
    win.on('focus', () => this.#refresh());
  }

  // Stable and Nightly share preferences. Respect a change in the other build even while unfocused.
  #refresh() {
    const next = loadPreferences(this.#directory);
    if (JSON.stringify(next.value) !== JSON.stringify(this.#state.value) ||
        next.warning !== this.#state.warning || next.askForUpdates !== this.#state.askForUpdates) {
      this.#apply(next.value, next.warning, next.askForUpdates);
    }
  }

  #publish(patch: Partial<SettingsState>) {
    this.#state = {...this.#state, ...patch};
    if (!this.#win.isDestroyed()) this.#win.webContents.send('settings-change', this.#state);
  }

  #apply(value: Preferences, warning = '', askForUpdates = false) {
    const old = this.#state.value;
    const changed = value.channel !== old.channel;
    const stop = old.automaticChecks && !value.automaticChecks;
    const cancelCheck = this.#checking && (changed || stop);
    if (cancelCheck || changed) {
      ++this.#generation;
      this.#checking?.abort();
      this.#checking = undefined;
      this.#download?.abort();
      this.#download = undefined;
      this.#offer = undefined;
    }
    if (changed) this.#dismissedVersion = undefined;
    this.#publish({value, warning, askForUpdates, ...(stop || !value.updateNotifications ? {notification: ''} : {}),
      ...(cancelCheck ? {phase: 'idle'} : {}),
      ...(changed ? {phase: 'idle', info: null, checkedAt: null, status: '', notification: '', failure: false} : {})});
    if (changed || old.automaticChecks !== value.automaticChecks) this.#schedule(true);
  }

  #save(value: Preferences) {
    savePreferences(this.#directory, value);
    this.#apply(value);
  }

  #schedule(soon: boolean) {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#state.value.automaticChecks && !this.#win.isDestroyed()) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#refresh();
        if (this.#timer || !this.#state.value.automaticChecks) return;
        if (this.#state.phase === 'idle') void this.#check(true);
        else this.#schedule(false);
      }, soon ? firstCheckDelay : checkInterval);
    }
  }

  async #check(automatic: boolean) {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const generation = ++this.#generation;
    this.#offer = undefined;
    this.#checking = new AbortController();
    this.#publish({phase: 'checking', status: '', info: null, failure: false, notification: ''});
    try {
      const offer = await checkDesktop({version: this.#version, platform: process.platform, arch: process.arch},
        this.#state.value.channel, fetch, this.#checking.signal);
      // Another build may have changed the shared channel or consent during the request.
      if (automatic && generation === this.#generation) this.#refresh();
      if (generation !== this.#generation) return;
      this.#offer = offer;
      const {info} = offer;
      this.#publish({info, checkedAt: Date.now(),
        notification: automatic ? updateNotice(info, this.#state.value, this.#dismissedVersion) : ''});
    } catch (error) {
      if (generation === this.#generation) this.#publish({failure: true,
        status: error instanceof Error ? error.message : 'Check your connection and retry.'});
    } finally {
      if (generation === this.#generation) {
        this.#checking = undefined;
        this.#publish({phase: 'idle'});
        this.#schedule(false);
      }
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
    const generation = ++this.#generation;
    this.#offer = undefined;
    this.#publish({phase: 'verifying', info: null, notification: '', status: '', failure: false});
    try {
      const build = await verifyLocalRelease(folder, {version: this.#version, platform: process.platform,
        arch: process.arch}, this.#state.value.channel);
      if (generation !== this.#generation) return;
      shell.showItemInFolder(build.file);
      this.#publish({status: 'Checksums match ' + build.tag + ' · ' + build.sha +
        '. Compare the commit on GitHub. Extract to a new folder only if you trust the source.'});
    } catch (error) {
      if (generation === this.#generation) this.#publish({failure: true,
        status: error instanceof Error ? error.message : 'Check the selected download and retry.'});
    } finally {
      if (generation === this.#generation) this.#publish({phase: 'idle'});
    }
  }

  async #install(offer: DesktopOffer, folder: string) {
    const generation = ++this.#generation;
    const download = new AbortController();
    this.#download = download;
    this.#publish({phase: 'installing', progress: 0, status: '', notification: '', failure: false});
    try {
      const path = await installDesktop(offer, folder, download.signal, progress => {
        if (generation === this.#generation) this.#publish({progress});
      });
      if (generation !== this.#generation) return;
      shell.showItemInFolder(path);
      this.#offer = undefined;
      this.#publish({info: null, status: 'Installed ' + offer.info.version + ' in ' + dirname(path) +
        '. Close this copy and open the new one. The running version changes after launch.'});
    } catch (error) {
      if (generation === this.#generation) this.#publish({failure: !download.signal.aborted,
        status: error instanceof Error ? error.message : 'The download failed. Check free space and retry.'});
    } finally {
      if (generation === this.#generation) {
        this.#download = undefined;
        this.#publish({phase: 'idle'});
      }
    }
  }

  async request(action: unknown, value: unknown): Promise<SettingsState> {
    if (action === 'read') return this.#state;
    if (action === 'dismiss') {
      if (this.#state.notification) this.#dismissedVersion = this.#state.info?.version;
      this.#publish({notification: ''});
      return this.#state;
    }
    if (action === 'cancel') {
      this.#download?.abort();
      return this.#state;
    }
    const {phase} = this.#state;
    if (phase !== 'idle' && !(phase === 'checking' && action === 'change')) {
      throw new Error('Wait for the current update operation to finish.');
    }
    switch (action) {
      case 'change': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid selection.');
        const saved = loadPreferences(this.#directory);
        if (saved.warning) throw new Error(saved.warning);
        this.#save(preferences({...saved.value, ...value}));
        break;
      }
      case 'reset':
        if (await this.#confirm('Restore default preferences?',
          'Reset the release channel, notifications and window layout. Your accounts, properties, files and services stay as they are.', 'Restore defaults')) {
          this.#save(defaults);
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
        if (await this.#confirm('Replace your preferences?', channelName(imported.channel) + ' · Automatic GitHub checks ' +
          (imported.automaticChecks ? 'on' : 'off') + '. This also restores notification and layout choices.', 'Import')) {
          this.#save(imported);
        }
        break;
      }
      case 'check': void this.#check(false); break;
      case 'verify': {
        const folder = await this.#folder('Choose the folder with the archive, build.json and SHA256SUMS');
        if (folder) void this.#local(folder);
        break;
      }
      case 'install': {
        const offer = this.#offer;
        if (!offer || offer.info.state !== 'available') throw new Error('Check the selected channel again before installing.');
        if (!await this.#confirm('Install LumenSight ' + offer.info.version + '?',
          'Download from GitHub and verify the archive. This portable build has no certified publisher signature. Keep OS protections on. Your current copy stays in place.',
          'Choose folder')) break;
        const folder = await this.#folder('Choose where to install the new copy');
        if (folder && offer === this.#offer) void this.#install(offer, folder);
        break;
      }
      default: throw new Error('Unknown application setting.');
    }
    return this.#state;
  }
}
