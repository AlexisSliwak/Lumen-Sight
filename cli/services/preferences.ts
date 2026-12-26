import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {
  channelName, checkInterval, defaults, maximumPreferenceBytes, preferences, savedPreferences,
  type Channel, type Preferences,
} from '../../shared/preferences.js';
import {runningChannel} from '../../shared/releases.js';
import {updateIdentity, type UpdateService, type UpdateState} from './update-service.js';
import {updateStatusText} from './diagnostics.js';
import {acquireDirectory} from './directory-lock.js';

interface Saved {
  readonly value: Preferences;
  readonly answered: boolean;
  readonly dismissed: string;
  readonly downloads: boolean;
}

const fresh: Saved = {value: defaults, answered: false, dismissed: '', downloads: false};
const damaged = 'Preferences could not be read. Automatic checks are off. Save your choices again in Settings.';
const saveError = 'Could not save preferences. Check your free space and folder permissions, then retry.';

// Dismissing a notice doesn't change any of the fields on the settings form.
function editKey(saved: Saved) {
  return JSON.stringify([saved.value, saved.downloads, saved.answered]);
}

async function load(path: string): Promise<Saved> {
  try {
    if ((await stat(path)).size > maximumPreferenceBytes) throw new Error();
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (raw && typeof raw === 'object' && 'value' in raw &&
        'answered' in raw && typeof raw.answered === 'boolean' &&
        'dismissed' in raw && typeof raw.dismissed === 'string') {
      const value = savedPreferences(raw.value);
      if (raw.answered || !value.automaticChecks) return {value, answered: raw.answered,
        dismissed: raw.dismissed, downloads: value.automaticChecks && raw.answered && 'downloads' in raw && raw.downloads === true};
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return fresh;
  }
  throw new Error(damaged);
}

interface Options {
  readonly config: string;
  readonly source: string;
  readonly version: string;
  readonly updater: (channel: Channel) => Pick<UpdateService, 'check' | 'install'>;
  readonly interval?: number;
}

/** Owns the launch choice for this user. Opening a settings page never runs a check. */
export class DesktopPreferences {
  readonly #file: string;
  readonly #options: Options;
  #saved = fresh;
  #timer: NodeJS.Timeout | undefined;
  #generation = 0;
  #checking = false;
  #automatic = false;
  #request: AbortController | undefined;
  #progress = '';
  #state: UpdateState | undefined;
  #warning = '';

  constructor(options: Options) {
    this.#file = join(options.config, 'preferences.json');
    this.#options = options;
  }

  get downloads() { return this.#saved.downloads; }
  get editKey() { return editKey(this.#saved); }
  get busy() { return !!this.#request; }
  get value() { return this.#saved.value; }
  get state() { return this.#state; }
  get source() { return this.#options.source; }
  get running() {
    return 'LumenSight v' + this.#options.version + ' · ' + channelName(runningChannel(this.#options.version));
  }
  get channel() {
    const channel = this.value.channel;
    return channelName(channel) + (runningChannel(this.#options.version) === channel ? '' : ' · switch pending installation');
  }
  get status() {
    return this.#progress || this.#warning || (this.#checking ? 'Checking for updates…' :
      this.#state ? updateStatusText(this.#state) : 'No check this session.');
  }

  get summary() {
    const offer = this.#state;
    const notice = this.value.updateNotifications && offer?.status === 'available' &&
      offer.version !== this.#saved.dismissed ? 'Update available · ' + channelName(this.value.channel) + ' v' + offer.version : '';
    return {running: this.running, ask: !this.#saved.answered, notice, warning: this.#warning,
      source: this.source, checking: this.busy, automatic: this.value.automaticChecks,
      connectionAlerts: this.value.connectionNotifications, automationAlerts: this.value.automationNotifications};
  }

  async launch() {
    try { this.#saved = await load(this.#file); }
    catch { this.#saved = fresh; this.#warning = damaged; }
    this.#schedule();
    if (this.value.automaticChecks) void this.check(true);
  }

  #schedule() {
    clearInterval(this.#timer);
    if (this.value.automaticChecks) {
      this.#timer = setInterval(() => void this.check(true), this.#options.interval ?? checkInterval);
      this.#timer.unref();
    }
  }

  stop() {
    clearInterval(this.#timer);
    this.cancel();
  }

  cancel() {
    ++this.#generation;
    this.#checking = false;
    this.#request?.abort();
    this.#request = undefined;
    this.#progress = '';
  }

  async save(value: Preferences, downloads = this.downloads, reviewed = this.editKey) {
    const validated = preferences(value);
    return this.#update(current => reviewed !== editKey(current) ? undefined : {
      value: validated, answered: current.answered || validated.automaticChecks, downloads: downloads && validated.automaticChecks,
      dismissed: current.value.channel === validated.channel ? current.dismissed : '',
    });
  }

  async importPreferences(value: Preferences) {
    // Archives may change channel and alerts, never this device's permissions.
    await this.#update(current => ({...current,
      value: {...value, automaticChecks: current.value.automaticChecks},
      dismissed: current.value.channel === value.channel ? current.dismissed : '',
    }));
  }

  async answer(allowed: boolean) {
    const answered = this.#saved.answered;
    await this.#update(current => !answered && current.answered ? undefined : {
      ...current, answered: true, downloads: allowed && current.downloads, value: {...current.value, automaticChecks: allowed},
    });
  }

  async reset() { await this.#update(() => ({...fresh, answered: true}), true); }

  async dismiss() {
    const offer = this.#state;
    const channel = this.value.channel;
    if (offer?.status === 'available') {
      await this.#update(current => current.value.channel === channel
        ? {...current, dismissed: offer.version} : undefined);
    }
  }

  async #update(change: (current: Saved) => Saved | undefined, reset = false) {
    const temp = this.#file + '.' + randomUUID() + '.tmp';
    let release;
    try {
      await mkdir(dirname(this.#file), {recursive: true, mode: 0o700});
      release = await acquireDirectory(this.#file + '.lock', 3000, saveError);
      const current = await load(this.#file).catch(error => {
        if (reset || this.#warning === damaged) return fresh;
        throw error;
      });
      const next = change(current);
      if (next) {
        await writeFile(temp, JSON.stringify(next), {flag: 'wx', mode: 0o600});
        await rename(temp, this.#file);
      }
      this.#apply(next ?? current, reset);
      return !!next;
    } catch {
      await rm(temp, {force: true}).catch(() => {});
      throw new Error(saveError);
    } finally {
      await release?.();
    }
  }

  #apply(next: Saved, reset: boolean) {
    const previous = this.#saved;
    this.#saved = next;
    this.#warning = '';
    const changedChannel = reset || previous.value.channel !== next.value.channel;
    const changedChecks = previous.value.automaticChecks !== next.value.automaticChecks;
    if (changedChannel) {
      this.cancel();
      this.#state = undefined;
    } else if (this.#automatic && (this.#checking ? !next.value.automaticChecks : !next.downloads)) {
      this.cancel();
    }
    if (changedChannel || changedChecks) {
      this.#schedule();
      if (next.value.automaticChecks) void this.check(true);
    }
    if (next.downloads && !previous.downloads) this.#prefetch();
  }

  async check(automatic = false) {
    if (this.busy || (automatic && !this.value.automaticChecks)) return;
    const request = this.#request = new AbortController();
    this.#automatic = automatic;
    const generation = this.#generation;
    this.#checking = true;
    try {
      // A different editor window can opt out while this one stays open.
      if (automatic) {
        const saved = await load(this.#file);
        if (generation !== this.#generation) return;
        this.#saved = saved;
        if (!saved.value.automaticChecks) { this.stop(); this.#state = undefined; return; }
      }
      const channel = this.value.channel;
      const state = await this.#options.updater(channel).check(request.signal);
      if (generation !== this.#generation) return;
      const saved = await load(this.#file);
      if (generation !== this.#generation) return;
      this.#saved = saved;
      if (channel !== this.value.channel || (automatic && !this.value.automaticChecks)) {
        this.#state = undefined;
        return;
      }
      this.#state = state;
      this.#warning = '';
    } catch {
      if (generation === this.#generation) {
        this.#state = undefined;
        this.#warning = 'Could not check for updates. Review your preferences and connection, then try again.';
      }
    } finally {
      if (generation === this.#generation) {
        this.#checking = false;
        this.#request = undefined;
        this.#prefetch();
      }
    }
  }

  #prefetch() {
    const offer = this.#state;
    if (this.downloads && !this.busy && offer?.status === 'available' && !offer.downloaded) {
      this.#beginTransfer(offer, false, true);
    }
  }

  async install(reviewed: string, open = false) {
    const offer = this.#state;
    if (this.busy || offer?.status !== 'available' || reviewed !== offer.version ||
        !!offer.downloaded !== open || runningChannel(offer.version) !== this.value.channel) {
      throw new Error('Check for updates again to review the selected installer.');
    }
    this.#beginTransfer(offer, open, false);
  }

  #beginTransfer(offer: Extract<UpdateState, {status: 'available'}>, open: boolean, automatic: boolean) {
    const controller = this.#request = new AbortController();
    this.#automatic = automatic;
    this.#progress = 'Verifying v' + offer.version + '…';
    void this.#transfer(offer, open, automatic, controller).catch(() => {
      if (controller === this.#request) this.#state = {status: 'failed',
        reason: 'Could not verify this update. Check your connection and disk space, then check again.'};
    }).finally(() => {
      if (controller !== this.#request) return;
      this.#request = undefined;
      this.#progress = '';
    });
  }

  async #transfer(offer: Extract<UpdateState, {status: 'available'}>, open: boolean,
    automatic: boolean, controller: AbortController) {
    const channel = this.value.channel;
    const permitted = async () => {
      const saved = await load(this.#file);
      return !controller.signal.aborted && channel === saved.value.channel && (!automatic || saved.downloads);
    };
    if (!await permitted()) throw new Error('Review your update preferences.');
    // Another window can withdraw consent or switch channel during a download.
    const watch = setInterval(() => {
      void permitted().catch(() => false).then(valid => {
        if (!valid && this.#request === controller) this.cancel();
      });
    }, 1000);
    try {
      const result = await this.#options.updater(channel).install({
        signal: controller.signal,
        reviewed: updateIdentity(offer.candidate),
        requireCached: open,
        confirm: async () => open && !automatic && await permitted(),
        onState: state => {
          if (controller === this.#request) this.#progress = updateStatusText(state);
        },
      });
      if (controller === this.#request) this.#state = result;
    } finally {
      clearInterval(watch);
    }
  }
}
