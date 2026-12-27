import {Fragment, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useApp, useInput, usePaste, useWindowSize, type Key, type WindowSize} from 'ink';
import type {HomeSummary, RuntimeSnapshot, SectionOccupancy} from '../shared/contracts.js';
import {liveGroups} from '../shared/live-status.js';
import {ControlPlaneError, isAccessLoss, type ManagedHomeClient} from './services/control-plane.js';
import type {DoctorReport} from './services/diagnostics.js';
import type {HomeLiveConnectionState} from './services/home-live-stream.js';
import {updateStatusText} from './services/diagnostics.js';
import type {ApplicationProcesses} from './services/processes.js';
import {UnreadableSessionError} from './services/session-store.js';
import {UpdatePoller} from './services/update-poller.js';
import {updateIdentity, type UpdateService, type UpdateState} from './services/update-service.js';

interface DashboardItem {
  readonly id:
    | 'editor'
    | 'guide'
    | 'stop-guide'
    | 'diagnostics'
    | 'update'
    | 'exit';
  readonly label: string;
  readonly description: string;
  readonly disabled: boolean;
}

type DashboardControl = Pick<ManagedHomeClient,
  | 'endpoint' | 'authenticated' | 'listHomes' | 'selectHome' | 'homeStatus'
  | 'streamHome' | 'setHomeLifecycle' | 'clearOccupancy' | 'discoverCameras'
  | 'lightCandidates' | 'createMobilePairing'
>;

export interface DashboardProps {
  readonly version: string;
  readonly updates: UpdateService;
  readonly processes: ApplicationProcesses;
  readonly diagnostics: () => Promise<DoctorReport>;
  readonly control?: DashboardControl;
  readonly noColor?: boolean;
  readonly pollIntervalMilliseconds?: number;
}

function nextEnabled(
  items: readonly DashboardItem[],
  current: number,
  direction: -1 | 1,
): number {
  let candidate = current;
  for (let count = 0; count < items.length; count += 1) {
    candidate = (candidate + direction + items.length) % items.length;
    if (items[candidate]?.disabled === false) return candidate;
  }
  return current;
}

function diagnosticsSummary(report: DoctorReport): string {
  const missing = [
    !report.editor.ready ? 'native editor' : undefined,
    !report.guide.ready ? 'guide' : undefined,
    !report.node.supported ? 'Node 24 runtime' : undefined,
  ].filter(Boolean);
  return missing.length === 0
    ? 'Diagnostics passed. Installed payloads and runtime are ready.'
    : `Needs attention: ${missing.join(', ')}. Run \`lumen doctor\` for paths.`;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function navigate(key: Key, index: number, length: number, size: number) {
  if (!length) return;
  if (key.home) return 0;
  if (key.end) return length - 1;
  if (key.pageUp) return Math.max(0, index - size);
  if (key.pageDown) return Math.min(length - 1, index + size);
  if (key.upArrow) return (index + length - 1) % length;
  if (key.downArrow) return (index + 1) % length;
  return;
}

// A bounded page keeps the selection and keyboard hints on screen together.
function pageStart(index: number, size: number, length: number) {
  return Math.max(0, Math.min(index - Math.floor(size / 2), length - size));
}

function shortcut(input: string, key: Key) {
  if (key.ctrl || key.meta || key.super || key.hyper || key.eventType === 'release') return;
  return input.toLowerCase();
}

function useSearch(active: boolean) {
  const [search, setSearch] = useState<string>();

  function append(text: string) {
    if (search === undefined) return;
    const printable = text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '');
    setSearch(value => value === undefined ? value : (value + printable).slice(0, 128));
  }

  // Pasting an ID must never dispatch a sequence of single-key commands.
  usePaste(append, {isActive: active});
  function editSearch(input: string, key: Key) {
    if (key.escape) setSearch(undefined);
    else if (key.backspace || key.delete) setSearch(Array.from(search ?? '').slice(0, -1).join(''));
    else if (input) append(input);
  }
  return {search, setSearch, editSearch};
}

export function Dashboard({
  version,
  updates,
  processes,
  diagnostics,
  control,
  noColor = false,
  pollIntervalMilliseconds = 60_000,
}: DashboardProps) {
  const {exit} = useApp();
  const [updateState, setUpdateState] = useState<UpdateState>({
    status: 'checking',
  });
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState(control ? '' : 'Local computation · Self-hosted');
  const [guideStatus, setGuideStatus] = useState<{
    readonly running: boolean;
    readonly url?: string;
  }>(() => ({
    running: processes.guide.running,
    ...(processes.guide.url ? {url: processes.guide.url} : {}),
  }));
  const [confirming, setConfirming] = useState(false);
  const [pendingVersion, setPendingVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const terminal = useWindowSize();
  const [screen, setScreen] = useState<'tools' | 'homes' | RuntimeSnapshot>(
    control ? 'homes' : 'tools',
  );
  const [homes, setHomes] = useState<readonly HomeSummary[]>();
  const [loadingHomes, setLoadingHomes] = useState(Boolean(control));
  const [homesWarning, setHomesWarning] = useState('');
  const [homeId, setHomeId] = useState<string>();
  const {search, setSearch, editSearch} = useSearch(typeof screen === 'string');
  const matches = useMemo(() => {
    const query = search?.trim().toLowerCase();
    if (!homes || !query) return homes ?? [];
    return homes.filter(home => [home.name, home.id, home.role, home.lifecycle]
      .some(field => field.toLowerCase().includes(query)));
  }, [homes, search]);
  const homeIndex = Math.max(0, matches.findIndex(home => home.id === homeId));
  const homePageSize = Math.max(1, terminal.rows - 9);
  const mounted = useRef(true);
  const poller = useRef<UpdatePoller | undefined>(undefined);
  const confirmation = useRef<((confirmed: boolean) => void) | undefined>(
    undefined,
  );

  const items = useMemo<readonly DashboardItem[]>(() => {
    const updateAvailable = updateState.status === 'available';
    const menu: DashboardItem[] = [
      {
        id: 'editor',
        label: 'Open Home Model',
        description: 'Launch the installed native spatial editor.',
        disabled: busy,
      },
      {
        id: 'guide',
        label: 'Guide',
        description: guideStatus.running
          ? 'Reopen the local operator guide in your browser.'
          : 'Serve the packaged guide on 127.0.0.1.',
        disabled: busy,
      },
      ...(guideStatus.running
        ? [
            {
              id: 'stop-guide' as const,
              label: 'Stop Guide',
              description: 'Stop the local guide site.',
              disabled: busy,
            },
          ]
        : []),
      {
        id: 'diagnostics',
        label: 'Diagnostics',
        description: 'Inspect the installed payload and update source.',
        disabled: busy,
      },
      {
        id: 'update',
        label: updateAvailable
          ? `Update to v${updateState.version}`
          : 'Update',
        description: updateStatusText(updateState),
        disabled: busy || !updateAvailable,
      },
      {
        id: 'exit',
        label: 'Exit',
        description: 'Close Lumen and stop processes it opened.',
        disabled: busy,
      },
    ];
    return menu;
  }, [busy, guideStatus.running, updateState]);

  useEffect(() => {
    mounted.current = true;
    const activePoller = new UpdatePoller({
      updates,
      onState: (state) => {
        if (mounted.current) setUpdateState(state);
      },
      intervalMilliseconds: pollIntervalMilliseconds,
    });
    poller.current = activePoller;
    activePoller.start();
    return () => {
      mounted.current = false;
      confirmation.current?.(false);
      confirmation.current = undefined;
      activePoller.stop();
      if (poller.current === activePoller) poller.current = undefined;
    };
  }, [pollIntervalMilliseconds, updates]);

  const disconnect = useCallback((reason: string) => {
    setScreen('tools');
    setHomes(undefined);
    setHomeId(undefined);
    setHomesWarning('');
    setSearch(undefined);
    setBusy(false);
    setNotice(reason);
  }, [setSearch]);

  useEffect(() => {
    if (!control || !loadingHomes) return;
    let active = true;
    async function load(client: DashboardControl) {
      try {
        const signedIn = await client.authenticated();
        if (!active) return;
        if (!signedIn) {
          disconnect('Sign in with `lumen login` to manage connected homes.');
          return;
        }
        const available = await client.listHomes();
        if (!active) return;
        setHomeId(id => available.some(item => item.id === id) ? id : available[0]?.id);
        setHomes(available);
        setHomesWarning('');
      } catch (error) {
        if (!active) return;
        if (isAccessLoss(error) || !homes) disconnect(message(error));
        else setHomesWarning(`Last known homes · Refresh failed · ${message(error)}`);
      } finally {
        if (active) setLoadingHomes(false);
      }
    }
    void load(control);
    return () => { active = false; };
  }, [control, loadingHomes, homes, disconnect]);

  async function openHome(client: DashboardControl, home: HomeSummary) {
    setBusy(true);
    setHomeId(home.id);
    setNotice(`Loading ${home.name}…`);
    let selected = false;
    try {
      await client.selectHome(home.id);
      if (!mounted.current) return;
      selected = true;
      const runtime = await client.homeStatus(home.id);
      if (!mounted.current) return;
      setSearch(undefined);
      setScreen(runtime);
      setNotice('');
    } catch (error) {
      if (!mounted.current) return;
      // Selecting a home is itself a Viewer read, unlike a management command.
      const denied = error instanceof ControlPlaneError &&
        ((error.statusCode === 403 && error.code === 'forbidden') ||
          (error.statusCode === 404 && error.code === 'home_not_found'));
      if (denied || isAccessLoss(error)) {
        disconnect(error.message);
      } else {
        const outcome = selected ? 'Home selected. Unable to load status' : 'Unable to select home';
        setNotice(`${outcome} · ${message(error)}`);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  useEffect(() => {
    poller.current?.setPaused(
      busy ||
        updateState.status === 'staging' ||
        updateState.status === 'installing',
    );
  }, [busy, updateState.status]);

  useEffect(() => {
    if (items[selected]?.disabled) {
      setSelected(nextEnabled(items, selected, 1));
    }
  }, [items, selected]);

  const runAction = async (item: DashboardItem) => {
    setBusy(true);
    try {
      if (item.id === 'editor') {
        setNotice('Opening the native home model editor…');
        await processes.launchEditor();
        setNotice('Home model opened in the native editor.');
      } else if (item.id === 'guide') {
        const url = await processes.guide.start(true);
        setGuideStatus({running: true, url});
        setNotice('Guide opened in your browser.');
      } else if (item.id === 'stop-guide') {
        await processes.guide.stop();
        setGuideStatus({running: false});
        setNotice('Guide stopped.');
      } else if (item.id === 'diagnostics') {
        setNotice(diagnosticsSummary(await diagnostics()));
      } else if (item.id === 'exit') {
        await processes.stopAll();
        exit();
      }
    } catch (error) {
      setNotice(
        `Unable to complete action · ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      if (mounted.current && item.id !== 'exit') setBusy(false);
    }
  };

  const installUpdate = async (version: string) => {
    if (updateState.status !== 'available') return;
    setPendingVersion(version);
    setBusy(true);
    const result = await updates.install({
      reviewed: updateIdentity(updateState.candidate),
      confirm: () =>
        new Promise<boolean>((resolve) => {
          confirmation.current = resolve;
          if (mounted.current) {
            setConfirming(true);
            setNotice(
              `Verified installer for v${version} is staged and ready.`,
            );
          }
        }),
      onState: (state) => {
        if (mounted.current) setUpdateState(state);
      },
      beforeHandoff: async () => {
        await processes.stopAll();
        exit();
      },
    });
    if (!mounted.current) return;
    setUpdateState(result);
    setBusy(false);
    if (result.status === 'available') {
      setNotice('Update cancelled. The verified installer remains staged.');
    } else {
      setNotice(updateStatusText(result));
    }
  };

  useInput((input, key) => {
    const command = shortcut(input, key);
    if (command === undefined || typeof screen !== 'string') return;
    if (screen === 'homes') {
      if (busy) return;
      const next = navigate(key, homeIndex, matches.length, homePageSize);
      if (next !== undefined) {
        setHomeId(matches[next]?.id);
      } else if (key.return && !loadingHomes && control) {
        const home = matches[homeIndex];
        if (home) void openHome(control, home);
      } else if (search !== undefined) {
        editSearch(input, key);
      } else if (command === '/' && homes?.length) {
        setSearch('');
      } else if (command === 't') {
        setLoadingHomes(false);
        setScreen('tools');
        setNotice('Local computation · Self-hosted');
      } else if (command === 'r' && !loadingHomes) {
        setNotice('');
        setLoadingHomes(true);
      } else if (command === 'q' || key.escape) {
        void processes.stopAll().finally(() => exit());
      }
      return;
    }
    if (confirming) {
      if (command === 'y' || key.return) {
        const resolve = confirmation.current;
        confirmation.current = undefined;
        setConfirming(false);
        resolve?.(true);
      } else if (
        command === 'n' ||
        key.escape ||
        command === 'q'
      ) {
        const resolve = confirmation.current;
        confirmation.current = undefined;
        setConfirming(false);
        resolve?.(false);
      }
      return;
    }
    if (busy) return;
    if (command === 'h' && control) {
      setScreen('homes');
      setNotice('');
      if (!homes) setLoadingHomes(true);
    } else if (key.upArrow) {
      setSelected((value) => nextEnabled(items, value, -1));
    } else if (key.downArrow) {
      setSelected((value) => nextEnabled(items, value, 1));
    } else if (key.return) {
      const item = items[selected];
      if (!item) return;
      if (item.id === 'update' && !item.disabled) {
        if (updateState.status === 'available') {
          void installUpdate(updateState.version);
        }
      } else if (!item.disabled) {
        void runAction(item);
      }
    } else if (command === 'q' || key.escape) {
      void processes.stopAll().finally(() => exit());
    }
  }, {isActive: typeof screen === 'string'});

  const accent = noColor ? undefined : '#d79969';
  const muted = noColor ? undefined : 'gray';
  const available = updateState.status === 'available';

  if (screen === 'homes') {
    const start = pageStart(homeIndex, homePageSize, matches.length);
    const selectedHome = matches[homeIndex];
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text {...(accent ? {color: accent} : {})} bold={!noColor}>
          ◆ Lumen · Homes ({search !== undefined ? `${matches.length} of ` : ''}{homes?.length ?? '…'})
        </Text>
        {loadingHomes ? <Text>Loading homes…</Text> : null}
        {homesWarning ? <Text>{homesWarning}</Text> : null}
        {!loadingHomes && notice ? <Text>{notice}</Text> : null}
        {search !== undefined ? <Text wrap="truncate-start">Search homes /{search}▏</Text> : null}
        {homes?.length === 0 ? (
          <Text>No managed homes. Run `lumen homes create --name &lt;name&gt;`.</Text>
        ) : homes && !selectedHome ? <Text>No matching homes. Esc clears the search.</Text> : null}
        {matches.slice(start, start + homePageSize).map(home => {
          const focused = home === selectedHome;
          return (
            <Text key={home.id} wrap="truncate" bold={focused && !noColor}
              {...(focused && accent ? {color: accent} : {})}>
              {focused ? '› ' : '  '}{home.name} · {home.lifecycle} requested · {home.role}
              {home.edgeOnline === undefined ? '' : home.edgeOnline ? ' · edge online' : ' · edge offline'}
              {' · '}{home.id.length > 14 ? '…' + home.id.slice(-12) : home.id}
            </Text>
          );
        })}
        {selectedHome ? (
          <Text>
            {homeIndex + 1}/{matches.length} · {selectedHome.id} · Applied {selectedHome.appliedLifecycle ?? 'unconfirmed'}
          </Text>
        ) : null}
        <Box marginTop={1} flexDirection="column">
          {selectedHome ? (
            <Text dimColor={!noColor}>
              ↑/↓ select{matches.length > homePageSize ? ' · PgUp/PgDn · Home/End' : ''}
              {loadingHomes ? '' : ' · Enter open and select'}
            </Text>
          ) : null}
          <Text dimColor={!noColor}>
            {search !== undefined ? 'Esc clear search' :
              `${homes?.length ? '/ find · ' : ''}R refresh · T tools · Q exit`}
          </Text>
        </Box>
      </Box>
    );
  }

  if (typeof screen !== 'string' && control) {
    return (
      <LiveHome initial={screen} control={control} processes={processes} terminal={terminal}
        noColor={noColor} busy={busy} setBusy={setBusy} disconnect={disconnect}
        back={home => {
          setHomes(list => list?.map(item => item.id === home.id ? home : item));
          setScreen('homes');
        }}/>
    );
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box>
        <Text {...(accent ? {color: accent} : {})} bold={!noColor}>
          ◆ Lumen
        </Text>
        <Text dimColor={!noColor}> · LumenSight v{version}</Text>
      </Box>
      {guideStatus.running ? (
        <Text
          {...(!noColor ? {color: 'green'} : {})}
          bold={!noColor}
        >
          ● Guide running
          {guideStatus.url ? ` · ${guideStatus.url}` : ''}
        </Text>
      ) : null}
      <Text dimColor={!noColor}>{notice}</Text>
      <Box marginTop={1} marginBottom={1} flexDirection="column">
        {available ? (
          <Text {...(accent ? {color: accent} : {})} bold={!noColor}>
            Update available · v{updateState.version} is ready to install
          </Text>
        ) : (
          <Text {...(muted ? {color: muted} : {})}>
            {updateStatusText(updateState)}
          </Text>
        )}
      </Box>
      {confirming ? (
        <Box flexDirection="column">
          <Text bold={!noColor}>
            Install v{pendingVersion}?
          </Text>
          <Text>
            The verified installer is staged locally and will open with an OS
            permission prompt.
          </Text>
          <Text dimColor={!noColor}>Y / Enter confirm · N / Esc cancel</Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          {items.map((item, index) => {
            const focused = index === selected && !item.disabled;
            return (
              <Box key={item.id} flexDirection="column">
                <Text
                  {...(item.disabled && muted
                    ? {color: muted}
                    : focused && accent
                      ? {color: accent}
                      : {})}
                  bold={!noColor && focused}
                  dimColor={!noColor && item.disabled}
                >
                  {focused ? '› ' : '  '}
                  {item.label}
                  {item.id === 'update' &&
                  item.disabled &&
                  updateState.status === 'current'
                    ? `  ${item.description}`
                    : ''}
                </Text>
                {focused ? (
                  <Text dimColor={!noColor}>  {item.description}</Text>
                ) : null}
              </Box>
            );
          })}
          <Box marginTop={1}>
            <Text dimColor={!noColor}>
              ↑/↓ navigate · Enter select{control ? ' · H homes' : ''} · Q exit
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}

type Review = {snapshot: RuntimeSnapshot} & (
  | {kind: 'activation'}
  | {kind: 'occupancy'; section: SectionOccupancy}
);
type Command = Review | {kind: 'shadow'};

function reviewChange(review: Review, current: RuntimeSnapshot) {
  const before = review.snapshot;
  if (current.homeId !== before.homeId || current.home.id !== before.homeId ||
      current.edge.homeId !== before.homeId || current.home.name !== before.home.name ||
      current.home.householdId !== before.home.householdId || current.home.role !== before.home.role) {
    return 'Property or access changed. Review the available controls.';
  }
  if (current.worldRevision !== before.worldRevision) {
    return 'The property model changed. Review the current readings and try again.';
  }
  if (current.eventSequence < before.eventSequence || current.configRevision !== before.configRevision ||
      current.edge.id !== before.edge.id || current.lifecycleError !== before.lifecycleError ||
      current.edge.state !== before.edge.state || current.lifecycle !== before.lifecycle ||
      current.lifecycleStatus !== before.lifecycleStatus || current.appliedLifecycle !== before.appliedLifecycle ||
      current.appliedConfigRevision !== before.appliedConfigRevision) {
    return 'Property changed. Review the current configuration and try again.';
  }
  if (review.kind === 'occupancy') {
    const section = current.occupancy.find(item => item.sectionId === review.section.sectionId);
    if (!section || section.homeId !== before.homeId || section.confidence !== 'uncertain' ||
        section.count !== review.section.count || section.name !== review.section.name) {
      return 'Occupancy changed. Review the section again.';
    }
  }
  return;
}

function readingsFor(snapshot: RuntimeSnapshot) {
  const groups = liveGroups(snapshot, false);
  const lights = new Map(snapshot.lights.map(light => [light.id, light]));
  const sections = new Map(snapshot.occupancy.map(section => [section.sectionId, section]));
  const readings = groups.rows.flatMap(group => group.readings.map((reading, index) => {
    const {open, name, issue, values} = reading;
    const id = open?.target ?? snapshot.zones[index]?.id;
    const light = open?.key === 'lights' ? lights.get(open.target) : undefined;
    const section = open?.key === 'occupancy' ? sections.get(open.target) : undefined;
    const override = light !== undefined && light.overrideMode !== 'auto';
    const kind = group.columns[0];
    const detail = light
      ? `reported ${light.reportedState} · desired ${light.desiredOn ? 'on' : 'off'} · ${light.overrideMode.replaceAll('_', ' ')}`
      : section ? `${section.count} ${section.count === 1 ? 'person' : 'people'} · ${section.confidence}`
      : values.map((value, column) => `${group.columns[column + 1]} ${value}`).join(' · ');
    return {
      key: `${kind}:${id}`, section, issue, override,
      label: `${kind} · ${name} · ${detail}`,
      description: light
        ? `${id} · ${light.entityId} · ${light.managed ? 'managed' : 'unmanaged'}${override ? ' · Until Resume Auto' : ''}`
        : id,
    };
  }));
  return {
    readings, issues: groups.count,
    overrides: readings.filter(reading => reading.override).length,
  };
}

const roleRank = {viewer: 0, manager: 1, owner: 2};
type RoleUpdate = 'inherit' | 'restrict' | 'refresh';

function latest(current: RuntimeSnapshot, incoming: RuntimeSnapshot, update: RoleUpdate) {
  if (incoming.homeId !== current.homeId || incoming.home.id !== current.homeId ||
      incoming.edge.homeId !== current.homeId) return current;
  const older = incoming.eventSequence < current.eventSequence ||
      incoming.worldRevision < current.worldRevision ||
      incoming.configRevision < current.configRevision;
  const runtime = older ? current : incoming;
  const role = update === 'refresh' ||
    (update === 'restrict' && roleRank[incoming.home.role] < roleRank[current.home.role])
    ? incoming.home.role : current.home.role;
  return runtime.home.role === role ? runtime : {...runtime, home: {...runtime.home, role}};
}

interface LiveHomeProps {
  readonly initial: RuntimeSnapshot;
  readonly control: DashboardControl;
  readonly processes: ApplicationProcesses;
  readonly terminal: WindowSize;
  readonly noColor: boolean;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly disconnect: (reason: string) => void;
  readonly back: (home: HomeSummary) => void;
}

function LiveHome({initial, control, processes, terminal, noColor, busy, setBusy, disconnect, back}: LiveHomeProps) {
  const {exit} = useApp();
  const [snapshot, setSnapshot] = useState(initial);
  const [connection, setConnection] = useState<HomeLiveConnectionState>();
  const [warning, setWarning] = useState('');
  const [notice, setNotice] = useState('');
  const [review, setReview] = useState<Review>();
  const [filter, setFilter] = useState<'all' | 'issues' | 'overrides'>('all');
  const [selection, setSelection] = useState<string>();
  const {search, setSearch, editSearch} = useSearch(true);
  const active = useRef(true);
  // Input and live events can arrive before the busy state or new readings render.
  const phase = useRef<'idle' | 'checking' | 'working' | 'accepted'>('idle');
  const received = useRef(initial);
  const {home, homeId, edge} = snapshot;
  const owner = home.role === 'owner';
  const manage = owner || home.role === 'manager';
  const {readings, issues, overrides} = useMemo(() => readingsFor(snapshot), [snapshot]);
  const visible = useMemo(() => {
    const query = search?.trim().toLowerCase();
    if (filter === 'all' && !query) return readings;
    return readings.filter(row => {
      if (filter === 'issues' && !row.issue) return false;
      if (filter === 'overrides' && !row.override) return false;
      return !query || [row.label, row.issue, row.description].join(' ').toLowerCase().includes(query);
    });
  }, [filter, readings, search]);
  const index = Math.max(0, visible.findIndex(reading => reading.key === selection));
  const current = visible[index];
  const compact = terminal.columns < 78;
  const size = Math.max(1, terminal.rows - (compact ? 14 : 12) - (notice ? 1 : 0) - (warning ? 1 : 0));
  const start = pageStart(index, size, visible.length);

  const receive = useCallback((runtime: RuntimeSnapshot, update: RoleUpdate) => {
    if (!active.current) return;
    received.current = latest(received.current, runtime, update);
    setSnapshot(received.current);
  }, []);

  const accessLost = useCallback((error: ControlPlaneError) => {
    active.current = false;
    disconnect(phase.current === 'accepted'
      ? 'Command accepted. Access ended before status could be refreshed.' : error.message);
  }, [disconnect]);

  useEffect(() => {
    active.current = true;
    setConnection('connecting');
    let resyncing = false;
    let streamRole = initial.home.role;
    const stream = control.streamHome(initial.homeId, initial, {
      onSnapshot: runtime => {
        // Protobuf copies the subscription's role until a full HTTP resync.
        const inherited = !resyncing && runtime.home.role === streamRole;
        streamRole = runtime.home.role;
        receive(runtime, inherited ? 'inherit' : 'restrict');
      },
      onState: state => {
        if (!active.current) return;
        resyncing = state === 'resyncing';
        setConnection(state);
        if (state === 'live') setWarning('');
      },
      onError: error => {
        if (!active.current) return;
        if (isAccessLoss(error)) accessLost(error);
        else setWarning(error.message);
      },
    });
    return () => {
      active.current = false;
      stream.stop();
    };
  }, [control, initial, accessLost, receive]);

  async function refresh(pending?: Review) {
    const prior = received.current;
    const fresh = await control.homeStatus(homeId);
    const current = received.current;
    // A stream can miss a change or overtake this read with a downgrade.
    const changed = pending && (reviewChange(pending, fresh) ??
      (current !== prior ? reviewChange(pending, current) : undefined));
    receive(fresh, current.home.role === prior.home.role ? 'refresh' : 'restrict');
    return changed;
  }

  // A failed follow-up read does not undo an accepted command.
  async function run(action: string, operation: () => Promise<string>, command?: Command) {
    const pending = command?.kind === 'shadow' ? undefined : command;
    phase.current = pending ? 'checking' : 'working';
    setBusy(true);
    setNotice(pending ? 'Checking current property…' : 'Working…');
    let receipt = '';
    try {
      if (pending) {
        const changed = reviewChange(pending, received.current) ?? await refresh(pending)
          ?? reviewChange(pending, received.current);
        if (!active.current) return;
        setReview(undefined);
        if (changed) {
          setNotice(changed);
          return;
        }
        phase.current = 'working';
        setNotice('Working…');
      }
      receipt = await operation();
      if (!active.current) return;
      if (command) {
        phase.current = 'accepted';
        await refresh();
      }
      if (active.current) setNotice(receipt);
    } catch (error) {
      if (!active.current) return;
      if (isAccessLoss(error)) {
        accessLost(error);
      } else if (command?.kind === 'occupancy' && phase.current === 'working' && error instanceof UnreadableSessionError) {
        active.current = false;
        disconnect(error.message);
      } else if (phase.current === 'checking') {
        setNotice(`Command not sent. Unable to check the property · ${message(error)}`);
      } else {
        const result = receipt ? `${receipt} Refresh failed` : `Unable to ${action}`;
        setNotice(`${result} · ${message(error)}`);
      }
    } finally {
      phase.current = 'idle';
      if (active.current) setBusy(false);
    }
  }

  function request(command: Command) {
    if (command.kind === 'occupancy') {
      void run('reconcile occupancy', async () => {
        const receipt = await control.clearOccupancy(command.section.sectionId, homeId, {
          worldRevision: command.snapshot.worldRevision, count: command.section.count,
        });
        const queued = `Reconciliation requested for ${command.section.name}. Awaiting edge telemetry.`;
        return receipt.cleanupWarning ? queued + '\n' + receipt.cleanupWarning : queued;
      }, command);
      return;
    }
    const mode = command.kind === 'activation' ? 'active' : 'shadow';
    const revision = command.kind === 'activation' ? command.snapshot.configRevision : snapshot.configRevision;
    void run(mode === 'active' ? 'activate automation' : 'enter shadow mode', async () => {
      await control.setHomeLifecycle(mode, homeId, revision,
        command.kind === 'activation' ? command.snapshot.worldRevision : undefined);
      return mode === 'active' ? 'Activation requested.' : 'Shadow mode requested.';
    }, command);
  }

  useInput((input, key) => {
    if (busy || phase.current !== 'idle' || !active.current) return;
    const command = shortcut(input, key);
    if (command === undefined) return;
    if (review) {
      if (command === 'n' || command === 'q' || key.escape) {
        setNotice(review.kind === 'activation' ? 'Activation cancelled.' : 'Correction cancelled.');
        setReview(undefined);
      } else if (command === 'y' || key.return) {
        request(review);
      }
      return;
    }

    const next = navigate(key, index, visible.length, size);
    if (next !== undefined) {
      setSelection(visible[next]?.key);
    } else if (search !== undefined) {
      if (key.return && current) {
        setSelection(current.key);
        setSearch(undefined);
      } else editSearch(input, key);
    } else if (command === '/') {
      setSearch('');
    } else if (command === 'i' || command === 'v' || (key.escape && filter !== 'all')) {
      const desired = command === 'i' ? 'issues' : command === 'v' ? 'overrides' : 'all';
      setFilter(filter === desired ? 'all' : desired);
      setSelection(undefined);
    } else if (command === 's' || key.escape) {
      active.current = false;
      back(received.current.home);
    } else if (command === 'q') {
      void processes.stopAll().finally(() => exit());
    } else if (command === 'r') {
      void run('refresh', async () => {
        await refresh();
        return 'Live runtime snapshot refreshed.';
      });
    } else if (command === 'e') {
      void run('open editor', async () => {
        await processes.launchEditor(['--home', homeId, '--endpoint', control.endpoint]);
        return 'Managed home opened in the editor.';
      });
    } else if (received.current.home.role !== home.role) {
      setNotice('Property access changed. Review the available controls.');
    } else if (manage && command === 'c') {
      void run('discover cameras', async () => {
        const result = await control.discoverCameras(homeId);
        return result.discoveryState === 'complete'
          ? `Camera discovery found ${result.cameras.length}. Review sources with \`lumen cameras connect\`.`
          : `Camera discovery ${result.discoveryState}.`;
      });
    } else if (manage && command === 'l') {
      void run('load light candidates', async () => {
        const {lights} = await control.lightCandidates(homeId);
        return `${lights.length} selectable Home Assistant lights. Add reviewed candidates with \`lumen lights add\`.`;
      });
    } else if (owner && command === 'm') {
      void run('start mobile mapping', async () => {
        const pairing = await control.createMobilePairing(homeId);
        return `Mapping pairing ${pairing.pairingCode} expires at ${pairing.expiresAt}. Verify ${pairing.edgeFingerprint}.`;
      });
    } else if (manage && command === 'o') {
      const section = current?.section;
      if (!section || section.confidence !== 'uncertain' || section.count <= 0) {
        const target = readings.find(row => row.section?.confidence === 'uncertain' && row.section.count > 0);
        if (!target) {
          setNotice('No uncertain occupied section requires reconciliation.');
        } else {
          setFilter('all');
          setSelection(target.key);
          setNotice('Select an uncertain occupied section and press O to review.');
        }
      } else {
        setNotice('');
        setReview({kind: 'occupancy', section, snapshot});
      }
    } else if (owner && command === 'a') {
      if (snapshot.lifecycle === 'active') request({kind: 'shadow'});
      else {
        setNotice('');
        setReview({kind: 'activation', snapshot});
      }
    }
  });

  // Ink attaches input handlers after the first render. Advertise shortcuts
  // only once this screen owns the keyboard, even on a slow connection.
  if (!connection) return <Text>Opening {home.name}…</Text>;
  const stale = connection !== 'live' || Boolean(warning) || edge.state !== 'online';
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text {...(noColor ? {} : {color: '#d79969'})} bold={!noColor}>
        ◆ {home.name} · {home.role} · {homeId}
      </Text>
      <Text>
        Requested {snapshot.lifecycle} ({snapshot.lifecycleStatus ?? 'unconfirmed'}) · Applied {snapshot.appliedLifecycle ?? 'unconfirmed'}
        {snapshot.lifecycleError ? ' · ' + snapshot.lifecycleError.replaceAll('_', ' ') : ''}
      </Text>
      <Text bold={stale && !noColor}>
        {stale ? 'Last known · ' : ''}
        {connection !== 'live' ? connection : warning ? 'stream interrupted' : 'Live updates connected'} · edge {edge.state}
        {stale && edge.lastSeenAt ? ' · last seen ' + edge.lastSeenAt : ''}
      </Text>
      {warning ? <Text>Live update warning · {warning}</Text> : null}
      {notice ? <Text>{notice}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {search !== undefined ? <Text wrap="truncate-start">Search readings /{search}▏</Text> : null}
        <Text bold={!noColor}>
          {filter === 'issues' ? 'Issues only' : filter === 'overrides' ? 'Overrides only' : 'All readings'}
          {' · '}{issues} {issues === 1 ? 'issue' : 'issues'} · {overrides} {overrides === 1 ? 'override' : 'overrides'}
          {current ? ` · ${index + 1}/${visible.length}` : ''}
        </Text>
        {visible.slice(start, start + size).map(row => (
          <Fragment key={row.key}>
            <Text wrap={row === current ? 'wrap' : 'truncate'}
              bold={row === current && !noColor}
              {...(row === current && !noColor ? {color: '#d79969'} : {})}>
              {row === current ? '› ' : '  '}{row.issue ? `! ${row.issue} · ` : ''}{row.label}
            </Text>
            {row === current ? <Text dimColor={!noColor}>    {row.description}</Text> : null}
          </Fragment>
        ))}
        {!current ? (
          <Text>
            {search?.trim() ? 'No matching readings.' : filter === 'issues' ? 'No issues in these readings.' :
              filter === 'overrides' ? 'No manual overrides in these readings.' : 'No readings reported yet.'}
          </Text>
        ) : null}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {review ? (
          <>
            <Text bold={!noColor}>
              {review.kind === 'activation'
                ? `Enable physical automation at ${review.snapshot.home.name} after reviewing assignments, portals and calibration? (config ${review.snapshot.configRevision})`
                : `Clear occupancy in ${review.section.name} (${review.section.sectionId}) from ${review.section.count} to 0?`}
            </Text>
            <Text>Y / Enter confirm · N / Esc cancel</Text>
          </>
        ) : search !== undefined ? (
          <Text dimColor={!noColor}>{current ? '↑/↓ browse · Enter focus result · ' : ''}Esc clear search</Text>
        ) : (
          <>
            <Text dimColor={!noColor}>
              {compact ? '↑/↓' : '↑/↓ browse'}
              {visible.length > size ? compact ? ' · PgUp/PgDn' : ' · PgUp/PgDn · Home/End' : ''}
              {' · / find · I issues · V overrides'}{filter === 'all' ? '' : ' · Esc all'}
            </Text>
            {manage ? (
              <Text dimColor={!noColor}>
                {compact ? 'C cameras · L candidates' : 'C discover cameras · L light candidates'}
                {owner ? ' · M pair phone' : ''} · O reconcile
              </Text>
            ) : null}
            <Text dimColor={!noColor}>
              {owner ? snapshot.lifecycle === 'active' ? 'A request Shadow · ' : 'A activate · ' : ''}
              {compact ? 'E editor · R refresh · S homes · Q exit' : 'E live editor · R refresh · S switch home · Q exit'}
            </Text>
          </>
        )}
      </Box>
    </Box>
  );
}
