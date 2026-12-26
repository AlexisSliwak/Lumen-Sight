import type {UpdateInfo} from './releases.js';

export type Channel = 'stable' | 'nightly';

export interface Preferences {
  readonly channel: Channel;
  readonly automaticChecks: boolean;
  readonly updateNotifications: boolean;
  readonly connectionNotifications: boolean;
  readonly automationNotifications: boolean;
  readonly collapsedSidebar: boolean;
  readonly elevation: boolean;
}

export const defaults: Preferences = Object.freeze({
  channel: 'stable',
  // Checking a public release service leaves the local network. Require a deliberate choice.
  automaticChecks: false,
  updateNotifications: true,
  connectionNotifications: true,
  automationNotifications: true,
  collapsedSidebar: false,
  elevation: false,
});

export const preferenceFormat = 'lumensight-preferences-v1';
export const maximumPreferenceBytes = 8192;
export const firstCheckDelay = 2500;
export const checkInterval = 24 * 60 * 60 * 1000;
export const channelName = (channel: Channel): string => channel === 'stable' ? 'Stable' : 'Nightly';

export const updatePrompt = {
  title: 'Check for updates automatically?',
  detail: 'Check public GitHub releases at launch and daily while open. You choose when to install.',
};

export function updateNotice(update: UpdateInfo, settings: Preferences, dismissedVersion?: string): string {
  if (!settings.updateNotifications || update.state !== 'available' || update.version === dismissedVersion) return '';
  return 'Update available · ' + channelName(update.channel) + ' v' + update.version;
}

export function preferences(value: unknown): Preferences {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== Object.keys(defaults).length ||
      !('channel' in value) || (value.channel !== 'stable' && value.channel !== 'nightly') ||
      !('automaticChecks' in value) || typeof value.automaticChecks !== 'boolean' ||
      !('updateNotifications' in value) || typeof value.updateNotifications !== 'boolean' ||
      !('connectionNotifications' in value) || typeof value.connectionNotifications !== 'boolean' ||
      !('automationNotifications' in value) || typeof value.automationNotifications !== 'boolean' ||
      !('collapsedSidebar' in value) || typeof value.collapsedSidebar !== 'boolean' ||
      !('elevation' in value) || typeof value.elevation !== 'boolean') {
    throw new Error('Choose a complete LumenSight preferences file exported from this version.');
  }
  return {
    channel: value.channel, automaticChecks: value.automaticChecks,
    updateNotifications: value.updateNotifications, connectionNotifications: value.connectionNotifications,
    automationNotifications: value.automationNotifications, collapsedSidebar: value.collapsedSidebar,
    elevation: value.elevation,
  };
}

export function exportPreferences(value: Preferences): string {
  return JSON.stringify({format: preferenceFormat, preferences: preferences(value)}, null, 2) + '\n';
}

/** The original editor v1 format predates the two Studio layout options. */
export function savedPreferences(value: unknown): Preferences {
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).length === 5 && !('collapsedSidebar' in value) && !('elevation' in value)) {
    return preferences({...value, collapsedSidebar: false, elevation: false});
  }
  return preferences(value);
}

export function importPreferences(source: string): Preferences {
  if (source.length <= maximumPreferenceBytes) {
    try {
      const data: unknown = JSON.parse(source);
      if (data && typeof data === 'object' && 'format' in data && data.format === preferenceFormat &&
          'preferences' in data && Object.keys(data).length === 2) return savedPreferences(data.preferences);
    } catch {
      // A parser error can echo private content from the wrong file.
    }
  }
  throw new Error('Could not read these preferences. Choose an unedited LumenSight preferences export.');
}

export interface DeviceObservation {
  readonly home: string | undefined;
  readonly online: boolean;
  readonly applied: string | null | undefined;
  readonly rejected: boolean;
}

/** Initial loads and switching properties are not changes in device state. */
export function deviceNotice(last: DeviceObservation, next: DeviceObservation, settings: Preferences): string {
  if (!next.home || last.home !== next.home) return '';
  if (settings.automationNotifications) {
    if (next.rejected && !last.rejected) return 'Controller declined a mode change. Review readiness.';
    if (next.applied && last.applied !== next.applied) return 'Controller applied ' + next.applied + '.';
  }
  if (settings.connectionNotifications && next.online !== last.online) {
    return next.online ? 'Controller connected.' : 'Live connection lost. Showing last known state.';
  }
  return '';
}
