import {useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useApp, useInput} from 'ink';
import type {DoctorReport} from './services/diagnostics.js';
import {updateStatusText} from './services/diagnostics.js';
import type {ApplicationProcesses} from './services/processes.js';
import {UpdatePoller} from './services/update-poller.js';
import type {UpdateService, UpdateState} from './services/update-service.js';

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

export interface DashboardProps {
  readonly version: string;
  readonly updates: UpdateService;
  readonly processes: ApplicationProcesses;
  readonly diagnostics: () => Promise<DoctorReport>;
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
    if (!items[candidate]!.disabled) return candidate;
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

export function Dashboard({
  version,
  updates,
  processes,
  diagnostics,
  noColor = false,
  pollIntervalMilliseconds = 60_000,
}: DashboardProps) {
  const {exit} = useApp();
  const [updateState, setUpdateState] = useState<UpdateState>({
    status: 'checking',
  });
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState('Local computation · Self-hosted');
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
    setPendingVersion(version);
    setBusy(true);
    const result = await updates.install({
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
    if (confirming) {
      if (input.toLowerCase() === 'y' || key.return) {
        const resolve = confirmation.current;
        confirmation.current = undefined;
        setConfirming(false);
        resolve?.(true);
      } else if (
        input.toLowerCase() === 'n' ||
        key.escape ||
        input.toLowerCase() === 'q'
      ) {
        const resolve = confirmation.current;
        confirmation.current = undefined;
        setConfirming(false);
        resolve?.(false);
      }
      return;
    }
    if (busy) return;
    if (key.upArrow) {
      setSelected((value) => nextEnabled(items, value, -1));
    } else if (key.downArrow) {
      setSelected((value) => nextEnabled(items, value, 1));
    } else if (key.return) {
      const item = items[selected]!;
      if (item.id === 'update' && !item.disabled) {
        if (updateState.status === 'available') {
          void installUpdate(updateState.version);
        }
      } else if (!item.disabled) {
        void runAction(item);
      }
    } else if (input.toLowerCase() === 'q' || key.escape) {
      void processes.stopAll().finally(() => exit());
    }
  });

  const accent = noColor ? undefined : '#d79969';
  const muted = noColor ? undefined : 'gray';
  const available = updateState.status === 'available';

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
            <Text dimColor={!noColor}>↑/↓ navigate · Enter select · Q exit</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
