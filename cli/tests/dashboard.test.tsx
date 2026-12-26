import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {cleanup, render} from 'ink-testing-library';
import {Dashboard} from '../dashboard.js';
import type {RuntimeSnapshot} from '../../shared/contracts.js';
import {ControlPlaneError, type ManagedHomeClient} from '../services/control-plane.js';
import type {DoctorReport} from '../services/diagnostics.js';
import type {HomeLiveStreamHandlers} from '../services/home-live-stream.js';
import type {ApplicationProcesses} from '../services/processes.js';
import type {
  InstallUpdateOptions,
  UpdateService,
  UpdateState,
} from '../services/update-service.js';

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => cleanup());

const healthyDoctor: DoctorReport = {
  name: 'LumenSight',
  version: '0.8.0',
  platform: 'win32',
  arch: 'x64',
  editor: {path: 'native/lumen_editor_native.exe', ready: true},
  guide: {path: 'guide/index.html', ready: true},
  update: {status: 'current', version: '0.8.0'},
  healthy: true,
  credentials: {path: 'windows-dpapi-current-user', ready: true},
  node: {version: '24.0.0', executable: 'node.exe', supported: true},
  updateFeed: {path: 'feed/manifest.json', ready: true},
  directories: {app: 'app', config: 'config', state: 'state', cache: 'cache'},
};

function processes(): ApplicationProcesses {
  return {
    guide: {
      running: false,
      start: async () => 'http://127.0.0.1:4173',
    },
    launchEditor: async () => undefined,
    stopAll: async () => undefined,
  } as unknown as ApplicationProcesses;
}

function updates(
  state: UpdateState,
  onInstall?: () => void,
): UpdateService {
  return {
    check: async () => state,
    install: async (options: InstallUpdateOptions) => {
      if (state.status !== 'available') return state;
      options.onState?.({
        status: 'staging',
        version: state.version,
        progress: {copiedBytes: 1, totalBytes: 1},
      });
      const confirmed = await options.confirm({
        candidate: state.candidate,
        installerPath: 'cache/lumen.msi',
      });
      if (!confirmed) {
        options.onState?.(state);
        return state;
      }
      onInstall?.();
      return {
        status: 'failed',
        reason: 'test stops before installer handoff',
      } as const;
    },
  } as unknown as UpdateService;
}

test('current dashboard renders a grey disabled latest-version update row', async () => {
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  const frame = instance.lastFrame() ?? '';
  assert.match(frame, /Update  Already at the latest version · v0\.8\.0/);
  assert.doesNotMatch(frame, /\u001B\[/);

  for (let index = 0; index < 3; index += 1) {
    instance.stdin.write('\u001B[B');
    await tick();
  }
  assert.match(instance.lastFrame() ?? '', /› Exit/);
  instance.unmount();
});

test('unavailable dashboard disables Update without claiming the install is current', async () => {
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({
        status: 'unavailable',
        reason: 'manifest.json is not present',
      })}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  const frame = instance.lastFrame() ?? '';
  assert.match(frame, /^\s+Update$/m);
  assert.equal(
    frame.match(/Update status unavailable · manifest\.json is not present/g)
      ?.length,
    1,
    'unavailable details belong only in the status area above the menu',
  );
  assert.doesNotMatch(frame, /Already at the latest version/);
  instance.unmount();
});

test('Open Home Model launches the editor and reports visible success', async () => {
  let launches = 0;
  const appProcesses = processes();
  appProcesses.launchEditor = async () => {
    launches += 1;
  };
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  instance.stdin.write('\r');
  await tick();
  assert.equal(launches, 1);
  assert.match(
    instance.lastFrame() ?? '',
    /Home model opened in the native editor\./,
  );
  instance.unmount();
});

test('guide status stays at the top with a green indicator and can be stopped', async () => {
  let running = true;
  let stops = 0;
  const appProcesses = {
    guide: {
      get running() {
        return running;
      },
      get url() {
        return running ? 'http://127.0.0.1:4173' : undefined;
      },
      start: async () => {
        running = true;
        return 'http://127.0.0.1:4173';
      },
      stop: async () => {
        running = false;
        stops += 1;
      },
    },
    launchEditor: async () => undefined,
    stopAll: async () => undefined,
  } as unknown as ApplicationProcesses;
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
    />,
  );
  await tick();

  const runningFrame = instance.lastFrame() ?? '';
  assert.match(
    runningFrame,
    /● Guide running · http:\/\/127\.0\.0\.1:4173/,
  );
  assert.match(runningFrame, /Stop Guide/);

  for (let index = 0; index < 2; index += 1) {
    instance.stdin.write('\u001B[B');
    await tick();
  }
  assert.match(instance.lastFrame() ?? '', /› Stop Guide/);
  instance.stdin.write('\r');
  await tick();

  assert.equal(stops, 1);
  assert.doesNotMatch(instance.lastFrame() ?? '', /● Guide running/);
  assert.match(instance.lastFrame() ?? '', /Guide stopped\./);
  instance.unmount();
});

test('Guide starts the local site and keeps its status visible after opening', async () => {
  let starts = 0;
  const appProcesses = {
    guide: {
      running: false,
      url: undefined,
      start: async () => {
        starts += 1;
        return 'http://127.0.0.1:4321';
      },
      stop: async () => undefined,
    },
    launchEditor: async () => undefined,
    stopAll: async () => undefined,
  } as unknown as ApplicationProcesses;
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  instance.stdin.write('\u001B[B');
  await tick();
  instance.stdin.write('\r');
  await tick();
  await tick();

  assert.equal(starts, 1);
  assert.match(
    instance.lastFrame() ?? '',
    /● Guide running · http:\/\/127\.0\.0\.1:4321/,
  );
  instance.unmount();
});

test('available update is announced and requires dashboard confirmation', async () => {
  let installed = false;
  const state: UpdateState = {
    status: 'available',
    version: '0.8.1',
    candidate: {
      version: '0.8.1',
      sourcePath: 'feed/lumen.msi',
      artifact: {
        platform: 'win32',
        arch: 'x64',
        kind: 'msi',
        path: 'lumen.msi',
        size: 1,
        sha256: '0'.repeat(64),
      },
    },
  };
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates(state, () => {
        installed = true;
      })}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  assert.match(instance.lastFrame() ?? '', /Update available · v0\.8\.1/);

  for (let index = 0; index < 3; index += 1) {
    instance.stdin.write('\u001B[B');
    await tick();
  }
  instance.stdin.write('\r');
  await tick();
  assert.match(instance.lastFrame() ?? '', /Install v0\.8\.1\?/);
  assert.equal(installed, false);

  instance.stdin.write('n');
  await tick();
  assert.equal(installed, false);
  assert.match(instance.lastFrame() ?? '', /Update cancelled/);
  instance.unmount();
});

test('signed-in dashboard flows from the home list to a complete live snapshot', async context => {
  const actions: string[] = [];
  let liveHandlers: HomeLiveStreamHandlers | undefined;
  let streamStops = 0;
  const home = {
    id: 'home-1',
    householdId: 'household-1',
    name: 'Main Property',
    role: 'owner' as const,
    lifecycle: 'shadow' as const,
    worldRevision: 1,
    configRevision: 2,
    eventSequence: 3,
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:01.000Z',
  };
  const control = {
    endpoint: 'https://control.example.test',
    authenticated: async () => true,
    listHomes: async () => [home],
    selectHome: async () => home,
    discoverCameras: async () => {
      actions.push('cameras');
      return {
        cameras: [],
        discoveryState: 'complete',
        source: 'local_edge' as const,
      };
    },
    lightCandidates: async () => {
      actions.push('lights');
      return {
        lights: [],
        source: 'local_edge' as const,
        edgeEndpoint: 'https://edge.example.test:7341',
      };
    },
    createMobilePairing: async () => {
      actions.push('mapping');
      return {
        homeId: home.id,
        endpoint: 'https://edge.example.test:7341',
        pairingId: 'pairing-1',
        pairingCode: 'ABCD-EFGH',
        expiresAt: '2026-07-20T00:10:00.000Z',
        edgeFingerprint: 'a'.repeat(64),
      };
    },
    clearOccupancy: async (sectionId: string) => {
      actions.push(`occupancy:${sectionId}`);
      return {
        sectionId,
        homeId: home.id,
        requestId: 'reconciliation-request',
        requestedCount: 0,
        status: 'queued' as const,
      };
    },
    setHomeLifecycle: async (lifecycle: 'shadow' | 'active') => {
      actions.push(`lifecycle:${lifecycle}`);
      return {...home, lifecycle};
    },
    streamHome: (
      homeId: string,
      _initialSnapshot: RuntimeSnapshot,
      handlers: HomeLiveStreamHandlers,
    ) => {
      actions.push(`stream:${homeId}`);
      liveHandlers = handlers;
      handlers.onState?.('live');
      return {
        stop: () => {
          streamStops += 1;
        },
      };
    },
    homeStatus: async () => ({
      homeId: home.id,
      worldRevision: home.worldRevision,
      configRevision: home.configRevision,
      eventSequence: home.eventSequence,
      lifecycle: home.lifecycle,
      home,
      edge: {
        id: 'edge-1',
        homeId: home.id,
        state: 'online',
        lastSeenAt: home.updatedAt,
        leaseExpiresAt: home.updatedAt,
        version: '0.9.0',
        architecture: 'linux-arm64',
      },
      cameras: [],
      occupancy: [
        {
          sectionId: 'section-hall',
          homeId: home.id,
          name: 'Hall',
          kind: 'indoor',
          classification: 'indoor',
          count: 1,
          confidence: 'uncertain',
          inferredOccupancyEnabled: true,
          updatedAt: home.updatedAt,
        },
      ],
      zones: [],
      lights: [
        {
          id: 'light-1',
          homeId: home.id,
          displayName: 'Kitchen',
          entityId: 'light.kitchen',
          classification: 'indoor',
          zoneIds: [],
          inferredOccupancyEligible: false,
          managed: false,
          desiredOn: true,
          reportedState: 'off',
          connected: true,
          overrideMode: 'auto',
          lastReason: null,
          observedAt: home.updatedAt,
        },
      ],
    }),
  } as unknown as ManagedHomeClient;
  const instance = render(
    <Dashboard
      version="0.9.0"
      updates={updates({status: 'current', version: '0.9.0'})}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      control={control}
      noColor
    />,
  );
  await tick();
  await tick();
  assert.match(instance.lastFrame() ?? '', /Homes/);
  assert.match(instance.lastFrame() ?? '', /Main Property · shadow/);
  instance.stdin.write('\r');
  await tick();
  await tick();
  await tick();
  await tick();
  assert.match(instance.lastFrame() ?? '', /edge online/);
  assert.match(
    instance.lastFrame() ?? '',
    /Kitchen · actual off · desired on · auto/,
  );
  assert.match(instance.lastFrame() ?? '', /live live/);
  const streamed = await control.homeStatus(home.id);
  liveHandlers?.onSnapshot({
    ...streamed,
    lights: streamed.lights.map((light) => ({
      ...light,
      reportedState: 'on' as const,
    })),
  });
  await tick();
  await tick();
  await tick();
  assert.match(
    instance.lastFrame() ?? '',
    /Kitchen · actual on · desired on · auto/,
  );
  const originalHomeStatus = control.homeStatus.bind(control);
  const refresh = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => refresh.promise;
  instance.stdin.write('r');
  await tick();
  const newer: RuntimeSnapshot = {
    ...streamed, eventSequence: 8, worldRevision: 4, configRevision: 5,
    lights: streamed.lights.map(light => ({...light, reportedState: 'on'})),
  };
  liveHandlers?.onSnapshot(newer);
  refresh.resolve(streamed);
  for (let index = 0; index < 4; index++) await tick();
  assert.match(instance.lastFrame() ?? '', /Kitchen · actual on · desired on · auto/);
  for (const counter of ['eventSequence', 'worldRevision', 'configRevision'] as const) {
    liveHandlers?.onSnapshot({...newer, [counter]: newer[counter] - 1, lights: streamed.lights});
    await tick();
    await tick();
    assert.match(instance.lastFrame() ?? '', /Kitchen · actual on · desired on · auto/, counter);
  }
  control.homeStatus = originalHomeStatus;
  assert.match(
    instance.lastFrame() ?? '',
    /C cameras · L lights · M map · O reconcile · A active\/shadow/,
  );

  for (const key of ['c', 'l', 'm', 'o', 'a', 'y']) {
    instance.stdin.write(key);
    await tick();
    await tick();
    if (key === 'o') {
      assert.match(instance.lastFrame() ?? '', /Reconciliation requested for Hall/);
      assert.doesNotMatch(instance.lastFrame() ?? '', /Reconciled Hall/);
    }
  }
  assert.deepEqual(actions, [
    'stream:home-1',
    'cameras',
    'lights',
    'mapping',
    'occupancy:section-hall',
    'lifecycle:active',
  ]);
  assert.match(instance.lastFrame() ?? '', /Activation requested. Current property state is shown above/);
  assert.doesNotMatch(instance.lastFrame() ?? '', /physical automation is active/);
  instance.stdin.write('s');
  await tick();
  assert.equal(streamStops, 1);
  instance.stdin.write('\r');
  await tick();
  await tick();
  await tick();
  await tick();
  liveHandlers?.onError?.(new Error('Network interrupted.'));
  await tick();
  await tick();
  assert.match(instance.lastFrame() ?? '', /Kitchen/);
  liveHandlers?.onError?.(new ControlPlaneError(403, 'home_access_lost', 'Property access ended.'));
  await context.waitFor(() => {
    assert.doesNotMatch(instance.lastFrame() ?? '', /Kitchen|Main Property/);
    assert.match(instance.lastFrame() ?? '', /Property access ended/);
    assert.equal(streamStops, 2);
  });
  instance.unmount();
  assert.equal(streamStops, 2);
});
