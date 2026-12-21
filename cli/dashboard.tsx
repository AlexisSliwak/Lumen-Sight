import {useEffect, useMemo, useRef, useState} from 'react';
import {useApp, useInput} from 'ink';
import {Homes, Monitor, Tools} from './dashboard-view.js';
import type {HomeSummary, RuntimeSnapshot} from '../shared/contracts.js';
import type {ManagedHomeClient} from './services/control-plane.js';
import type {DoctorReport} from './services/diagnostics.js';
import type {HomeLiveConnectionState} from './services/home-live-stream.js';
import {updateStatusText} from './services/diagnostics.js';
import type {ApplicationProcesses} from './services/processes.js';
import {UpdatePoller} from './services/update-poller.js';
import type {UpdateService, UpdateState} from './services/update-service.js';

export interface DashboardItem {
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

function homeListHint(homes: readonly HomeSummary[]): string {
  return homes.length === 0
    ? 'No managed homes. Run `lumen homes create --name <name>`.'
    : 'Select a home to review cameras, occupancy, and lights.';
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
  const [toolsOpen, setToolsOpen] = useState(false);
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
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | undefined>();
  const [liveState, setLiveState] =
    useState<HomeLiveConnectionState>('connecting');
  const [pendingActivation, setPendingActivation] = useState<RuntimeSnapshot>();
  const [pendingSection, setPendingSection] = useState<RuntimeSnapshot['occupancy'][number]>();
  const uncertain = snapshot?.occupancy.filter((section) =>
    section.confidence === 'uncertain' && section.count > 0,
  ) ?? [];
  const reviewedSection = snapshot?.home.role !== 'viewer' && pendingSection
    ? uncertain.find((section) =>
        section.sectionId === pendingSection.sectionId &&
        section.count === pendingSection.count && section.name === pendingSection.name)
    : undefined;
  const [streamWarning, setStreamWarning] = useState('');
  const confirmActivation = pendingActivation !== undefined && !!snapshot &&
    snapshot.homeId === pendingActivation.homeId && snapshot.lifecycle === 'shadow' &&
    snapshot.home.role === 'owner' && snapshot.configRevision === pendingActivation.configRevision &&
    snapshot.worldRevision === pendingActivation.worldRevision;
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
          setNotice(homeListHint(available));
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

  useEffect(() => {
    if (pendingActivation && !confirmActivation) {
      setPendingActivation(undefined);
      setNotice('Home state changed. Review the latest status before activation.');
    }
  }, [pendingActivation, confirmActivation]);

  useEffect(() => {
    if (pendingSection && !reviewedSection) {
      setPendingSection(undefined);
      setNotice('Occupancy changed. Review the latest count before clearing.');
    }
  }, [pendingSection, reviewedSection]);

  const streamedHomeId =
    managedScreen === 'home' ? snapshot?.home.id : undefined;
  useEffect(() => {
    if (!control || !streamedHomeId || !snapshot) return;
    let active = true;
    setLiveState('connecting');
    setStreamWarning('');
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
        if (state === 'live') setStreamWarning('');
      },
      onError: (error) => {
        if (active && mounted.current) setStreamWarning('Live update warning · ' + error.message);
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
    if (busy) return;
    if (!items[selected] || items[selected]?.disabled) {
      setSelected(nextEnabled(items, selected, 1));
    }
  }, [items, selected, busy]);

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

  async function homeAction(
    action: string,
    run: () => Promise<string>,
    refreshId?: string,
  ) {
    setBusy(true);
    let completed = false;
    try {
      const message = await run();
      completed = true;
      if (!mounted.current) return;
      setNotice(message);
      if (refreshId && control) {
        const latest = await control.homeStatus(refreshId);
        if (mounted.current) {
          // A live event may have overtaken this request.
          setSnapshot((current) =>
            current?.homeId === refreshId && latest.homeId === refreshId &&
            latest.eventSequence >= current.eventSequence ? latest : current,
          );
        }
      }
    } catch (error) {
      if (mounted.current) {
        const reason = error instanceof Error ? error.message : String(error);
        setNotice(completed && action !== 'refresh'
          ? `Action sent. Unable to refresh · ${reason}`
          : `Unable to ${action} · ${reason}`);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  useInput((input, key) => {
    const action = input.toLowerCase();
    if (!busy && !confirmActivation && !reviewedSection && !confirming && managedScreen !== 'tools') {
      if (toolsOpen && (key.escape || action === 't')) {
        setToolsOpen(false);
        setNotice(managedScreen === 'home' ? '' : homeListHint(homes));
        return;
      }
      if (!toolsOpen && action === 't') {
        setToolsOpen(true);
        setNotice('Local computation · Self-hosted');
        return;
      }
    }
    if (!toolsOpen && managedScreen === 'homes') {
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
            setNotice('');
          })
          .catch((error: unknown) => {
            if (mounted.current) {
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
      } else if (action === 'q' || key.escape) {
        void processes.stopAll().finally(() => exit());
      }
      return;
    }
    if (!toolsOpen && managedScreen === 'home' && snapshot && control) {
      if (busy) return;
      const {role} = snapshot.home;
      const id = snapshot.homeId;
      const accept = action === 'y' || key.return;
      const cancel = action === 'n' || action === 'q' || key.escape;

      if (confirmActivation) {
        if (accept) {
          setPendingActivation(undefined);
          void homeAction('activate automation', async () => {
            await control.setHomeLifecycle('active', id);
            return 'Activation requested. Review the edge status.';
          }, id);
        } else if (cancel) {
          setPendingActivation(undefined);
          setNotice('Activation cancelled. Shadow mode remains active.');
        }
        return;
      }
      if (reviewedSection) {
        if (key.leftArrow || key.rightArrow) {
          const index = uncertain.indexOf(reviewedSection) + (key.leftArrow ? -1 : 1);
          setPendingSection(uncertain[(index + uncertain.length) % uncertain.length]);
        } else if (accept) {
          setPendingSection(undefined);
          void homeAction('reconcile occupancy', async () => {
            await control.clearOccupancy(reviewedSection.sectionId, id);
            return `Reconciled ${reviewedSection.name}.`;
          }, id);
        } else if (cancel) {
          setPendingSection(undefined);
          setNotice('Reconciliation cancelled.');
        }
        return;
      }

      if (action === 's' || key.escape) {
        setHomes((list) => list.map((item) => item.id === id
          ? {...snapshot.home, edgeOnline: snapshot.edge.state === 'online'} : item));
        setManagedScreen('homes');
        setNotice(homeListHint(homes));
        setSnapshot(undefined);
      } else if (role !== 'owner' && (action === 'a' || action === 'm')) {
        setNotice('An Owner must change automation or pair a phone.');
      } else if (role === 'viewer' && ['c', 'l', 'o'].includes(action)) {
        setNotice('An Owner or Manager must perform this action.');
      } else if (action === 'r') {
        void homeAction('refresh', async () => 'Runtime snapshot refreshed.', id);
      } else if (action === 'c') {
        void homeAction('discover cameras', async () => {
          const result = await control.discoverCameras(id);
          return `Found ${result.cameras.length} cameras. Review sources before using \`lumen cameras connect\`.`;
        }, id);
      } else if (action === 'l') {
        void homeAction('load light candidates', async () => {
          const result = await control.lightCandidates(id);
          return `${result.lights.length} selectable lights. Review candidates before using \`lumen lights add\`.`;
        });
      } else if (action === 'm') {
        void homeAction('start mobile mapping', async () => {
          const pairing = await control.createMobilePairing(id);
          return `Pairing ${pairing.pairingCode} expires at ${pairing.expiresAt}. Verify ${pairing.edgeFingerprint}.`;
        });
      } else if (action === 'o') {
        if (!uncertain.length) {
          setNotice('No uncertain occupied section requires reconciliation.');
        } else {
          setPendingSection(uncertain[0]);
          setNotice('');
        }
      } else if (action === 'a') {
        if (snapshot.lifecycle === 'shadow') {
          setPendingActivation(snapshot);
          setNotice('');
        } else {
          void homeAction('enter shadow mode', async () => {
            await control.setHomeLifecycle('shadow', id);
            return 'Shadow mode requested. Review the edge status.';
          }, id);
        }
      } else if (action === 'e') {
        void homeAction('open editor', async () => {
          await processes.launchEditor(['--home', id, '--endpoint', control.endpoint]);
          return 'Managed home opened in the editor.';
        });
      } else if (action === 'q') {
        void processes.stopAll().finally(() => exit());
      }
      return;
    }
    if (confirming) {
      if (action === 'y' || key.return) {
        const resolve = confirmation.current;
        confirmation.current = undefined;
        setConfirming(false);
        resolve?.(true);
      } else if (
        action === 'n' ||
        key.escape ||
        action === 'q'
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
      const item = items[selected];
      if (!item) return;
      if (item.id === 'update' && !item.disabled) {
        if (updateState.status === 'available') {
          void installUpdate(updateState.version);
        }
      } else if (!item.disabled) {
        void runAction(item);
      }
    } else if (action === 'q' || key.escape) {
      void processes.stopAll().finally(() => exit());
    }
  });

  const props = {notice, busy, noColor};
  if (!toolsOpen && managedScreen === 'homes') {
    return <Homes {...props} homes={homes} selected={homeIndex} version={version} />;
  }
  if (!toolsOpen && managedScreen === 'home' && snapshot) {
    return (
      <Monitor
        {...props}
        notice={notice || streamWarning}
        snapshot={snapshot}
        live={liveState}
        prompt={confirmActivation
          ? 'Enable physical automation? Review assignments, portals, and calibration first.'
          : reviewedSection
            ? `Clear ${reviewedSection.name} from ${reviewedSection.count} to 0?` +
              (uncertain.length > 1 ? '  ← → Choose section' : '')
            : undefined}
      />
    );
  }

  return (
    <Tools
      {...props}
      version={version}
      guide={guideStatus}
      items={items}
      selected={selected}
      update={updateState}
      returning={toolsOpen}
      confirmVersion={confirming ? pendingVersion : undefined}
    />
  );
}
