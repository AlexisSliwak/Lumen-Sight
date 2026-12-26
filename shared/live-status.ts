import type {RuntimeSnapshot} from './contracts.js';

export interface Reading {
  open?: {key: string; label: string; target: string};
  name: string;
  values: string[];
  issue: string;
}

export function liveGroups(snapshot: Pick<RuntimeSnapshot, 'cameras' | 'lights' | 'occupancy' | 'zones'>, onlyIssues: boolean) {
  let count = 0;
  function group(title: string, columns: string[], readings: Reading[], empty: string) {
    const flagged = readings.filter(r => r.issue);
    count += flagged.length;
    return {
      title: title + '  ·  ' + (onlyIssues ? flagged.length + ' of ' : '') + readings.length,
      columns,
      readings: onlyIssues ? flagged : [...flagged, ...readings.filter(r => !r.issue)],
      detail: readings.length ? '' : empty,
    };
  }
  const rows = [
    group('Cameras', ['Camera', 'Feed', 'Calibration'], snapshot.cameras.map(c => ({
      name: c.name, open: {key: 'cameras', label: 'Review camera', target: c.id},
      values: [c.state.replaceAll('_', ' '), c.calibrationStatus === 'rejected' ? 'Rejected' : c.calibrated ? 'Ready' : 'Needed'],
      issue: c.state !== 'online' ? 'Check feed' : c.calibrationStatus === 'rejected' || !c.calibrated ? 'Needs calibration' : '',
    })), 'Bind an authored camera in Cameras to see its feed.'),
    group('Occupancy', ['Section', 'People', 'Confidence'], snapshot.occupancy.map(s => ({
      name: s.name, open: {key: 'occupancy', label: 'Review section', target: s.sectionId},
      values: [String(s.count), s.confidence],
      issue: s.confidence === 'uncertain' ? 'Check room' : '',
    })), 'Counts appear when the edge reports a section.'),
    group('Lights', ['Fixture', 'Reported', 'Desired', 'Mode', 'Check'], snapshot.lights.map(light => {
      const issue = !light.connected ? 'Disconnected'
        : ['unknown', 'unavailable'].includes(light.reportedState) ? 'No reading'
        : (light.reportedState === 'on') !== light.desiredOn ? 'Mismatch' : '';
      return {
        name: light.displayName, open: {key: 'lights', label: 'Review fixture', target: light.id},
        values: [light.reportedState, light.desiredOn ? 'on' : 'off', light.overrideMode.replaceAll('_', ' '), issue || '—'],
        issue,
      };
    }), 'In Lights, choose the Home Assistant fixtures you want to monitor.'),
  ];
  if (!onlyIssues) rows.push(group('Zones', ['Zone', 'Transition', 'Reason'], snapshot.zones.map(z => ({
    name: z.name, values: [z.transition.replaceAll('_', ' '), z.reasons.join(', ').replaceAll('_', ' ') || '—'], issue: '',
  })), 'Author zones in the property model to see their lighting decisions.'));
  return {count, rows: onlyIssues ? rows.filter(r => r.readings.length) : rows};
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
