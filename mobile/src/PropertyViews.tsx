import React, {useMemo, useState, useSyncExternalStore} from 'react';
import {FlatList, Text, View, type ListRenderItem} from 'react-native';
import type {Runtime} from './models';
import type {PhoneSettings} from './preferences';
import {Button, Field, styles} from './ui';

export type DeviceTab = 'lights' | 'cameras' | 'occupancy';
export type PropertyTab = 'home' | DeviceTab | 'mapping';
type Flag = {reason: string; category: 'connectionNotifications' | 'automationNotifications'};
type Reading = {id: string; name: string; entity?: string};
type Issue = {tab: DeviceTab; id: string; title: string};

const connection = (reason: string): Flag => ({reason, category: 'connectionNotifications'});
const automation = (reason: string): Flag => ({reason, category: 'automationNotifications'});

export function lightFlag(light: Runtime['lights'][number]) {
  if (!light.connected) return connection('Disconnected');
  if (light.reported === 'unknown' || light.reported === 'unavailable') return connection('No current reading');
  if (light.desiredOn !== (light.reported === 'on'))
    return automation(light.desiredOn ? 'Off reported, on requested' : 'On reported, off requested');
}

export function cameraFlag(camera: Runtime['cameras'][number]) {
  if (camera.state !== 'online') return connection('Camera ' + camera.state.replace(/_/g, ' '));
  if (camera.frameStale) return connection('Stale frame');
  if (!camera.calibrated || camera.eyeCalibrated === false || camera.calibration === 'rejected')
    return connection('Calibration needed');
  if (camera.observedAt === null) return connection('No frame reported');
}

export function sectionFlag(section: Runtime['sections'][number]) {
  if (section.uncertain || section.uncertainCount) return automation('Uncertain count');
  if (section.coverageUncertain) return automation('Uncertain coverage');
}

export function HomeOverview({runtime, live, settings, open}: {
  runtime: Runtime;
  live: boolean;
  settings: PhoneSettings;
  open: (tab: DeviceTab, id?: string) => void;
}) {
  const {value} = useSyncExternalStore(settings.subscribe, settings.getSnapshot);
  const {cameras, lights, sections} = runtime;
  const {issues, on, online, people} = useMemo(() => {
    const rows: Issue[] = [];
    function add(tab: DeviceTab, item: Reading, flag?: Flag) {
      if (flag && value[flag.category]) rows.push({tab, id: item.id, title: item.name + ' · ' + flag.reason});
    }
    let lit = 0, connected = 0, count = 0;
    for (const camera of cameras) {
      add('cameras', camera, cameraFlag(camera));
      if (camera.state === 'online') connected++;
    }
    for (const light of lights) {
      add('lights', light, lightFlag(light));
      if (light.reported === 'on') lit++;
    }
    for (const section of sections) {
      add('occupancy', section, sectionFlag(section));
      count += section.count;
    }
    return {issues: rows, on: lit, online: connected, people: count};
  }, [cameras, lights, sections, value]);
  const stale = !live || !runtime.edge.online || runtime.edge.expiresAt == null;
  const muted = !value.connectionNotifications || !value.automationNotifications;
  const empty = !lights.length && !cameras.length && !sections.length;
  return <FlatList
    data={issues}
    keyExtractor={issue => issue.tab + '/' + issue.id}
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View style={styles.card}>
      <Text style={styles.title} accessibilityRole="header">Property overview</Text>
      <Text style={styles.note}>World {runtime.worldRevision} · Config {runtime.configRevision} · Event {runtime.eventSequence}</Text>
      <View style={styles.row}>
        <Button title={`Lights · ${on} of ${lights.length} reported on`} tone="quiet" onPress={() => open('lights')}/>
        <Button title={`Cameras · ${online} of ${cameras.length} reported online`} tone="quiet" onPress={() => open('cameras')}/>
        <Button title={sections.length ? `People · ${people} counted` : 'People · No sections'} tone="quiet"
          onPress={() => open('occupancy')}/>
      </View>
      {stale && <Text style={styles.highlight}>Last known readings. Live controller status is unconfirmed.</Text>}
      {muted && <Text style={styles.note}>Some Home alerts are muted. Individual tabs show all readings.</Text>}
      {issues.length > 0 && <Text style={styles.highlight} accessibilityRole="header">Needs attention · {issues.length}</Text>}
    </View>}
    ListEmptyComponent={empty ? <Text style={styles.label}>
      Set up this property in Studio. Pair the controller, add devices and confirm the mapped sections.
    </Text> : !muted && !stale ? <Text style={styles.label}>No flagged items in the latest readings.</Text> : undefined}
    renderItem={({item}) => <Button title={item.title} tone="quiet" onPress={() => open(item.tab, item.id)}/>}
  />;
}

export function DeviceList<T extends Reading>({entries, focus, flag, search, empty, renderItem}: {
  entries: T[];
  focus?: string;
  flag: (entry: T) => Flag | undefined;
  search: string;
  empty: string;
  renderItem: ListRenderItem<T>;
}) {
  const [onlyFlagged, filter] = useState(false);
  const [term, setTerm] = useState('');
  // Pin a tapped Home issue, then keep the original order within each group.
  const visible = useMemo(() => {
    const query = term.trim().toLowerCase();
    const flagged: T[] = [], normal: T[] = [];
    let target: T | undefined;
    for (const entry of entries) {
      const attention = !!flag(entry);
      if (onlyFlagged && !attention) continue;
      if (query && !entry.name.toLowerCase().includes(query) && !entry.id.toLowerCase().includes(query) &&
          !entry.entity?.toLowerCase().includes(query)) continue;
      if (entry.id === focus) target = entry;
      else (attention ? flagged : normal).push(entry);
    }
    return target ? [target, ...flagged, ...normal] : flagged.concat(normal);
  }, [entries, flag, focus, onlyFlagged, term]);
  return <FlatList
    data={visible}
    keyExtractor={entry => entry.id}
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.content}
    ListHeaderComponent={entries.length || term || onlyFlagged ? <View>
      {(entries.length >= 5 || !!term) && <Field label={search} placeholder="Name or ID" value={term} onChange={setTerm}/>}
      <Button title={onlyFlagged ? 'Show all' : 'Show flagged only'} selected={onlyFlagged}
        tone="quiet" onPress={() => filter(!onlyFlagged)}/>
    </View> : undefined}
    ListEmptyComponent={<Text style={styles.label}>
      {!entries.length ? empty : term.trim() ? 'No matching results.' : 'No flagged items.'}
    </Text>}
    renderItem={renderItem}
  />;
}
