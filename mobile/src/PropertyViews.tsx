import React, {useMemo, useState, useSyncExternalStore} from 'react';
import {FlatList, Text, View, type ListRenderItem} from 'react-native';
import {matchWords} from '../../shared/live-status';
import {cameraAdvice} from '../../shared/camera-health';
import type {ReadinessIssue} from './api';
import type {Controller, Property} from './controller';
import type {Runtime} from './models';
import type {PhoneSettings} from './preferences';
import {Button, SearchField, styles} from './ui';
import {zoneName, type HomeView, type ZoneGroups} from './ZoneActivity';

export type DeviceTab = 'lights' | 'cameras' | 'occupancy';
export type PropertyTab = 'home' | DeviceTab | 'mapping';
type Flag = {reason: string; category: 'connectionNotifications' | 'automationNotifications'};
type Light = Runtime['lights'][number];
type Reading = {id: string; name: string; entity?: string; zones?: Light['zones']};
type Entry = {tab: DeviceTab | 'zone'; id: string; title: string};

function matches(entry: Reading, match: ReturnType<typeof matchWords>, issue?: Flag) {
  return match([entry.name, entry.id, entry.entity, issue?.reason, entry.zones?.map(zoneName).join(' ')].join(' '));
}

export function PropertyList({homes, busy, loaded, select}: {
  homes: Property[];
  busy: boolean;
  loaded: boolean;
  select: (home: Property) => void;
}) {
  const [term, setTerm] = useState('');
  const query = term.trim();
  const visible = useMemo(() => {
    if (!query) return homes;
    const match = matchWords(query);
    return homes.filter(home => matches(home, match));
  }, [homes, query]);
  return <FlatList
    data={visible}
    keyExtractor={home => home.id}
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View>
      <Text style={styles.title} accessibilityRole="header">Properties</Text>
      {!loaded && !busy && homes.length > 0 &&
        <Text style={styles.highlight}>Last known properties. Refresh to check access and controller status.</Text>}
      {(homes.length > 1 || !!term) &&
        <SearchField label="Search properties" placeholder="Name or ID" value={term} onChange={setTerm}/>}
      {!!query && <Text style={styles.note} accessibilityLiveRegion="polite">
        {`${visible.length} of ${homes.length} properties`}
      </Text>}
    </View>}
    ListEmptyComponent={<Text style={styles.label}>
      {busy ? 'Loading properties…' : !loaded ? 'Property list unavailable. Check the connection and refresh.' :
        !homes.length ? 'No properties are available.' : 'No matching properties.'}
    </Text>}
    renderItem={({item}) => <Button
      title={`${item.name} · ${item.role} · last check ${item.edgeOnline ? 'online' : 'offline'} · ${item.id}`}
      disabled={busy} onPress={() => select(item)}/>}
  />;
}

const connection = (reason: string): Flag => ({reason, category: 'connectionNotifications'});
const automation = (reason: string): Flag => ({reason, category: 'automationNotifications'});

export function isOverride(light: Light) {
  return light.mode !== 'auto';
}

export function lightFlag(light: Light) {
  if (!light.connected) return connection('Disconnected');
  if (light.reported === 'unknown' || light.reported === 'unavailable') return connection('No current reading');
  if (light.desiredOn !== (light.reported === 'on'))
    return automation(light.desiredOn ? 'Off reported, on requested' : 'On reported, off requested');
}

export function cameraFlag(camera: Runtime['cameras'][number]) {
  if (camera.state !== 'online')
    return connection(cameraAdvice(camera.healthIssue)?.label ?? 'Camera ' + camera.state.replace(/_/g, ' '));
  if (camera.frameStale) return connection('Stale frame');
  if (camera.observedAt === null) return connection('No frame reported');
  if (camera.calibration === 'queued') return connection('Awaiting calibration');
  if (!camera.calibrated || camera.eyeCalibrated === false || camera.calibration === 'rejected')
    return connection('Calibration needed');
  if (camera.eyeCalibrated == null) return connection('Eye height unconfirmed');
}

export function CameraHint({camera}: {camera: Runtime['cameras'][number]}) {
  const advice = cameraAdvice(camera.healthIssue);
  if (!advice) return null;
  return <View>
    <Text style={styles.highlight}>{'Last reported issue · ' + advice.label}</Text>
    <Text style={styles.label}>{advice.action}</Text>
  </View>;
}

export function sectionFlag(section: Runtime['sections'][number]) {
  if (section.uncertain || section.uncertainCount) return automation('Uncertain count');
  if (section.coverageUncertain) return automation('Uncertain coverage');
}

const resultType = {lights: 'Light', cameras: 'Camera', occupancy: 'Section'};
const itemLabel = (tab: DeviceTab, item: Reading) =>
  `${resultType[tab]} · ${item.name} · ${item.entity ?? item.id}`;

type OpenDevice = (tab: DeviceTab, id?: string) => void;

export function ActivationCheck({controller, runtime, busy, open}: {
  controller: Controller; runtime: Runtime; busy: boolean; open: OpenDevice;
}) {
  const [report, show] = useState<{at: string; issues: ReadinessIssue[]}>();
  const {lights, cameras, sections} = runtime;
  const targets = useMemo(() => {
    if (!report?.issues.some(issue => issue.affected.length)) return;
    // Only link to records in the current snapshot. Model-only IDs stay in Studio.
    return {
      light: new Map(lights.map(item => [item.id, item])),
      camera: new Map(cameras.map(item => [item.id, item])),
      section: new Map(sections.map(item => [item.id, item])),
    };
  }, [lights, cameras, sections, report]);
  return <>
    <View style={styles.row}>
      <Button title="Check readiness" tone="quiet" disabled={busy} onPress={() => {
        show(undefined);
        void controller.checkReadiness(issues => show({at: new Date().toLocaleString(), issues}));
      }}/>
      {report && <Button title="Hide checks" tone="quiet" onPress={() => show(undefined)}/>}
    </View>
    {report && <View>
      <Text style={styles.kicker} accessibilityRole="header">ACTIVATION READINESS</Text>
      <Text style={styles.note} accessibilityLiveRegion="polite">Last coordinator check · {report.at}</Text>
      {!report.issues.length && <Text style={styles.label}>
        No blockers reported at that check. An Owner still needs to confirm activation and the controller checks again.
      </Text>}
      {report.issues.map(({step, affected}) => <View key={step}>
        <Text style={styles.label}>{step}</Text>
        {affected.map(({kind, id}) => {
          const item = targets?.[kind].get(id);
          const tab = kind === 'light' ? 'lights' : kind === 'camera' ? 'cameras' : 'occupancy';
          return item && <Button key={kind + '/' + id} title={itemLabel(tab, item)} tone="quiet"
            onPress={() => open(tab, id)}/>;
        })}
      </View>)}
    </View>}
  </>;
}

export function HomeOverview({runtime, stale, settings, open, showOverrides, readiness, term, change, groups, openZone}: {
  runtime: Runtime;
  stale: boolean;
  settings: PhoneSettings;
  open: OpenDevice;
  showOverrides: () => void;
  readiness?: React.ReactNode;
  term: string;
  change: (view: HomeView) => void;
  groups: ZoneGroups;
  openZone: (id: string) => void;
}) {
  const {value} = useSyncExternalStore(settings.subscribe, settings.getSnapshot);
  const {cameras, lights, sections, zoneReports} = runtime;
  const query = term.trim();
  const {rows, on, online, people, overrides, hasZones} = useMemo(() => {
    const rows: Entry[] = [];
    const match = query ? matchWords(query) : undefined;
    function add(tab: DeviceTab, item: Reading, flag?: Flag) {
      if (match) {
        if (matches(item, match, flag)) rows.push({tab, id: item.id, title: itemLabel(tab, item)});
      } else if (flag && value[flag.category]) rows.push({tab, id: item.id, title: item.name + ' · ' + flag.reason});
    }
    let lit = 0, connected = 0, count = 0, overrides = 0;
    let hasZones = !!zoneReports?.size;
    for (const camera of cameras) {
      add('cameras', camera, cameraFlag(camera));
      if (camera.state === 'online') connected++;
    }
    for (const light of lights) {
      add('lights', light, lightFlag(light));
      hasZones ||= light.zones.some(zone => zone.id);
      if (light.reported === 'on') lit++;
      if (isOverride(light)) overrides++;
    }
    for (const section of sections) {
      add('occupancy', section, sectionFlag(section));
      count += section.count;
    }
    if (match) for (const {id, zone} of groups.values()) {
      if (match(zoneName(zone))) rows.push({tab: 'zone', id, title: 'Zone · ' + zoneName(zone)});
    }
    return {rows, on: lit, online: connected, people: count, overrides, hasZones};
  }, [cameras, lights, sections, zoneReports, value, query, groups]);
  const muted = !value.connectionNotifications || !value.automationNotifications;
  const empty = !lights.length && !cameras.length && !sections.length && !hasZones;
  return <FlatList
    data={rows}
    keyExtractor={issue => issue.tab + '/' + issue.id}
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View style={styles.card}>
      <Text style={styles.title} accessibilityRole="header">Property overview</Text>
      <Text style={styles.note}>World {runtime.worldRevision} · Config {runtime.configRevision} · Event {runtime.eventSequence}</Text>
      {(!empty || !!term) && <SearchField label="Search this property" placeholder="Name, ID, entity, zone or issue"
        value={term} onChange={text => change({term: text})}/>}
      {!query && <View style={styles.row}>
        <Button title={`Lights · ${on} of ${lights.length} reported on`} tone="quiet" onPress={() => open('lights')}/>
        {overrides > 0 && <Button title={`Light overrides · ${overrides}`} tone="quiet" onPress={showOverrides}/>}
        {hasZones && <Button title="Zone activity" tone="quiet" onPress={() => change({term: '', zones: 'all'})}/>}
        <Button title={`Cameras · ${online} of ${cameras.length} reported online`} tone="quiet" onPress={() => open('cameras')}/>
        <Button title={sections.length ? `People · ${people} counted` : 'People · No sections'} tone="quiet"
          onPress={() => open('occupancy')}/>
      </View>}
      {stale && <Text style={styles.highlight}>Last known readings. Live controller status is unconfirmed.</Text>}
      {!query && readiness}
      {!query && muted && <Text style={styles.note}>Some Home alerts are muted. Individual tabs show all readings.</Text>}
      {rows.length > 0 && <Text style={query ? styles.label : styles.highlight} accessibilityRole="header">
        {query ? 'Search results' : 'Needs attention'} · {rows.length}
      </Text>}
    </View>}
    ListEmptyComponent={query ? <Text style={styles.label}>No matching results.</Text> : empty ? <Text style={styles.label}>
      Set up this property in Studio. Pair the controller, add devices and confirm the mapped sections.
    </Text> : !muted && !stale ? <Text style={styles.label}>No flagged items in the latest readings.</Text> : undefined}
    renderItem={({item}) => <Button title={item.title} tone="quiet"
      onPress={() => item.tab === 'zone' ? openZone(item.id) : open(item.tab, item.id)}/>}
  />;
}

export function DeviceList<T extends Reading>({entries, focus, flag, search, empty, renderItem, override, overridesOnly, header}: {
  entries: T[];
  focus?: string;
  flag: (entry: T) => Flag | undefined;
  search: string;
  empty: string;
  renderItem: ListRenderItem<T>;
  override?: (entry: T) => boolean;
  overridesOnly?: boolean;
  header?: React.ReactNode;
}) {
  const [filter, setFilter] = useState<'all' | 'flagged' | 'overrides'>(overridesOnly ? 'overrides' : 'all');
  const [term, setTerm] = useState('');
  // Pin a tapped Home issue, then keep the original order within each group.
  const visible = useMemo(() => {
    const match = term.trim() ? matchWords(term) : undefined;
    const flagged: T[] = [], normal: T[] = [];
    let target: T | undefined;
    for (const entry of entries) {
      const attention = flag(entry);
      if (filter === 'flagged' && !attention) continue;
      if (filter === 'overrides' && !override?.(entry)) continue;
      if (match && !matches(entry, match, attention)) continue;
      if (entry.id === focus) target = entry;
      else (attention ? flagged : normal).push(entry);
    }
    return target ? [target, ...flagged, ...normal] : flagged.concat(normal);
  }, [entries, flag, focus, filter, override, term]);
  return <FlatList
    data={visible}
    keyExtractor={entry => entry.id}
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View>
      {header}
      {(entries.length >= 5 || !!term) && <SearchField label={search}
        placeholder={override ? 'Name, ID, entity, zone or issue' : 'Name, ID or issue'} value={term} onChange={setTerm}/>}
      {(entries.length > 0 || !!term || filter !== 'all') && <View style={styles.row}>
        <Button title={filter === 'flagged' ? 'Show all' : 'Show flagged only'} selected={filter === 'flagged'}
          tone="quiet" onPress={() => setFilter(filter === 'flagged' ? 'all' : 'flagged')}/>
        {override && <Button title={filter === 'overrides' ? 'Show all' : 'Show overrides only'} selected={filter === 'overrides'}
          tone="quiet" onPress={() => setFilter(filter === 'overrides' ? 'all' : 'overrides')}/>}
      </View>}
      {(filter !== 'all' || !!term.trim()) && <Text style={styles.note} accessibilityLiveRegion="polite">
        {`${visible.length} of ${entries.length}`}{filter === 'flagged' ? ' · Flagged only' : filter === 'overrides' ? ' · Overrides only' : ''}
      </Text>}
    </View>}
    ListEmptyComponent={<Text style={styles.label}>
      {!entries.length ? empty : term.trim() ? 'No matching results.' : filter === 'overrides' ? 'No light overrides.' : 'No flagged items.'}
    </Text>}
    renderItem={renderItem}
  />;
}
