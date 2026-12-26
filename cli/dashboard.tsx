import {useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useApp, useInput} from 'ink';
import type {HomeSummary, RuntimeSnapshot} from '../shared/contracts.js';
import {isAccessLoss, type ManagedHomeClient} from './services/control-plane.js';
import type {DoctorReport} from './services/diagnostics.js';
import type {HomeLiveConnectionState} from './services/home-live-stream.js';
import {updateStatusText} from './services/diagnostics.js';
import type {ApplicationProcesses} from './services/processes.js';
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

export interface DashboardProps {
  readonly version: string;
  readonly updates: UpdateService;
  readonly processes: ApplicationProcesses;
  readonly diagnostics: () => Promise<DoctorReport>;
  readonly control?: ManagedHomeClient;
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
  control,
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
  const [managedScreen, setManagedScreen] = useState<
    'tools' | 'homes' | 'home'
  >(control ? 'homes' : 'tools');
  const [homes, setHomes] = useState<readonly HomeSummary[]>([]);
  const [homeIndex, setHomeIndex] = useState(0);
  const [snapshot, setCurrentSnapshot] = useState<RuntimeSnapshot | undefined>();
  const setSnapshot = (runtime: RuntimeSnapshot | undefined): void => {
    setCurrentSnapshot((current) => {
      if (current && runtime && (
        runtime.homeId !== current.homeId ||
        runtime.eventSequence < current.eventSequence ||
        runtime.worldRevision < current.worldRevision ||
        runtime.configRevision < current.configRevision
      )) return current;
      return runtime;
    });
  };
  const [liveState, setLiveState] =
    useState<HomeLiveConnectionState>('connecting');
  const [confirmActivation, setConfirmActivation] = useState(false);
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
    if (!control) return;
    let active = true;
    void control
      .authenticated()
      .then(async (authenticated) => {
        if (!authenticated) {
          if (active) {
            setManagedScreen('tools');
            setNotice('Sign in with `lumen login` to manage connected homes.');
          }
          return;
        }
        const available = await control.listHomes();
        if (active) {
          setHomes(available);
          setManagedScreen('homes');
          setNotice(
            available.length === 0
              ? 'No managed homes. Run `lumen homes create --name <name>`.'
              : 'Select a home to view live cameras, occupancy, and lights.',
          );
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setManagedScreen('tools');
          setNotice(
            `Control plane unavailable · ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      });
    return () => {
      active = false;
    };
  }, [control]);

  function closeIfRevoked(error: unknown) {
    if (!isAccessLoss(error)) return false;
    setSnapshot(undefined);
    setHomes([]);
    setConfirmActivation(false);
    setManagedScreen('tools');
    setNotice(error.message);
    return true;
  }

  const streamedHomeId =
    managedScreen === 'home' ? snapshot?.home.id : undefined;
  useEffect(() => {
    if (!control || !streamedHomeId || !snapshot) return;
    let active = true;
    setLiveState('connecting');
    const stream = control.streamHome(streamedHomeId, snapshot, {
      onSnapshot: (runtime) => {
        if (
          active &&
          mounted.current &&
          runtime.homeId === streamedHomeId
        ) {
          setSnapshot(runtime);
        }
      },
      onState: (state) => {
        if (!active || !mounted.current) return;
        setLiveState(state);
        if (state === 'live') {
          setNotice('Live updates connected.');
        } else if (state === 'resyncing') {
          setNotice('Live sequence changed; loading a complete snapshot.');
        } else if (state === 'reconnecting') {
          setNotice('Live updates reconnecting with sequence resumption.');
        }
      },
      onError: (error) => {
        if (active && mounted.current) {
          if (closeIfRevoked(error)) active = false;
          else setNotice(`Live update warning · ${error.message}`);
        }
      },
    });
    return () => {
      active = false;
      stream.stop();
    };
    // Snapshot changes are delivered by this stream. Restart only when the
    // selected home or client changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [control, streamedHomeId]);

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
    if (managedScreen === 'homes') {
      if (busy) return;
      if (key.upArrow && homes.length > 0) {
        setHomeIndex((value) => (value - 1 + homes.length) % homes.length);
      } else if (key.downArrow && homes.length > 0) {
        setHomeIndex((value) => (value + 1) % homes.length);
      } else if (key.return && homes[homeIndex] && control) {
        const selectedHome = homes[homeIndex]!;
        setBusy(true);
        setNotice(`Loading ${selectedHome.name}…`);
        void control
          .selectHome(selectedHome.id)
          .then(() => control.homeStatus(selectedHome.id))
          .then((runtime) => {
            if (!mounted.current) return;
            setSnapshot(runtime);
            setManagedScreen('home');
            setNotice('Live runtime snapshot loaded.');
          })
          .catch((error: unknown) => {
            if (mounted.current && !closeIfRevoked(error)) {
              setNotice(
                `Unable to load home · ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      } else if (input.toLowerCase() === 'q' || key.escape) {
        void processes.stopAll().finally(() => exit());
      }
      return;
    }
    if (managedScreen === 'home' && snapshot && control) {
      if (busy) return;
      if (confirmActivation) {
        if (input.toLowerCase() === 'y' || key.return) {
          setConfirmActivation(false);
          setBusy(true);
          void control
            .setHomeLifecycle('active', snapshot.home.id)
            .then(async () => {
              const runtime = await control.homeStatus(snapshot.home.id);
              if (mounted.current) {
                setSnapshot(runtime);
                setNotice(
                  'Activation requested. Current property state is shown above.',
                );
              }
            })
            .catch((error: unknown) => {
              if (mounted.current && !closeIfRevoked(error)) {
                setNotice(
                  `Unable to activate automation · ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              }
            })
            .finally(() => {
              if (mounted.current) setBusy(false);
            });
        } else if (
          input.toLowerCase() === 'n' ||
          input.toLowerCase() === 'q' ||
          key.escape
        ) {
          setConfirmActivation(false);
          setNotice('Activation cancelled; shadow mode remains active.');
        }
        return;
      }
      if (input.toLowerCase() === 's' || key.escape) {
        setManagedScreen('homes');
        setSnapshot(undefined);
      } else if (input.toLowerCase() === 'r') {
        setBusy(true);
        void control
          .homeStatus(snapshot.home.id)
          .then((runtime) => {
            if (mounted.current) {
              setSnapshot(runtime);
              setNotice('Live runtime snapshot refreshed.');
            }
          })
          .catch((error: unknown) => {
            if (mounted.current && !closeIfRevoked(error)) {
              setNotice(
                `Unable to refresh · ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      } else if (input.toLowerCase() === 'c') {
        setBusy(true);
        void control
          .discoverCameras(snapshot.home.id)
          .then(async (result) => {
            const runtime = await control.homeStatus(snapshot.home.id);
            if (mounted.current) {
              setSnapshot(runtime);
              setNotice(
                `Camera discovery found ${result.cameras.length}; connect a reviewed source with \`lumen cameras connect\`.`,
              );
            }
          })
          .catch((error: unknown) => {
            if (mounted.current && !closeIfRevoked(error)) {
              setNotice(
                `Unable to discover cameras · ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      } else if (input.toLowerCase() === 'l') {
        setBusy(true);
        void control
          .lightCandidates(snapshot.home.id)
          .then((result) => {
            if (mounted.current) {
              setNotice(
                `${result.lights.length} selectable Home Assistant lights; add only reviewed candidates with \`lumen lights add\`.`,
              );
            }
          })
          .catch((error: unknown) => {
            if (mounted.current && !closeIfRevoked(error)) {
              setNotice(
                `Unable to load light candidates · ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      } else if (input.toLowerCase() === 'm') {
        setBusy(true);
        void control
          .createMobilePairing(snapshot.home.id)
          .then((pairing) => {
            if (mounted.current) {
              setNotice(
                `Mapping pairing ${pairing.pairingCode} expires at ${pairing.expiresAt}; verify ${pairing.edgeFingerprint}.`,
              );
            }
          })
          .catch((error: unknown) => {
            if (mounted.current && !closeIfRevoked(error)) {
              setNotice(
                `Unable to start mobile mapping · ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      } else if (input.toLowerCase() === 'o') {
        const uncertain = snapshot.occupancy.find(
          (section) =>
            section.confidence === 'uncertain' && section.count > 0,
        );
        if (!uncertain) {
          setNotice('No uncertain occupied section requires reconciliation.');
        } else {
          setBusy(true);
          void control
            .clearOccupancy(uncertain.sectionId, snapshot.home.id)
            .then(async () => {
              const runtime = await control.homeStatus(snapshot.home.id);
              if (mounted.current) {
                setSnapshot(runtime);
                setNotice(`Reconciliation requested for ${uncertain.name}; awaiting edge telemetry.`);
              }
            })
            .catch((error: unknown) => {
              if (mounted.current && !closeIfRevoked(error)) {
                setNotice(
                  `Unable to reconcile occupancy · ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              }
            })
            .finally(() => {
              if (mounted.current) setBusy(false);
            });
        }
      } else if (input.toLowerCase() === 'a') {
        if (snapshot.home.lifecycle !== 'active') {
          setConfirmActivation(true);
          setNotice(
            'Enable physical automation after reviewing assignments, portals, and calibration? Y confirm · N cancel',
          );
        } else {
          setBusy(true);
          void control
            .setHomeLifecycle('shadow', snapshot.home.id)
            .then(async () => {
              const runtime = await control.homeStatus(snapshot.home.id);
              if (mounted.current) {
                setSnapshot(runtime);
                setNotice(
                  'Shadow mode requested. Current property state is shown above.',
                );
              }
            })
            .catch((error: unknown) => {
              if (mounted.current && !closeIfRevoked(error)) {
                setNotice(
                  `Unable to enter shadow mode · ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              }
            })
            .finally(() => {
              if (mounted.current) setBusy(false);
            });
        }
      } else if (input.toLowerCase() === 'e') {
        setBusy(true);
        void processes
          .launchEditor([
            '--home',
            snapshot.home.id,
            '--endpoint',
            control.endpoint,
          ])
          .then(() => {
            if (mounted.current) setNotice('Managed home opened in the editor.');
          })
          .catch((error: unknown) => {
            if (mounted.current && !closeIfRevoked(error)) {
              setNotice(
                `Unable to open editor · ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      } else if (input.toLowerCase() === 'q') {
        void processes.stopAll().finally(() => exit());
      }
      return;
    }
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

  if (managedScreen === 'homes') {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text {...(accent ? {color: accent} : {})} bold={!noColor}>
          ◆ Lumen
        </Text>
        <Text dimColor={!noColor}>{notice}</Text>
        <Box marginTop={1} flexDirection="column">
          <Text bold={!noColor}>Homes</Text>
          {homes.map((home, index) => (
            <Text
              key={home.id}
              {...(index === homeIndex && accent ? {color: accent} : {})}
              bold={!noColor && index === homeIndex}
            >
              {index === homeIndex ? '› ' : '  '}
              {home.name} · {home.lifecycle}
            </Text>
          ))}
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor={!noColor}>
            ↑/↓ select · Enter manage · Q exit
          </Text>
        </Box>
      </Box>
    );
  }

  if (managedScreen === 'home' && snapshot) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text {...(accent ? {color: accent} : {})} bold={!noColor}>
          ◆ {snapshot.home.name}
        </Text>
        <Text>
          {snapshot.home.lifecycle} · edge {snapshot.edge.state} · live{' '}
          {liveState}
        </Text>
        <Text dimColor={!noColor}>{notice}</Text>
        <Box marginTop={1} flexDirection="column">
          <Text bold={!noColor}>Cameras ({snapshot.cameras.length})</Text>
          {snapshot.cameras.map((camera) => (
            <Text key={camera.id}>
              {camera.name} · {camera.state} ·{' '}
              {camera.calibrated ? 'calibrated' : 'not calibrated'}
            </Text>
          ))}
          <Text bold={!noColor}>Occupancy ({snapshot.occupancy.length})</Text>
          {snapshot.occupancy.map((section) => (
            <Text key={section.sectionId}>
              {section.name} · {section.count} people · {section.confidence}
            </Text>
          ))}
          <Text bold={!noColor}>Lights ({snapshot.lights.length})</Text>
          {snapshot.lights.map((light) => (
            <Text key={light.id}>
              {light.displayName} · actual {light.reportedState} · desired{' '}
              {light.desiredOn ? 'on' : 'off'} · {light.overrideMode}
            </Text>
          ))}
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor={!noColor}>
            C cameras · L lights · M map · O reconcile · A active/shadow
          </Text>
          <Text dimColor={!noColor}>
            E live editor · R refresh · S switch home · Q exit
          </Text>
        </Box>
      </Box>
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
            <Text dimColor={!noColor}>↑/↓ navigate · Enter select · Q exit</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
