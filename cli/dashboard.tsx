import {Fragment, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useApp, useBoxMetrics, useInput, usePaste, useWindowSize, type Key, type WindowSize} from 'ink';
import type {HomeSummary, LightRuntimeState, RuntimeSnapshot, SectionOccupancy} from '../shared/contracts.js';
import {cameraAdvice} from '../shared/camera-health.js';
import {correctionDescription, occupancyCorrectionProblem} from '../shared/occupancy.js';
import {liveGroups, matchWords} from '../shared/live-status.js';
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
  | 'lightCandidates' | 'createMobilePairing' | 'setLight' | 'resumeAuto'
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

export function belongsToHome(snapshot: RuntimeSnapshot, homeId: string) {
  const matches = (item: {homeId: string}) => item.homeId === homeId;
  return snapshot.home.id === homeId && matches(snapshot) && matches(snapshot.edge) &&
    snapshot.lights.every(matches) && snapshot.zones.every(matches) &&
    snapshot.occupancy.every(matches) && snapshot.cameras.every(matches);
}

function line(value: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ');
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
    if (!homes || !search?.trim()) return homes ?? [];
    const matches = matchWords(search);
    return homes.filter(home => matches([
      home.name, home.id, home.role, home.lifecycle, home.appliedLifecycle ?? 'unconfirmed', home.lifecycleStatus,
      home.edgeOnline === undefined ? '' : home.edgeOnline ? 'edge online' : 'edge offline',
    ].join(' ')));
  }, [homes, search]);
  const homeIndex = Math.max(0, matches.findIndex(home => home.id === homeId));
  const narrow = terminal.columns < 58;
  const homePageSize = Math.max(1, terminal.rows - (narrow ? 10 : 9));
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
      const chosen = await client.selectHome(home.id);
      if (!mounted.current) return;
      if (chosen.id !== home.id) throw new Error('The property changed. Refresh the list.');
      selected = true;
      const runtime = await client.homeStatus(home.id);
      if (!mounted.current) return;
      if (!belongsToHome(runtime, home.id)) throw new Error('Unexpected property in the readings.');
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
        {homesWarning ? <Text wrap="truncate">{line(homesWarning)}</Text> : null}
        {!loadingHomes && notice ? <Text wrap="truncate">{line(notice)}</Text> : null}
        {search !== undefined ? <Text wrap="truncate-start">Search homes /{search}▏</Text> : null}
        {homes?.length === 0 ? (
          <Text>No managed homes. Run `lumen homes create --name &lt;name&gt;`.</Text>
        ) : homes && !selectedHome ? <Text>No matching homes. Esc clears the search.</Text> : null}
        {matches.slice(start, start + homePageSize).map(home => {
          const focused = home === selectedHome;
          return (
            <Text key={home.id} wrap="truncate" bold={focused && !noColor}
              {...(focused && accent ? {color: accent} : {})}>
              {focused ? '› ' : '  '}{line(home.name)} · {home.lifecycle} requested · {home.role}
              {home.edgeOnline === undefined ? '' : home.edgeOnline ? ' · edge online' : ' · edge offline'}
              {' · '}{home.id.length > 14 ? '…' + home.id.slice(-12) : home.id}
            </Text>
          );
        })}
        {selectedHome ? (
          <>
            <Text wrap="truncate-middle">
              {homeIndex + 1}/{matches.length} · {selectedHome.id}
              {narrow ? '' : ` · Applied ${selectedHome.appliedLifecycle ?? 'unconfirmed'}`}
            </Text>
            {narrow ? (
              <Text wrap="truncate">{selectedHome.role} · Applied {selectedHome.appliedLifecycle ?? 'unconfirmed'}</Text>
            ) : null}
          </>
        ) : null}
        <Box marginTop={1} flexDirection="column">
          {selectedHome ? (
            <Text dimColor={!noColor} wrap="truncate">
              {narrow ? '↑/↓' : '↑/↓ select'}{matches.length > homePageSize ? narrow ? ' · PgUp/PgDn' : ' · PgUp/PgDn · Home/End' : ''}
              {loadingHomes ? '' : narrow ? ' · Enter open' : ' · Enter open and select'}
            </Text>
          ) : null}
          <Text dimColor={!noColor} wrap="truncate">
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

const lightActions = {forced_on: 'Force on', forced_off: 'Force off', auto: 'Resume Auto'};

type Review = {snapshot: RuntimeSnapshot} & (
  | {kind: 'light'; light: LightRuntimeState; mode: keyof typeof lightActions}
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
  if (review.kind === 'light') {
    // A manual mode or new device report can change without a configuration revision.
    const target = review.light;
    const light = current.lights.find(item => item.id === target.id);
    if (!light || light.homeId !== before.homeId || light.entityId !== target.entityId ||
        light.displayName !== target.displayName || light.managed !== target.managed ||
        light.overrideMode !== target.overrideMode || light.overrideId !== target.overrideId || light.connected !== target.connected ||
        light.reportedState !== target.reportedState || light.desiredOn !== target.desiredOn) {
      return 'Fixture changed. Check the latest reading and review again.';
    }
  }
  if (review.kind === 'occupancy') {
    const section = current.occupancy.find(item => item.sectionId === review.section.sectionId);
    if (!section || section.homeId !== before.homeId || !canClear(section) ||
        section.count !== review.section.count || section.name !== review.section.name) {
      return 'Occupancy changed. Review the section again.';
    }
  }
  return;
}

function canClear(section: SectionOccupancy) {
  return section.confidence === 'uncertain' && section.count > 0 &&
    !occupancyCorrectionProblem(section.coverage, section.inferredOccupancyEnabled);
}

function readingsFor(snapshot: RuntimeSnapshot) {
  const groups = liveGroups(snapshot, false);
  const lights = new Map(snapshot.lights.map(light => [light.id, light]));
  const sections = new Map(snapshot.occupancy.map(section => [section.sectionId, section]));
  const zones = new Map(snapshot.zones.map(zone => [zone.id, zone]));
  const cameras = new Map(snapshot.cameras.map(camera => [camera.id, camera]));
  const readings = groups.rows.flatMap(group => group.readings.map(reading => {
    const {open, name, issue, values} = reading;
    const id = open?.target ?? reading.zoneId;
    const light = open?.key === 'lights' ? lights.get(open.target) : undefined;
    const section = open?.key === 'occupancy' ? sections.get(open.target) : undefined;
    const camera = open?.key === 'cameras' ? cameras.get(open.target) : undefined;
    const zone = reading.zoneId ? zones.get(reading.zoneId) : undefined;
    const override = light !== undefined && light.overrideMode !== 'auto';
    const title = line(`${group.columns[0]} · ${name}`);
    const detail = light
      ? `reported ${light.reportedState} · desired ${light.desiredOn ? 'on' : 'off'} · ${light.overrideMode.replaceAll('_', ' ')}`
      : section ? `${section.count} ${section.count === 1 ? 'person' : 'people'} · ${section.confidence}`
      : values.map((value, column) => `${group.columns[column + 1]} ${value}`).join(' · ');
    return {
      // A rebind must not redirect an open detail or pin to a different device.
      key: light ? JSON.stringify([light.id, light.entityId]) : `${group.columns[0]}:${id}`,
      title, section, light, camera, zone, issue, override,
      label: `${title} · ${detail}`,
      description: line(light
        ? `${id} · ${light.entityId} · ${light.managed ? 'managed' : 'unmanaged'}${override ? ' · Until Resume Auto' : ''}`
        : id ?? ''),
    };
  }));
  return {
    readings, issues: groups.count, zones, sections,
    overrides: readings.filter(reading => reading.override).length,
  };
}

type Catalog = ReturnType<typeof readingsFor>;
type Reading = Catalog['readings'][number];
type Pins = ReadonlyMap<string, Pick<Reading, 'title' | 'description'>>;

function readingIdentity(row: Reading) {
  return row.light ? line(`${row.light.id} · ${row.light.entityId}`) : row.description;
}

function watchlist(readings: readonly Reading[], pins: Pins): Reading[] {
  if (!pins.size) return [];
  const present = new Map<string, Reading>();
  for (const row of readings) if (pins.has(row.key)) present.set(row.key, row);
  // Keep pin order when issues resolve. Missing targets retain only their identifiers.
  return Array.from(pins, ([key, pin]) => present.get(key) ?? {
    ...pin, key, label: `No reading · ${pin.title}`, issue: '', override: false,
    light: undefined, zone: undefined, camera: undefined, section: undefined,
  });
}

// Keep the value visible before a long name can crowd it off a small screen.
function compactWatchLabel(row: Reading) {
  if (row.issue) return `! ${row.issue} · ${row.title}`;
  if (row.light) return `Reported ${row.light.reportedState} · ${row.title}`;
  if (row.zone) return `${row.zone.transition.replaceAll('_', ' ')} · ${row.title}`;
  if (row.camera) return `${row.camera.state.replaceAll('_', ' ')} · ${row.title}`;
  if (row.section) return `${row.section.count} ${row.section.count === 1 ? 'person' : 'people'} · ${row.title}`;
  return row.label;
}

function readingDetails(row: Reading, catalog: Catalog, snapshot: RuntimeSnapshot) {
  const {light, camera, section, zone} = row;
  const lines = [row.label, row.description];
  if (row.issue) lines.push('! ' + row.issue);
  if (light) {
    lines.push(
      `${light.connected ? 'Connected' : 'Disconnected'} · Last observed ${light.observedAt ?? 'unconfirmed'}`,
      `Reason · ${light.lastReason?.replaceAll('_', ' ') ?? 'none reported'}`,
      `${light.classification.replaceAll('_', ' ')} · Inferred occupancy ${light.inferredOccupancyEligible ? 'eligible' : 'ineligible'}`,
      light.zoneIds.length ? 'Assigned zones' : 'No zones assigned.',
    );
    for (const id of light.zoneIds) {
      const mapped = catalog.zones.get(id);
      lines.push(mapped
        ? `${mapped.name} (${id}) · ${mapped.transition.replaceAll('_', ' ')}`
        : `${id} · no reading`);
    }
  } else if (zone) {
    lines.push(zone.active ? 'Active zone' : 'Inactive zone');
    if (zone.sectionId) {
      const room = catalog.sections.get(zone.sectionId);
      lines.push(`Section · ${room?.name ?? 'No reading'} (${zone.sectionId})`);
    }
    const mapped = snapshot.lights.filter(item => item.zoneIds.includes(zone.id));
    lines.push(mapped.length ? 'Mapped fixtures' : 'No mapped fixtures reported.');
    for (const item of mapped) {
      lines.push(`${item.displayName} (${item.id}) · ${item.managed ? 'managed' : 'unmanaged'}`);
    }
  } else if (section) {
    const problem = occupancyCorrectionProblem(section.coverage, section.inferredOccupancyEnabled);
    const latest = snapshot.occupancyCorrections?.findLast(item =>
      item.sectionId === section.sectionId && item.worldRevision === snapshot.worldRevision);
    if (latest) lines.push(correctionDescription(latest));
    if (problem) lines.push(problem);
    lines.push(
      `${section.kind.replaceAll('_', ' ')} · Inferred occupancy ${section.inferredOccupancyEnabled ? 'enabled' : 'disabled'}`,
      `Coverage · ${section.coverage ?? 'unconfirmed'}${section.coverageUncertain ? ' · uncertain' : ''}`,
      `Updated ${section.updatedAt}`,
    );
    for (const item of snapshot.zones) {
      if (item.sectionId === section.sectionId) lines.push(`Zone · ${item.name} (${item.id}) · ${item.transition.replaceAll('_', ' ')}`);
    }
  } else if (camera) {
    const advice = camera.state !== 'online' && cameraAdvice(camera.healthIssue);
    if (advice) lines.push(advice.action);
    const inference = camera.cloudInferenceActive == null ? 'unconfirmed' : camera.cloudInferenceActive ? 'active' : 'inactive';
    lines.push(
      `Last frame · ${camera.lastFrameAt ?? 'No frame reported'}`,
      `Cloud inference ${camera.cloudInferenceEnabled ? 'enabled' : 'disabled'} · ${inference}`,
      `Last health report · ${camera.lastHealthAt ?? 'unconfirmed'}`,
    );
    if (camera.calibrationError) lines.push(`Calibration · ${camera.calibrationError.replaceAll('_', ' ')}`);
  }
  return lines.map(line).join('\n');
}

function reviewText(review: Review) {
  const {home, configRevision, worldRevision} = review.snapshot;
  const scope = `${home.name} (${home.id}) · config ${configRevision} · world ${worldRevision}`;
  if (review.kind === 'light') {
    const {light, mode} = review;
    return [
      `${lightActions[mode]} for ${light.displayName}?`,
      `${light.id} · ${light.entityId}`,
      scope,
      `Currently ${light.overrideMode.replaceAll('_', ' ')} · ${light.connected ? 'connected' : 'disconnected'}`,
      `Reported ${light.reportedState} · desired ${light.desiredOn ? 'on' : 'off'}`,
      mode === 'auto' ? 'End the manual override.' : 'This override lasts until Resume Auto.',
      light.managed ? 'Check device feedback after the request.' : 'Unmanaged · The controller will not operate this fixture.',
    ].map(line).join('\n');
  }
  const question = review.kind === 'activation'
    ? `Enable physical automation at ${home.name} after reviewing assignments, portals and calibration?`
    : `Clear occupancy in ${review.section.name} (${review.section.sectionId}) from ${review.section.count} to 0?`;
  return line(question) + '\n' + line(scope);
}

// Let Ink measure actual terminal cells, including wide characters and wrapped IDs.
function Scrollable({body, rows, hints, confirm, noColor}: {
  body: string; rows: number; hints: string[]; confirm?: () => void; noColor: boolean;
}) {
  const ref = useRef(null);
  const {height, hasMeasured} = useBoxMetrics(ref);
  const [offset, setOffset] = useState(0);
  const page = Math.max(1, rows - hints.length - 1);
  const end = Math.max(0, height - page);
  const top = Math.min(offset, end);
  const ready = hasMeasured && top === end;
  useInput((input, key) => {
    const command = shortcut(input, key);
    if (command === undefined) return;
    if (key.upArrow || key.downArrow) setOffset(Math.max(0, Math.min(end, top + (key.upArrow ? -1 : 1))));
    else if (key.home || key.end || key.pageUp || key.pageDown) {
      setOffset(navigate(key, top, end + 1, page) ?? top);
    } else if (ready && (command === 'y' || key.return)) confirm?.();
  });
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" maxHeight={page} overflowY="hidden">
        <Box ref={ref} flexShrink={0} marginTop={-top}>
          <Text>{body}</Text>
        </Box>
      </Box>
      {end > 0 ? <Text wrap="truncate" dimColor={!noColor}>↑/↓ scroll · PgUp/PgDn · {top + page}/{height}</Text> : null}
      {confirm && !ready ? (
        <Text wrap="truncate">End to review · N / Esc cancel</Text>
      ) : hints.map(hint => <Text key={hint} wrap="truncate" dimColor={!noColor}>{hint}</Text>)}
    </Box>
  );
}

const roleRank = {viewer: 0, manager: 1, owner: 2};
type RoleUpdate = 'inherit' | 'restrict' | 'refresh';

function latest(current: RuntimeSnapshot, incoming: RuntimeSnapshot, update: RoleUpdate) {
  const older = incoming.eventSequence < current.eventSequence ||
      incoming.worldRevision < current.worldRevision ||
      incoming.configRevision < current.configRevision;
  const runtime = older ? current : incoming;
  const role = update === 'refresh' ||
    (update === 'restrict' && roleRank[incoming.home.role] < roleRank[current.home.role])
    ? incoming.home.role : current.home.role;
  return runtime.home.role === role ? runtime : {...runtime, home: {...runtime.home, role}};
}

type LiveNotice = string | {
  sectionId: string;
  name: string;
  correctionId: string;
  worldRevision: number;
  cleanupWarning: string | undefined;
  readWarning?: string;
};

function noticeText(notice: LiveNotice, snapshot: RuntimeSnapshot) {
  if (typeof notice === 'string') return notice;
  const result = snapshot.worldRevision === notice.worldRevision && snapshot.occupancyCorrections?.find(item =>
    item.correctionId === notice.correctionId && item.sectionId === notice.sectionId &&
    item.worldRevision === notice.worldRevision && item.requestedCount === 0);
  const message = result ? correctionDescription(result) + ' · ' + notice.name :
    'Reconciliation requested for ' + notice.name + '. Controller result unconfirmed.';
  return [message, notice.cleanupWarning, notice.readWarning].filter(Boolean).join('\n');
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
  const [result, setNotice] = useState<LiveNotice>('');
  const notice = noticeText(result, snapshot);
  const [review, setReview] = useState<Review>();
  const [details, setDetails] = useState<string>();
  const [failedRead, setFailedRead] = useState(false);
  const unrefreshed = useRef<LiveNotice>('');
  const [filter, setFilter] = useState<'all' | 'issues' | 'overrides' | 'watch'>('all');
  const [pins, setPins] = useState<Pins>(() => new Map());
  const [selection, setSelection] = useState<string>();
  const {search, setSearch, editSearch} = useSearch(true);
  const active = useRef(true);
  // Input and live events can arrive before the busy state or new readings render.
  const phase = useRef<'idle' | 'checking' | 'working' | 'accepted'>('idle');
  const received = useRef(initial);
  const {home, homeId, edge} = snapshot;
  const owner = home.role === 'owner';
  const manage = owner || home.role === 'manager';
  const catalog = useMemo(() => readingsFor(snapshot), [snapshot]);
  const {readings, issues, overrides, zones, sections} = catalog;
  const watching = filter === 'watch';
  const filtered = useMemo(() => {
    if (filter === 'issues') return readings.filter(row => row.issue);
    if (filter === 'overrides') return readings.filter(row => row.override);
    if (filter === 'watch') return watchlist(readings, pins);
    return readings;
  }, [filter, readings, pins]);
  const visible = useMemo(() => {
    if (!search?.trim()) return filtered;
    const matches = matchWords(search);
    return filtered.filter(row => {
      const {light, zone, section} = row;
      return matches([
        row.label, row.issue, row.description,
        light && 'light', light?.classification, light?.lastReason?.replaceAll('_', ' '),
        light?.zoneIds.map(id => `${id} ${zones.get(id)?.name ?? ''}`).join(' '),
        zone?.sectionId, zone?.sectionId && sections.get(zone.sectionId)?.name,
        section && 'occupancy', section?.kind, section?.coverage,
      ].join(' '));
    });
  }, [filtered, search, zones, sections]);
  const index = Math.max(0, visible.findIndex(reading => reading.key === selection));
  // A changing filter may hide the reviewed fixture. Never switch the open detail to a neighbor.
  const current = details ? readings.find(row => row.key === details) : visible[index];
  const pinKey = details ?? current?.key;
  const pin = pinKey ? pins.get(pinKey) : undefined;
  const detailText = useMemo(() => details && current ? readingDetails(current, catalog, snapshot) : undefined,
    [details, current, catalog, snapshot]);
  const compact = terminal.columns < 78;
  const narrow = terminal.columns < 60 || terminal.rows < 16;
  const tiny = terminal.columns < 40 || terminal.rows < 12;
  const actions = [
    manage ? `${compact ? 'C cameras · L candidates' : 'C discover cameras · L light candidates'}${owner ? ' · M pair phone' : ''} · O reconcile` : '',
    (owner ? snapshot.lifecycle === 'active' ? 'A request Shadow · ' : 'A activate · ' : '') +
      (compact ? 'E editor · R refresh · S homes · Q exit' : 'E live editor · R refresh · S switch home · Q exit'),
  ].filter(Boolean);
  const inspect = current ? ' · Enter details' : '';
  const clear = filter === 'all' || search !== undefined ? '' : ' · Esc all';
  const pinAction = pin ? 'P unpin' : current ? 'P pin' : '';
  const watchAction = watching ? 'W all' : narrow ? 'W watch' : 'W watchlist';
  let hints: string[];
  if (search !== undefined) {
    hints = [current ? '↑/↓ · Enter focus · Esc clear' : 'Esc clear search'];
  } else if (tiny) {
    const quickAction = pins.size && !watching ? watchAction : pinAction || watchAction;
    hints = [`↑/↓ · / find${inspect}`, `R refresh · ? more · ${quickAction}`];
  } else if (narrow) {
    hints = [`↑/↓ · / find${inspect} · ? more`, 'I issues · V overrides · R refresh',
      [pinAction, watchAction, 'S homes', 'Q exit'].filter(Boolean).join(' · ')];
  } else {
    hints = [
      `↑/↓ · PgUp/Dn · / find · I issues · V overrides${clear}`,
      ['Home/End' + inspect, pinAction, watchAction, '? help'].filter(Boolean).join(' · '), ...actions,
    ];
  }
  const notices = notice && details !== 'property' ? notice.split('\n').slice(0, tiny ? 1 : narrow ? 2 : 3) : [];
  const headerRows = 3 + (warning && details !== 'property' ? 1 : 0) + notices.length;
  const gap = terminal.rows >= 20 ? 1 : 0;
  const size = Math.max(1, terminal.rows - headerRows - hints.length - gap * 2 - (search === undefined ? 3 : 4));
  const start = pageStart(index, size, visible.length);

  const receive = useCallback((runtime: RuntimeSnapshot, update: RoleUpdate) => {
    if (!active.current) return false;
    if (!belongsToHome(runtime, homeId)) {
      setFailedRead(true);
      return false;
    }
    const previous = received.current;
    received.current = latest(previous, runtime, update);
    if (received.current !== previous || received.current === runtime) setFailedRead(false);
    setSnapshot(received.current);
    return true;
  }, [homeId]);

  const accessLost = useCallback((error: ControlPlaneError) => {
    active.current = false;
    disconnect(phase.current === 'accepted' || unrefreshed.current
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
    const accepted = receive(fresh, current.home.role === prior.home.role ? 'refresh' : 'restrict');
    if (!accepted && !changed) throw new Error('Unexpected property in the readings.');
    return changed;
  }

  // A failed follow-up read does not undo an accepted command.
  async function run(action: string, operation: () => Promise<LiveNotice>, command?: Command) {
    const pending = command?.kind === 'shadow' ? undefined : command;
    if (action !== 'refresh') unrefreshed.current = '';
    phase.current = pending ? 'checking' : 'working';
    setBusy(true);
    setNotice(pending ? 'Checking current property…' : 'Working…');
    let receipt: LiveNotice = '';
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
      unrefreshed.current = '';
      if (active.current) setNotice(receipt);
    } catch (error) {
      if (!active.current) return;
      if (isAccessLoss(error)) {
        accessLost(error);
      } else if (command?.kind === 'occupancy' && phase.current === 'working' && error instanceof UnreadableSessionError) {
        active.current = false;
        disconnect(error.message);
      } else if (phase.current === 'checking') {
        setFailedRead(true);
        setNotice(`Command not sent. Unable to check the property · ${message(error)}`);
      } else {
        if (receipt) unrefreshed.current = receipt;
        if (receipt || action === 'refresh') setFailedRead(true);
        const accepted = unrefreshed.current;
        const readWarning = (accepted ? 'Refresh failed' : 'Unable to ' + action) + ' · ' + message(error);
        setNotice(typeof accepted === 'string' ? [accepted, readWarning].filter(Boolean).join('\n') :
          {...accepted, readWarning});
      }
    } finally {
      phase.current = 'idle';
      if (active.current) setBusy(false);
    }
  }

  function request(command: Command) {
    if (!active.current || phase.current !== 'idle') return;
    if (command.kind === 'light') {
      const {light, mode, snapshot: reviewed} = command;
      void run('confirm light request', async () => {
        const result = mode === 'auto'
          ? await control.resumeAuto(light.id, homeId, reviewed.configRevision, light.overrideMode, light.overrideId ?? null)
          : await control.setLight(light.id, mode, homeId, reviewed.configRevision, light.overrideMode,
            {overrideId: light.overrideId ?? null});
        if (result?.homeId !== homeId || result.id !== light.id ||
            result.entityId !== light.entityId || result.overrideMode !== mode) {
          throw new Error('Unexpected fixture receipt. Refresh before retrying.');
        }
        return `${lightActions[mode]} requested for ${line(light.displayName)}. Check reported state.`;
      }, command);
      return;
    }
    if (command.kind === 'occupancy') {
      void run('reconcile occupancy', async () => {
        const receipt = await control.clearOccupancy(command.section.sectionId, homeId, {
          worldRevision: command.snapshot.worldRevision, count: command.section.count, edgeId: command.snapshot.edge.id,
        });
        if (receipt.correctionId) return {
          correctionId: receipt.correctionId, sectionId: receipt.sectionId, name: command.section.name,
          worldRevision: command.snapshot.worldRevision, cleanupWarning: receipt.cleanupWarning,
        };
        const queued = `Reconciliation requested for ${command.section.name}. Controller result unconfirmed.`;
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
        setNotice(review.kind === 'activation' ? 'Activation cancelled.' :
          review.kind === 'occupancy' ? 'Correction cancelled.' : 'Light request cancelled.');
        setReview(undefined);
      }
      return;
    }

    if (command === 'p' && search === undefined && pinKey && (current || pin)) {
      setPins(previous => {
        const next = new Map(previous);
        if (next.has(pinKey)) next.delete(pinKey);
        else if (current) next.set(pinKey, {title: current.title, description: readingIdentity(current)});
        return next;
      });
      setSelection(watching && pin ? (visible[index + 1] ?? visible[index - 1])?.key : pinKey);
      return;
    }

    if (details) {
      if (key.escape || key.return || command === '?') {
        setDetails(command === '?' && details !== 'property' ? 'property' : undefined);
        return;
      }
      if (manage && current?.light && (command === '1' || command === '0' || command === 'u')) {
        if (command === 'u' && !current.override) {
          setNotice('This fixture is already in Auto.');
          return;
        }
        const mode = command === 'u' ? 'auto' : command === '1' ? 'forced_on' : 'forced_off';
        setNotice('');
        setReview({kind: 'light', light: current.light, mode, snapshot});
        return;
      }
      if (!['r', 'q', 's'].includes(command) && !(command === 'o' && current?.section)) return;
    }

    const next = details ? undefined : navigate(key, index, visible.length, size);
    if (next !== undefined) {
      setSelection(visible[next]?.key);
    } else if (search !== undefined) {
      if (key.return && current) {
        setSelection(current.key);
        setSearch(undefined);
      } else editSearch(input, key);
    } else if (key.return && current) {
      setSelection(current.key);
      setDetails(current.key);
    } else if (command === '?') {
      setDetails('property');
    } else if (command === '/') {
      setSearch('');
    } else if (command === 'i' || command === 'v' || command === 'w' || (key.escape && filter !== 'all')) {
      const desired = command === 'i' ? 'issues' : command === 'v' ? 'overrides' : command === 'w' ? 'watch' : 'all';
      setFilter(filter === desired ? 'all' : desired);
      setSelection(current?.key);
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
      const problem = section && occupancyCorrectionProblem(section.coverage, section.inferredOccupancyEnabled);
      if (problem) {
        setNotice(problem);
      } else if (!section || !canClear(section)) {
        const target = readings.find(row => row.section && canClear(row.section));
        if (!target) {
          setNotice('No uncertain occupied section requires reconciliation.');
        } else {
          setDetails(undefined);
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
  const stale = connection !== 'live' || Boolean(warning) || failedRead || edge.state !== 'online';
  const state = connection !== 'live' ? connection : warning ? 'stream interrupted'
    : failedRead ? 'refresh failed' : 'Live updates connected';
  const lifecycle = `Requested ${snapshot.lifecycle} (${snapshot.lifecycleStatus ?? 'unconfirmed'}) · Applied ${snapshot.appliedLifecycle ?? 'unconfirmed'}`;
  const status = `${stale ? 'Last known · ' : ''}${state} · edge ${edge.state}`;
  const filterName = filter === 'issues' ? 'Issues only' : filter === 'overrides' ? 'Overrides only' : 'All readings';
  const counts = `${issues} ${issues === 1 ? 'issue' : 'issues'} · ${overrides} ${overrides === 1 ? 'override' : 'overrides'}`;
  const summary = watching ? 'Watchlist' : narrow ? (filter === 'all' ? counts : filterName) :
    filterName + ' · ' + counts + (pins.size ? ` · ${pins.size} pinned` : '');
  const position = current ? `${index + 1}/${visible.length} · ` : '';
  const detailHints = [details === 'property' ? 'Esc back · R refresh · Q exit' :
    ['Esc back', 'R refresh', pinAction, tiny ? '' : narrow ? '?' : '? more'].filter(Boolean).join(' · ')];
  if (manage && current?.light) {
    const force = '1 Force on · 0 Force off';
    if (!current.override) detailHints.unshift(force);
    else if (terminal.columns < 42) detailHints.unshift(force, 'U Resume Auto');
    else detailHints.unshift(force + ' · U Resume Auto');
  }
  if (manage && current?.section && canClear(current.section)) {
    detailHints.unshift('O reconcile');
  }
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text wrap="truncate-middle" {...(noColor ? {} : {color: '#d79969'})} bold={!noColor}>
        ◆ {line(home.name)} · {home.role} · {homeId}
      </Text>
      <Text wrap="truncate">
        {terminal.columns >= 56 ? lifecycle : snapshot.lifecycleStatus
          ? `Req ${snapshot.lifecycle} (${snapshot.lifecycleStatus}) · Applied ${snapshot.appliedLifecycle ?? '?'}`
          : `Req ${snapshot.lifecycle} · Applied ${snapshot.appliedLifecycle ?? 'unconfirmed'}`}
        {snapshot.lifecycleError ? ' · ' + line(snapshot.lifecycleError.replaceAll('_', ' ')) : ''}
      </Text>
      <Text wrap="truncate" bold={stale && !noColor}>
        {narrow && stale ? `Last known · edge ${edge.state} · ${state}` : status}
        {!narrow && stale && edge.lastSeenAt ? ' · last seen ' + edge.lastSeenAt : ''}
      </Text>
      {warning && details !== 'property' ? (
        <Text wrap="truncate">{narrow ? 'Stream' : 'Live update warning'} · {line(warning)}</Text>
      ) : null}
      {notices.map((value, i) => <Text key={i} wrap="truncate">{line(value)}</Text>)}
      {review ? (
        <Scrollable key="review" body={reviewText(review)} rows={terminal.rows - headerRows}
          hints={busy ? [] : [tiny ? 'Y/Enter confirm · N/Esc cancel' : 'Y / Enter confirm · N / Esc cancel']}
          confirm={() => request(review)} noColor={noColor}/>
      ) : details ? (
        <Scrollable key={details} rows={terminal.rows - headerRows} noColor={noColor} hints={detailHints}
          body={details === 'property' ? [
            ...notice.split('\n').map(line), line(warning), line(`${home.name} · ${home.role} · ${homeId}`), lifecycle,
            snapshot.lifecycleError?.replaceAll('_', ' '),
            `World ${snapshot.worldRevision} · config ${snapshot.configRevision} · event ${snapshot.eventSequence}`,
            `${status} · last seen ${edge.lastSeenAt ?? 'unconfirmed'}`,
            'From the readings list',
            '↑/↓ browse · PgUp/PgDn · Home/End',
            '/ find · I issues · V overrides · Esc clear',
            'P pin or unpin · W watchlist',
            'Pins clear when you leave this property.',
            'Enter details · Esc back', ...actions,
          ].filter(Boolean).join('\n') : detailText ??
            [pin?.title, pin?.description, 'This reading is no longer available.'].filter(Boolean).join('\n')}/>
      ) : (
        <>
          <Box flexDirection="column" marginTop={gap}>
            {search !== undefined ? <Text wrap="truncate-start">Search readings /{search}▏</Text> : null}
            <Text bold={!noColor} wrap="truncate">
              {position}{summary}{narrow && clear}
            </Text>
            {visible.slice(start, start + size).map(row => (
              <Fragment key={row.key}>
                <Text wrap={narrow && watching ? 'truncate-middle' : 'truncate'} bold={row === current && !noColor}
                  {...(row === current && !noColor ? {color: '#d79969'} : {})}>
                  {row === current ? '› ' : '  '}{!watching && pins.has(row.key) ? '★ ' : ''}
                  {narrow && watching ? compactWatchLabel(row) : row.issue ? narrow
                    ? `! ${row.title} · ${row.issue}` : `! ${row.issue} · ${row.label}` : row.label}
                </Text>
                {row === current ? (
                  <Text wrap="truncate-middle" dimColor={!noColor}>
                    {'    '}{narrow ? readingIdentity(row) : row.description}
                  </Text>
                ) : null}
              </Fragment>
            ))}
            {!current ? (
              <Text wrap="truncate">
                {search?.trim() ? 'No matching readings.' : watching ? 'No pins. W all, then P to pin.' :
                  filter === 'issues' ? 'No issues in these readings.' :
                  filter === 'overrides' ? 'No manual overrides in these readings.' : 'No readings reported yet.'}
              </Text>
            ) : null}
          </Box>
          <Box flexDirection="column" marginTop={gap}>
            {hints.map(hint => <Text key={hint} wrap="truncate" dimColor={!noColor}>{hint}</Text>)}
          </Box>
        </>
      )}
    </Box>
  );
}
