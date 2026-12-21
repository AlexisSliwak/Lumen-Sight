import {useState, type ReactNode} from 'react';
import {Box, Text, useInput, useWindowSize} from 'ink';
import type {HomeSummary, RuntimeSnapshot} from '../shared/contracts.js';
import type {HomeLiveConnectionState} from './services/home-live-stream.js';
import {updateStatusText} from './services/diagnostics.js';
import type {UpdateState} from './services/update-service.js';
import type {DashboardItem} from './dashboard.js';

function palette(plain: boolean) {
  const ink = (color: string, bold = false) => plain ? {} : {color, bold};
  return {
    title: plain ? {} : {bold: true},
    accent: ink('#ffb657', true),
    muted: ink('#a3aab5'),
    line: ink('#4a505d'),
    good: ink('#74dcb4'),
    warning: ink('#ffb657'),
    danger: ink('#ff8980', true),
    highlight: plain ? {} : {color: '#181411', backgroundColor: '#ffb657', bold: true},
    key: plain ? {} : {color: '#ffcb87', backgroundColor: '#34291e', bold: true},
  };
}
type Palette = ReturnType<typeof palette>;
type Shortcut = readonly [key: string, action: string];

interface ScreenProps {
  readonly noColor: boolean;
  readonly notice: string;
  readonly busy: boolean;
}

// The console may be resized while the snapshot is live. Give the data the
// remaining height after reserving complete lines for the prompt and keys.
function useLayout({noColor}: ScreenProps) {
  const {columns, rows} = useWindowSize();
  // Some non-interactive streams report a one-line pseudo-terminal.
  return {p: palette(noColor), width: Math.max(1, columns - 2), rows: rows > 1 ? rows - 1 : 23};
}
type Layout = ReturnType<typeof useLayout>;

function Cell({width, children}: {width?: number; children: ReactNode}) {
  return (
    <Box {...(width === undefined ? {flexGrow: 1, flexBasis: 0} : {width})}>
      <Text wrap="truncate-end">{children}</Text>
    </Box>
  );
}

function Heading({layout, title, right}: {
  layout: Layout;
  title: string;
  right: ReactNode;
}) {
  const {p, width} = layout;
  return (
    <Box flexDirection={width < 68 ? 'column' : 'row'}>
      <Box flexGrow={1}>
        <Text {...p.accent}>✳ LumenSight</Text>
        <Text {...p.line}>  /  </Text>
        <Cell><Text {...p.title}>{title}</Text></Cell>
      </Box>
      {right}
    </Box>
  );
}

function Rule({p, label, count}: {p: Palette; label?: string; count?: number}) {
  return (
    <Box>
      {label ? (
        <Text {...p.title}>{label}<Text {...p.accent}>{count === undefined ? '' : '  ' + count}</Text>{'  '}</Text>
      ) : null}
      <Box
        flexGrow={1}
        height={1}
        borderStyle="single"
        borderLeft={false}
        borderBottom={false}
        borderRight={false}
        {...(p.line.color ? {borderColor: p.line.color} : {})}
      />
    </Box>
  );
}

function shortcuts(width: number, keys: Shortcut[]) {
  const lines: Shortcut[][] = [[]];
  let space = width;
  for (const pair of keys) {
    const size = pair[0].length + pair[1].length + 3;
    if (space !== width && size > space) {
      lines.push([]);
      space = width;
    }
    lines.at(-1)!.push(pair);
    space -= size + 3;
  }
  return lines;
}

function Footer({layout, lines, notice}: {
  layout: Layout;
  lines: Shortcut[][];
  notice: string;
}) {
  const {p, width} = layout;
  // Align shortcuts for the same column across the two keyboard rows.
  const columns = lines[0]?.map((_, i) => Math.max(...lines.map((line) =>
    (line[i]?.[0].length ?? 0) + (line[i]?.[1].length ?? 0) + 3,
  ))) ?? [];
  const align = lines.length === 2 && lines[1]?.length === columns.length &&
    columns.reduce((sum, size) => sum + size + 3, -3) <= width;
  return (
    <Box flexDirection="column">
      <Rule p={p} />
      {notice ? <Text {...p.warning}>{notice}</Text> : null}
      {lines.map((line) => (
        <Box key={line[0]?.[0]} gap={3} justifyContent={width >= 72 && line.length >= 4 ? 'space-between' : 'flex-start'}>
          {line.map(([key, label], i) => (
            <Box key={key} {...(align ? {width: columns[i]!} : {})}>
              <Text><Text {...p.key}> {key} </Text> {label}</Text>
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  );
}

export function Homes(props: ScreenProps & {
  readonly homes: readonly HomeSummary[];
  readonly selected: number;
  readonly version: string;
}) {
  const {homes, selected, notice, version} = props;
  const layout = useLayout(props);
  const {width, rows, p} = layout;
  const lines = shortcuts(width, [['↑↓', 'Select'], ['Enter', 'Open home'], ['T', 'Tools'], ['Q', 'Exit']]);
  const capacity = Math.max(1, rows - lines.length - 8);
  const start = Math.max(0, selected - capacity + 1);
  const roomy = rows >= 19 && homes.length * 2 <= capacity;
  const wide = width >= 68;
  const details = width >= 80;
  return (
    <Box flexDirection="column" paddingX={1}>
      <Heading layout={layout} title="Homes" right={<Text {...p.muted}>v{version}</Text>} />
      <Text {...p.muted}>{notice}</Text>
      <Box marginTop={1} flexDirection="column">
        <Rule p={p} label="Managed homes" count={homes.length} />
        {homes.length > 0 && (
          <Box>
            <Cell><Text {...p.muted}>  Property</Text></Cell>
            <Cell width={12}><Text {...p.muted}>Mode</Text></Cell>
            {wide && <Cell width={16}><Text {...p.muted}>Edge</Text></Cell>}
            {wide && <Cell width={12}><Text {...p.muted}>Access</Text></Cell>}
            {details && <Cell width={10}><Text {...p.muted}>World</Text></Cell>}
          </Box>
        )}
        {homes.slice(start, start + capacity).map((home, i) => {
          const current = selected === start + i;
          const online = home.edgeOnline;
          return (
            <Box key={home.id} marginTop={roomy ? 1 : 0}>
              <Cell><Text {...(current ? p.highlight : p.title)}>{current ? '› ' : '  '}{home.name} </Text></Cell>
              <Cell width={12}><Text {...(home.lifecycle === 'active' ? p.good : p.warning)}>{home.lifecycle}</Text></Cell>
              {wide && <Cell width={16}><Text {...(online ? p.good : p.muted)}>{online === undefined ? '—' : online ? '● online' : '○ offline'}</Text></Cell>}
              {wide && <Cell width={12}>{home.role}</Cell>}
              {details && <Cell width={10}>r{home.worldRevision}</Cell>}
            </Box>
          );
        })}
        {homes.length > capacity && <Text {...p.muted}>{selected + 1} of {homes.length}</Text>}
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Footer layout={layout} lines={lines} notice="" />
      </Box>
    </Box>
  );
}

export function Tools(props: ScreenProps & {
  readonly version: string;
  readonly returning: boolean;
  readonly guide: {readonly running: boolean; readonly url?: string};
  readonly items: readonly DashboardItem[];
  readonly selected: number;
  readonly update: UpdateState;
  readonly confirmVersion: string | undefined;
}) {
  const {notice, version, guide, update, confirmVersion, items, selected} = props;
  const layout = useLayout(props);
  const {p, width, rows} = layout;
  const wide = width >= 80;
  const available = update.status === 'available';
  const keys: Shortcut[] = [['↑↓', 'Navigate'], ['Enter', 'Select']];
  if (props.returning) keys.push(['Esc', 'Back']);
  keys.push(['Q', 'Exit']);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Heading layout={layout} title="Tools" right={<Text {...p.muted}>v{version}</Text>} />
      {guide.running && <Text {...p.good}>● Guide running{guide.url ? ' · ' + guide.url : ''}</Text>}
      {update.status !== 'current' &&
        <Text {...(available ? p.accent : p.muted)}>{available ? 'Update available · v' + update.version : updateStatusText(update)}</Text>}
      {confirmVersion ? (
        <Box marginTop={1} flexDirection="column">
          <Text {...p.accent}>Install v{confirmVersion}?</Text>
          <Text>The verified installer is staged locally. Your OS will ask for permission.</Text>
          <Footer layout={layout} lines={shortcuts(width, [['Y / Enter', 'Confirm'], ['N / Esc', 'Cancel']])} notice="" />
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          <Rule p={p} label="Local tools" />
          {items.map((item, index) => {
            const focused = index === selected && !item.disabled;
            const updateRow = item.id === 'update';
            const showDescription = wide && (!updateRow || update.status === 'current');
            return (
              <Box key={item.id} marginTop={rows >= 20 ? 1 : 0}>
                <Cell {...(showDescription ? {width: 26} : {})}>
                  <Text {...(focused ? p.highlight : item.disabled ? p.muted : p.title)}>
                    {focused ? '› ' : '  '}{item.label}{!wide && updateRow && update.status === 'current' ? '  ' + item.description : ''}
                  </Text>
                </Cell>
                {showDescription && <Cell><Text {...(focused ? p.accent : p.muted)}>{item.description}</Text></Cell>}
              </Box>
            );
          })}
          {!wide && items[selected]?.id !== 'update' && <Text {...p.muted}>{items[selected]?.description}</Text>}
          <Box marginTop={1} flexDirection="column">
            <Footer layout={layout} lines={shortcuts(width, keys)} notice={notice} />
          </Box>
        </Box>
      )}
    </Box>
  );
}

type Camera = RuntimeSnapshot['cameras'][number];
type Occupancy = RuntimeSnapshot['occupancy'][number];
type Light = RuntimeSnapshot['lights'][number];

function lightCheck(light: Light) {
  if (!light.connected) return 'disconnected';
  if (light.reportedState === 'unavailable' || light.reportedState === 'unknown') return 'no reading';
  return (light.reportedState === 'on') === light.desiredOn ? '' : 'mismatch';
}

function reviewed<T>(records: readonly T[], check: (item: T) => boolean, onlyIssues: boolean) {
  const issues = records.filter(check);
  const items = onlyIssues ? issues : [...issues, ...records.filter((item) => !check(item))];
  return {items, count: issues.length};
}

function label(p: Palette, name: string, flag: boolean) {
  return (
    <Cell>
      <Text {...(flag ? p.accent : p.muted)}>{flag ? '! ' : '  '}</Text>{name}
    </Cell>
  );
}

function cameras(layout: Layout, items: Camera[]) {
  const {p, width} = layout;
  const compact = width < 43;
  const calibration = compact ? 6 : 13;
  return [
    <Rule p={p} label="Cameras" count={items.length} />,
    <Box>
      <Cell><Text {...p.muted}>  Camera</Text></Cell>
      <Cell width={13}><Text {...p.muted}>Feed</Text></Cell>
      <Cell width={calibration}><Text {...p.muted}>{compact ? 'Cal.' : 'Calibration'}</Text></Cell>
    </Box>,
    ...items.map((camera) => (
      <Box>
        {label(p, camera.name, camera.state !== 'online' || !camera.calibrated)}
        <Cell width={13}><Text {...(camera.state === 'online' ? p.good : p.danger)}>{camera.state.replace('_', ' ')}</Text></Cell>
        <Cell width={calibration}><Text {...(camera.calibrated ? p.muted : p.warning)}>
          {camera.calibrated ? 'ready' : 'needed'}
        </Text></Cell>
      </Box>
    )),
  ];
}

function occupancy(layout: Layout, items: Occupancy[]) {
  const {p} = layout;
  return [
    <Rule p={p} label="Occupancy" count={items.length} />,
    <Box>
      <Cell><Text {...p.muted}>  Section</Text></Cell>
      <Cell width={9}><Text {...p.muted}>People</Text></Cell>
      <Cell width={12}><Text {...p.muted}>Confidence</Text></Cell>
    </Box>,
    ...items.map((room) => (
      <Box>
        {label(p, room.name, room.confidence === 'uncertain')}
        <Cell width={9}><Text {...(room.count ? p.title : p.muted)}>{room.count}</Text></Cell>
        <Cell width={12}><Text {...(room.confidence === 'confirmed' ? p.good : p.warning)}>{room.confidence}</Text></Cell>
      </Box>
    )),
  ];
}

function lights({p, width}: Layout, items: Light[]) {
  const wide = width >= 76;
  const compact = width < 60;
  if (width < 52) {
    return [
      <Rule p={p} label="Lights" count={items.length} />,
      <Box>
        <Cell><Text {...p.muted}>  Fixture</Text></Cell>
        <Cell width={18}><Text {...p.muted}>Actual → desired</Text></Cell>
      </Box>,
      ...items.map((light) => (
        <Box>
          {label(p, light.displayName, !!lightCheck(light))}
          <Cell width={18}>{light.reportedState} → {light.desiredOn ? 'on' : 'off'}</Cell>
        </Box>
      )),
    ];
  }
  const actual = wide ? 15 : 12;
  const desired = compact ? 8 : 13;
  const mode = compact ? 11 : 19;
  const reading = (state: string) => (
    <Text {...(state === 'on' ? p.accent : state === 'off' ? p.muted : p.danger)}>
      {wide ? (state === 'on' ? '● ' : '○ ') : ''}{state}
    </Text>
  );
  return [
    <Rule p={p} label="Lights" count={items.length} />,
    <Box>
      <Cell><Text {...p.muted}>  Fixture</Text></Cell>
      <Cell width={actual}><Text {...p.muted}>Actual</Text></Cell>
      <Cell width={desired}><Text {...p.muted}>Desired</Text></Cell>
      <Cell width={mode}><Text {...p.muted}>Mode</Text></Cell>
      {wide && <Cell width={14}><Text {...p.muted}>Check</Text></Cell>}
    </Box>,
    ...items.map((light) => {
      const check = lightCheck(light);
      const override = light.overrideMode.replaceAll('_', ' ');
      return (
        <Box>
          {label(p, light.displayName, !!check)}
          <Cell width={actual}>{reading(light.reportedState)}</Cell>
          <Cell width={desired}>{reading(light.desiredOn ? 'on' : 'off')}</Cell>
          <Cell width={mode}>{compact && override === 'external override' ? 'external' : override}</Cell>
          {wide && <Cell width={14}><Text {...(check ? p.warning : p.muted)}>{check || '—'}</Text></Cell>}
        </Box>
      );
    }),
  ];
}

function monitorRows(layout: Layout, snapshot: RuntimeSnapshot, filtered: boolean) {
  const feeds = reviewed(snapshot.cameras, (item) => item.state !== 'online' || !item.calibrated, filtered);
  const rooms = reviewed(snapshot.occupancy, (item) => item.confidence === 'uncertain', filtered);
  const fixtures = reviewed(snapshot.lights, (item) => !!lightCheck(item), filtered);
  const count = feeds.count + rooms.count + fixtures.count;
  const rows: ReactNode[] = [];
  const split = layout.width >= 90;
  const half = Math.floor((layout.width - 4) / 2);
  const left = feeds.items.length ? cameras({...layout, width: split ? half : layout.width}, feeds.items) : [];
  const right = rooms.items.length ? occupancy(layout, rooms.items) : [];
  if (split && left.length && right.length) {
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      rows.push(
        <Box gap={4}>
          <Box width={half} flexDirection="column">{left[i]}</Box>
          <Box width={half} flexDirection="column">{right[i]}</Box>
        </Box>,
      );
    }
  } else {
    rows.push(...left);
    if (left.length && right.length) rows.push(null);
    rows.push(...right);
  }
  if (fixtures.items.length) {
    if (rows.length) rows.push(null);
    rows.push(...lights(layout, fixtures.items));
  }
  if (!rows.length) {
    rows.push(<Text {...layout.p.muted}>{filtered
      ? 'No flagged cameras, sections, or lights.'
      : 'No data yet. Pair an edge and add cameras, sections, or lights.'}</Text>);
  }
  return {rows, count};
}

const automation = {
  active: 'Physical commands enabled',
  shadow: 'Decisions only · Physical commands off',
  draft: 'Setup in progress · Physical commands off',
  degraded: 'Check the edge before operating',
};

export function Monitor(props: ScreenProps & {
  readonly snapshot: RuntimeSnapshot;
  readonly live: HomeLiveConnectionState;
  readonly prompt: string | undefined;
}) {
  const {snapshot, live, busy, prompt, notice} = props;
  const confirming = !!prompt;
  const {home, edge, lifecycle} = snapshot;
  const layout = useLayout(props);
  const {p, width, rows} = layout;
  const [filtered, setFiltered] = useState(false);
  const [offset, setOffset] = useState(0);
  const data = monitorRows(layout, snapshot, filtered);
  const actions: Shortcut[] = [];
  if (home.role !== 'viewer') actions.push(['C', 'Cameras'], ['L', 'Lights'], ['O', 'Reconcile']);
  if (home.role === 'owner') {
    actions.push(['M', 'Pair phone'], ['A', lifecycle === 'active' ? 'Stop automation' : lifecycle === 'shadow' ? 'Activate' : 'Enter shadow']);
  }
  const lines = confirming ? shortcuts(width, [['Y / Enter', 'Confirm'], ['N / Esc', 'Cancel']]) : [
    ...(actions.length ? shortcuts(width, actions) : []),
    ...shortcuts(width, [['E', 'Editor'], ['R', 'Refresh'], ['S', 'Homes'], ['T', 'Tools'], ['Q', 'Exit']]),
  ];
  const status = prompt ?? (busy ? 'Working…' : notice);
  const extra = status ? Math.ceil(status.length / width) : 0;
  const gap = rows > 20 ? 1 : 0;
  const capacity = Math.max(2, rows - 4 - (width < 68 ? 1 : 0) - gap * 2 - lines.length - extra);
  const maxOffset = Math.max(0, data.rows.length - capacity);
  const start = Math.min(maxOffset, offset);
  const visible = data.rows.slice(start, start + capacity);
  // A page can spend two lines on pinned headings. Overlap by those lines
  // so paging in either direction cannot skip fixtures at a boundary.
  const pageStep = capacity >= 4 ? capacity - 2 : capacity;
  // A blank row separates tables. Keep the current title and column names
  // in place when the top of a long table has scrolled past the viewport.
  if (start > 0 && capacity >= 4 && !visible.slice(0, 3).includes(null)) {
    const table = data.rows.lastIndexOf(null, start - 1) + 1;
    if (table < start) visible.splice(0, 2, ...data.rows.slice(table, table + 2));
  }
  useInput((input, key) => {
    if (input.toLowerCase() === 'f') {
      setFiltered(!filtered);
      setOffset(0);
    } else if (key.upArrow || key.pageUp || key.home) {
      setOffset(key.home ? 0 : Math.max(start - (key.pageUp ? pageStep : 1), 0));
    } else if (key.downArrow || key.pageDown || key.end) {
      setOffset(key.end ? maxOffset : Math.min(start + (key.pageDown ? pageStep : 1), maxOffset));
    }
  }, {isActive: !confirming && !busy});
  return (
    <Box flexDirection="column" paddingX={1}>
      <Heading layout={layout} title={home.name} right={
        <Text>
          <Text {...(lifecycle === 'active' ? p.good : p.key)}> {lifecycle.toUpperCase()} </Text>
          <Text {...(edge.state === 'online' ? p.good : p.warning)}>   ● edge {edge.state}</Text>
          <Text {...(live === 'live' ? p.good : p.warning)}>   ● {live}</Text>
        </Text>
      } />
      <Box>
        <Cell><Text {...p.muted}>{automation[lifecycle]}</Text></Cell>
        {width >= 80 && <Text {...p.muted}>World {snapshot.worldRevision}   Config {snapshot.configRevision}   Event {snapshot.eventSequence}</Text>}
      </Box>
      <Box marginY={gap} flexDirection="column">
        {visible.map((row, index) => (
          <Box key={start + index} height={1} flexDirection="column">{row}</Box>
        ))}
      </Box>
      <Box justifyContent="space-between">
        <Text>
          <Text {...(data.count ? p.accent : p.muted)}>{data.count ? '! ' + data.count + ' to review' : 'No flags'}</Text>
          {!confirming && <Text>    <Text {...p.key}> F </Text> {filtered ? 'Show all' : 'Issues only'}</Text>}
        </Text>
        {maxOffset > 0 && <Text {...p.muted}>↑↓ {start + 1}–{Math.min(start + capacity, data.rows.length)}/{data.rows.length}</Text>}
      </Box>
      <Footer layout={layout} lines={lines} notice={status} />
    </Box>
  );
}
