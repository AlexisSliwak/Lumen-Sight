import type {RuntimeSnapshot} from './contracts.js';
import {cameraAdvice} from './camera-health.ts';

export interface Reading {
  open?: {key: string; label: string; target: string};
  entityId?: string;
  zoneId?: string;
  name: string;
  values: string[];
  issue: string;
}

export function controllerDescription(edge: RuntimeSnapshot['edge']) {
  const last = edge.lastSeenAt && Number.isFinite(Date.parse(edge.lastSeenAt))
    ? new Date(edge.lastSeenAt).toLocaleString() : 'never';
  const expires = edge.state === 'pairing' && edge.pairingExpiresAt && Number.isFinite(Date.parse(edge.pairingExpiresAt))
    ? ' · Code expires ' + new Date(edge.pairingExpiresAt).toLocaleString() : '';
  return edge.state + expires + ' · Last seen: ' + last;
}

export function matchWords(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/u);
  return (text: string) => {
    const value = text.toLowerCase();
    return words.every(word => value.includes(word));
  };
}

export function liveGroups(snapshot: Pick<RuntimeSnapshot, 'cameras' | 'lights' | 'occupancy' | 'zones'>,
  onlyIssues: boolean, query = '', include?: (reading: Reading) => boolean) {
  const matches = query.trim() ? matchWords(query) : undefined;
  const filtered = onlyIssues || !!matches || !!include;
  let count = 0;
  function group(title: string, columns: string[], readings: Reading[], empty: string) {
    const flagged = readings.filter(r => r.issue);
    count += flagged.length;
    const ordered = onlyIssues ? flagged : [...flagged, ...readings.filter(r => !r.issue)];
    const visible = matches || include ? ordered.filter(r => (!include || include(r)) &&
      (!matches || matches([title, columns[0], r.name, r.open?.target, r.entityId, r.zoneId, r.issue, ...r.values].join(' ')))) : ordered;
    return {
      title: title + '  ·  ' + (filtered ? visible.length + ' of ' : '') + readings.length,
      columns,
      readings: visible,
      detail: readings.length ? '' : empty,
    };
  }
  const rows = [
    group('Cameras', ['Camera', 'Feed', 'Calibration'], snapshot.cameras.map(c => {
      // A failed or queued replacement does not retire the current fit.
      const fit = !c.calibrated ? 'Needed' : c.eyeCalibrated === false ? 'Floor only'
        : c.eyeCalibrated == null ? 'Eye height unconfirmed' : 'Ready';
      const change = c.calibrationStatus;
      const calibration = change === 'queued' || change === 'rejected' ? fit + ' · ' + change : fit;
      return {
        name: c.name, open: {key: 'cameras', label: 'Review camera', target: c.id},
        values: [c.state.replaceAll('_', ' '), calibration],
        issue: c.state !== 'online' ? cameraAdvice(c.healthIssue)?.label ?? 'Check feed' : c.lastFrameAt === null ? 'No frame reported'
          : change === 'queued' ? 'Awaiting calibration' : change === 'rejected' ? 'Review calibration'
          : !c.calibrated ? 'Needs calibration' : c.eyeCalibrated === false ? 'Needs eye height'
          : c.eyeCalibrated == null ? 'Check eye height' : '',
      };
    }), 'Bind an authored camera in Cameras to see its feed.'),
    group('Occupancy', ['Section', 'People', 'Confidence'], snapshot.occupancy.map(s => ({
      name: s.name, open: {key: 'occupancy', label: 'Review section', target: s.sectionId},
      values: [String(s.count), s.confidence],
      issue: s.coverageUncertain ? 'Check coverage' : s.confidence === 'uncertain' ? 'Check room' : '',
    })), 'Counts appear when the edge reports a section.'),
    group('Lights', ['Fixture', 'Reported', 'Desired', 'Mode', 'Check'], snapshot.lights.map(light => {
      const issue = !light.connected ? 'Disconnected'
        : ['unknown', 'unavailable'].includes(light.reportedState) ? 'No reading'
        : (light.reportedState === 'on') !== light.desiredOn ? 'Mismatch' : '';
      return {
        name: light.displayName, entityId: light.entityId, open: {key: 'lights', label: 'Review fixture', target: light.id},
        values: [light.reportedState, light.desiredOn ? 'on' : 'off', light.overrideMode.replaceAll('_', ' '), issue || '—'],
        issue,
      };
    }), 'In Lights, choose the Home Assistant fixtures you want to monitor.'),
  ];
  if (!onlyIssues) rows.push(group('Zones', ['Zone', 'Transition', 'Reason'], snapshot.zones.map(z => ({
    name: z.name, zoneId: z.id, values: [z.transition.replaceAll('_', ' '), z.reasons.join(', ').replaceAll('_', ' ') || '—'], issue: '',
  })), 'Author zones in the property model to see their lighting decisions.'));
  return {count, rows: filtered ? rows.filter(r => r.readings.length) : rows};
}

/** Export only displayed data. The server can add private fields to a snapshot. */
export function exportStatus(snapshot: RuntimeSnapshot) {
  const {homeId, worldRevision, configRevision, eventSequence, appliedLifecycle} = snapshot;
  const groups = liveGroups(snapshot, false).rows.map(({title, columns, readings}) => ({
    title, columns, readings: readings.map(({name, values, issue}) => ({name, values, issue})),
  }));
  return JSON.stringify({homeId, worldRevision, configRevision, eventSequence,
    edge: snapshot.edge.state, requested: snapshot.lifecycle, applied: appliedLifecycle ?? null, groups}, null, 2);
}
