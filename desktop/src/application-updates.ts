import {channelName, type Channel} from '../../shared/preferences.ts';
import type {VersionState} from '../../shared/releases.ts';
import type {SettingsState} from './contracts';

export const cancelledUpdate = 'Cancelled. The running version is unchanged.';
export const activityLimit = 6;
export const activityLabels = {
  current: 'Up to date', ahead: 'Running version ahead', available: 'Update available',
  blocked: 'Update blocked', verified: 'Installer verified',
  checkFailed: 'Check failed', checkStopped: 'Check stopped',
  downloadFailed: 'Download failed', downloadStopped: 'Download stopped',
};

type Attempt =
  | {phase: 'checking'; channel: Channel; checkedAt: number | null}
  | {phase: 'downloading'; channel: Channel; version: string};
type Outcome = VersionState | 'verified' | 'checkFailed' | 'checkStopped' | 'downloadFailed' | 'downloadStopped';
interface ActivityEntry {
  at: number;
  channel: Channel;
  result: Outcome;
  version?: string;
}
export interface UpdateActivity {
  pending?: Attempt;
  entries: readonly ActivityEntry[];
}

function completed(attempt: Attempt, state: SettingsState, at: number): ActivityEntry {
  const {channel} = attempt;
  const {checkedAt, info, failure, ready} = state;
  const sameChannel = state.value.channel === channel;
  if (attempt.phase === 'checking') {
    // Failure and cancellation retain the last successful offer and its timestamp.
    if (sameChannel && failure) return {at, channel, result:'checkFailed'};
    if (sameChannel && info?.channel === channel && checkedAt !== null && checkedAt !== attempt.checkedAt) {
      return {at:checkedAt, channel, version:info.version, result:info.state};
    }
    return {at, channel, result:'checkStopped'};
  }
  const {version} = attempt;
  const verified = sameChannel && ready && info?.channel === channel && info.version === version;
  return {at, channel, version, result:sameChannel && failure ? 'downloadFailed' : verified ? 'verified' : 'downloadStopped'};
}

// Observe phase changes once on the settings stream. Never retain paths, raw
// status messages, release notes or a copy of the user's preferences.
export function recordActivity(log: UpdateActivity, state: SettingsState, at: number): UpdateActivity {
  const {phase, value: {channel}, info} = state;
  if (log.pending?.phase === phase) return log;
  const entries = log.pending
    ? [completed(log.pending, state, at), ...log.entries.slice(0, activityLimit - 1)] : log.entries;
  if (phase === 'checking') return {entries, pending:{phase, channel, checkedAt:state.checkedAt}};
  if (phase === 'downloading' && info?.state === 'available' && info.channel === channel) {
    return {entries, pending:{phase, channel, version:info.version}};
  }
  return log.pending ? {entries} : log;
}

export function activityNote(entries: UpdateActivity['entries']) {
  return ['Update activity, newest first', ...entries.map(({channel, result, version}) =>
    activityLabels[result] + ' · ' + channelName(channel) + (version ? ' v' + version : ''))].join('\n');
}
