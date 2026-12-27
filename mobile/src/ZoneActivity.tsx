import React, {useMemo} from 'react';
import {FlatList, Text, View} from 'react-native';
import {matchWords} from '../../shared/live-status';
import type {Runtime} from './models';
import {Button, SearchField, styles} from './ui';

type Light = Runtime['lights'][number];
type Zone = Light['zones'][number];
type ZoneGroup = {id: string; zone: Zone; lights: Light[]};
export type HomeView = {term: string; zones?: 'all' | 'active'};
export type ZoneGroups = ReadonlyMap<string, ZoneGroup>;

const transitions = {off: 'Off', turning_on: 'Turning on', on: 'On', pending_off: 'Pending off'};
export function zoneName(zone: Zone) {
  return zone.id && zone.id !== zone.name ? zone.name + ' · ' + zone.id : zone.name;
}
export function zoneLabel(zone: Zone) {
  if (!zone.transition) return zoneName(zone) + ' · No reading';
  const reasons = zone.reasons.join(', ').replace(/_/g, ' ');
  return zoneName(zone) + ' · ' + transitions[zone.transition] + (reasons ? ' · ' + reasons : '');
}

export function useZoneGroups(runtime: Runtime | null): ZoneGroups {
  const reports = runtime?.zoneReports, lights = runtime?.lights;
  return useMemo(() => {
    const groups = new Map<string, ZoneGroup>();
    for (const [id, zone] of reports ?? []) groups.set(id, {id, zone, lights: []});
    for (const light of lights ?? []) {
      for (const zone of light.zones) {
        if (!zone.id) continue; // A display name cannot establish an assignment.
        let group = groups.get(zone.id);
        if (!group) {
          group = {id: zone.id, zone, lights: []};
          groups.set(zone.id, group);
        }
        if (group.lights[group.lights.length - 1] !== light) group.lights.push(light);
      }
    }
    return groups;
  }, [reports, lights]);
}

export function ZoneActivity({groups, view, change, open, stale, renderPin}: {
  groups: ZoneGroups; view: HomeView; change: (view: HomeView) => void;
  open: (id: string) => void; stale: boolean;
  renderPin: (id: string, name: string) => React.ReactNode;
}) {
  const activeOnly = view.zones === 'active';
  const query = view.term.trim();
  const {visible, active, missing} = useMemo(() => {
    const match = query ? matchWords(query) : undefined;
    const visible: ZoneGroup[] = [];
    let active = 0, missing = 0;
    for (const group of groups.values()) {
      const {zone, lights} = group;
      const on = zone.transition === 'on' || zone.transition === 'pending_off';
      if (on) active++;
      if (!zone.transition) missing++;
      if (activeOnly && !on) continue;
      if (match && !match(zoneLabel(zone) + ' ' +
        lights.map(light => [light.name, light.id, light.entity].join(' ')).join(' '))) continue;
      visible.push(group);
    }
    return {visible, active, missing};
  }, [groups, query, activeOnly]);
  return <FlatList
    data={visible}
    keyExtractor={item => item.id}
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View style={styles.card}>
      <Text style={styles.title} accessibilityRole="header">Zone activity</Text>
      {stale && <Text style={styles.highlight}>Last known readings. Live controller status is unconfirmed.</Text>}
      <Text style={styles.label}>{`${active} active · ${missing} without a reading`}</Text>
      <Text style={styles.note}>On and Pending off can request light in Auto. Check each fixture for its reported state.</Text>
      <SearchField label="Search zones" placeholder="Name, ID, reason or light" value={view.term}
        onChange={term => change({...view, term})}/>
      <View style={styles.row}>
        <Button title="Back to overview" tone="quiet" onPress={() => change({term: ''})}/>
        <Button title={activeOnly ? 'Show all zones' : 'Show active only'} selected={activeOnly} tone="quiet"
          onPress={() => change({...view, zones: activeOnly ? 'all' : 'active'})}/>
      </View>
      <Text style={styles.note} accessibilityLiveRegion="polite">
        {`${visible.length} of ${groups.size} ${groups.size === 1 ? 'zone' : 'zones'}`}
      </Text>
    </View>}
    ListEmptyComponent={<Text style={styles.label}>
      {!groups.size ? 'No zones in this snapshot.' : query ? 'No matching zones.' : 'No zones reported active.'}
    </Text>}
    renderItem={({item: {zone, id, lights}}) => <View style={styles.card}>
      <View style={styles.row}>
        <Text style={[styles.label, styles.reading]} accessibilityRole="header">{zoneLabel(zone)}</Text>
        <View>{renderPin(id, zoneName(zone))}</View>
      </View>
      {lights.length ? <Button title={`View ${lights.length} linked ${lights.length === 1 ? 'light' : 'lights'}`}
        accessibilityLabel={'View lights for ' + zoneName(zone)} tone="quiet" onPress={() => open(id)}/> :
        <Text style={styles.note}>No lights linked by ID in this snapshot.</Text>}
    </View>}
  />;
}
