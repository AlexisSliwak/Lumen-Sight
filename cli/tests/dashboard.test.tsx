import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {cleanup, render} from 'ink-testing-library';
import {Dashboard, type DashboardProps} from '../dashboard.js';
import type {HomeSummary, RuntimeSnapshot} from '../../shared/contracts.js';
import {ControlPlaneError} from '../services/control-plane.js';
import type {DoctorReport} from '../services/diagnostics.js';
import type {HomeLiveStreamHandlers} from '../services/home-live-stream.js';
import type {ApplicationProcesses} from '../services/processes.js';
import {UnreadableSessionError} from '../services/session-store.js';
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

test('current dashboard renders a grey disabled latest-version update row', async context => {
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await context.waitFor(() => assert.match(instance.lastFrame() ?? '', /Already at the latest version/));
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

test('unavailable dashboard disables Update without claiming the install is current', async context => {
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
  await context.waitFor(() => assert.match(instance.lastFrame() ?? '', /Update status unavailable/));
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

test('available update is announced and requires dashboard confirmation', async context => {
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
  await context.waitFor(() => assert.match(instance.lastFrame() ?? '', /Update available · v0\.8\.1/));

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

const mainHome: HomeSummary = {
  id: 'home-1',
  householdId: 'household-1',
  name: 'Main Property',
  role: 'owner',
  lifecycle: 'shadow',
  worldRevision: 1,
  configRevision: 2,
  eventSequence: 3,
  createdAt: '2026-07-20T00:00:00.000Z',
  updatedAt: '2026-07-20T00:00:01.000Z',
};

function runtime(home: HomeSummary): RuntimeSnapshot {
  return {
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
  };
}

async function managedDashboard(homes: readonly HomeSummary[] = [mainHome]) {
  const actions: string[] = [];
  const reviews: unknown[] = [];
  const reads: string[] = [];
  const streams: HomeLiveStreamHandlers[] = [];
  const stops: string[] = [];
  const appProcesses = processes();
  appProcesses.stopAll = async () => { actions.push('exit'); };
  function selected(id?: string) {
    const home = homes.find(item => item.id === id);
    assert.ok(home, 'Every request must name a listed property');
    return home;
  }
  const control: NonNullable<DashboardProps['control']> = {
    endpoint: 'https://control.example.test',
    authenticated: async () => true,
    listHomes: async () => {
      reads.push('list');
      return homes;
    },
    selectHome: async id => {
      reads.push(`select:${id}`);
      return selected(id);
    },
    homeStatus: async id => {
      reads.push(`status:${id}`);
      return runtime(selected(id));
    },
    streamHome: (id, initial, handlers) => {
      assert.equal(initial.homeId, id);
      actions.push(`stream:${id}`);
      streams.push(handlers);
      handlers.onState?.('live');
      return {stop: () => { stops.push(id); }};
    },
    discoverCameras: async id => {
      actions.push(`cameras:${id}`);
      return {cameras: [], discoveryState: 'complete', source: 'local_edge'};
    },
    lightCandidates: async id => {
      actions.push(`lights:${id}`);
      return {lights: [], source: 'local_edge', edgeEndpoint: 'https://edge.example.test:7341'};
    },
    createMobilePairing: async id => {
      actions.push(`mapping:${id}`);
      return {
        homeId: selected(id).id,
        endpoint: 'https://edge.example.test:7341',
        pairingId: 'pairing-1',
        pairingCode: 'ABCD-EFGH',
        expiresAt: '2026-07-20T00:10:00.000Z',
        edgeFingerprint: 'a'.repeat(64),
      };
    },
    setLight: async (lightId, mode, id, revision, reviewedMode) => {
      actions.push(`mode:${id}:${lightId}:${mode}:${revision}:${reviewedMode}`);
      const [light] = runtime(selected(id)).lights;
      assert.ok(light);
      return {...light, id: lightId, overrideMode: mode};
    },
    resumeAuto: async (lightId, id, revision, reviewedMode) => {
      actions.push(`mode:${id}:${lightId}:auto:${revision}:${reviewedMode}`);
      const [light] = runtime(selected(id)).lights;
      assert.ok(light);
      return {...light, id: lightId, overrideMode: 'auto'};
    },
    clearOccupancy: async (sectionId, id, review) => {
      reviews.push(review);
      actions.push(`occupancy:${id}:${sectionId}`);
      return {
        sectionId,
        homeId: selected(id).id,
        requestId: 'reconciliation-request',
        requestedCount: 0,
        status: 'queued',
      };
    },
    setHomeLifecycle: async (lifecycle, id, revision, worldRevision) => {
      reviews.push({lifecycle, revision, worldRevision});
      actions.push(`lifecycle:${id}:${lifecycle}:${revision}`);
      return {...selected(id), lifecycle};
    },
  };
  const instance = render(
    <Dashboard
      version="0.9.0"
      updates={updates({status: 'current', version: '0.9.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
      control={control}
      noColor
    />,
  );
  const frame = () => instance.lastFrame() ?? '';
  // The test terminal supplies a width only. Do not inherit the runner's height.
  Object.defineProperty(instance.stdout, 'rows', {value: 24, configurable: true});
  instance.stdout.emit('resize');
  async function press(...keys: string[]) {
    for (const key of keys) {
      instance.stdin.write(key);
      // Opening a home includes two reads, a render and the stream effect.
      for (let turn = 0; turn < 4; turn++) await tick();
    }
  }
  function stream() {
    const current = streams.at(-1);
    assert.ok(current, 'Expected a live subscription');
    return current;
  }
  await tick();
  await tick();
  return {instance, frame, press, control, actions, reviews, reads, stops, stream};
}

test('signed-in dashboard keeps the newest live snapshot and stops on access loss', async context => {
  const {instance, frame, press, control, actions, stops, stream} = await managedDashboard();
  assert.match(frame(), /Homes/);
  assert.match(frame(), /Main Property · shadow/);
  await press('\r');
  assert.match(frame(), /edge online/);
  assert.match(frame(), /Kitchen · reported off · desired on · auto/);
  assert.match(frame(), /Live updates connected/);
  const streamed = runtime(mainHome);
  stream().onSnapshot({
    ...streamed,
    lights: streamed.lights.map(light => ({...light, reportedState: 'on'})),
  });
  await tick();
  await tick();
  assert.match(frame(), /Kitchen · reported on · desired on · auto/);
  const originalHomeStatus = control.homeStatus;
  const refresh = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => refresh.promise;
  await press('r');
  const newer: RuntimeSnapshot = {
    ...streamed, eventSequence: 8, worldRevision: 4, configRevision: 5,
    lights: streamed.lights.map(light => ({...light, reportedState: 'on'})),
  };
  stream().onSnapshot(newer);
  refresh.resolve(streamed);
  for (let index = 0; index < 4; index++) await tick();
  assert.match(frame(), /Kitchen · reported on · desired on · auto/);
  for (const counter of ['eventSequence', 'worldRevision', 'configRevision'] as const) {
    stream().onSnapshot({...newer, [counter]: newer[counter] - 1, lights: streamed.lights});
    await tick();
    await tick();
    assert.match(frame(), /Kitchen · reported on · desired on · auto/, counter);
  }
  control.homeStatus = async () => newer;
  assert.match(frame(), /C discover cameras.*L light candidates.*M pair phone/);

  await press('c', 'l', 'm');
  assert.match(frame(), /ABCD-EFGH/);
  await press('o');
  assert.match(frame(), /Clear.*Hall/);
  assert.doesNotMatch(frame(), /ABCD-EFGH/);
  await press('y');
  assert.match(frame(), /Reconciliation requested for Hall/);
  assert.doesNotMatch(frame(), /Reconciled Hall/);
  await press('a', 'y');
  assert.deepEqual(actions, [
    'stream:home-1',
    'cameras:home-1',
    'lights:home-1',
    'mapping:home-1',
    'occupancy:home-1:section-hall',
    'lifecycle:home-1:active:5',
  ]);
  assert.match(frame(), /Activation requested/);
  assert.doesNotMatch(frame(), /physical automation is active/i);
  await press('s');
  assert.deepEqual(stops, [mainHome.id]);
  control.homeStatus = originalHomeStatus;
  await press('\r');
  stream().onError?.(new Error('Network interrupted.'));
  await tick();
  await tick();
  assert.match(frame(), /Kitchen/);
  assert.match(frame(), /Network interrupted/);
  stream().onError?.(new ControlPlaneError(403, 'home_access_lost', 'Property access ended.'));
  await context.waitFor(() => {
    assert.doesNotMatch(frame(), /Kitchen|Main Property/);
    assert.match(frame(), /Property access ended/);
    assert.deepEqual(stops, [mainHome.id, mainHome.id]);
  });
  instance.unmount();
  assert.equal(stops.length, 2);
});

test('empty property list reaches local tools and can retry without restarting', async () => {
  const {frame, press, control, actions, reads} = await managedDashboard([]);
  assert.match(frame(), /No managed homes/);
  assert.match(frame(), /T tools/);
  assert.doesNotMatch(frame(), /Enter (manage|open)/i);
  await press('t');
  assert.match(frame(), /Open Home Model/);
  assert.match(frame(), /H homes/);
  await press('h');
  assert.match(frame(), /No managed homes/);
  assert.deepEqual(reads, ['list']);
  control.listHomes = async () => [mainHome];
  await press('r');
  assert.match(frame(), /› Main Property/);
  assert.deepEqual(actions, []);
});

test('selection survives a failed status read and sign-out clears the cached list', async context => {
  const {frame, press, control, actions, reads} = await managedDashboard();
  const read = control.homeStatus;
  control.homeStatus = async () => { throw new Error('Coordinator offline'); };
  await press('\r');
  await context.waitFor(() => assert.match(frame(), /Home selected. Unable to load status · Coordinator offline/));
  assert.match(frame(), /› Main Property/);
  assert.deepEqual(actions, []);
  control.authenticated = async () => false;
  await press('r');
  await context.waitFor(() => assert.match(frame(), /Sign in/));
  assert.doesNotMatch(frame(), /Main Property|home-1|Coordinator offline/);
  control.authenticated = async () => true;
  control.homeStatus = read;
  await press('h');
  await context.waitFor(() => assert.match(frame(), /› Main Property/));
  await press('\r');
  await context.waitFor(() => assert.match(frame(), /Live updates connected/));
  assert.deepEqual(reads, ['list', 'select:home-1', 'list', 'select:home-1', 'status:home-1']);
});

test('denied home selection clears cached access while a refused action leaves viewer access intact', async () => {
  const {frame, press, control, actions} = await managedDashboard();
  const select = control.selectHome;
  control.selectHome = async () => { throw new ControlPlaneError(403, 'forbidden', 'Access denied.'); };
  await press('\r');
  assert.doesNotMatch(frame(), /Main Property|home-1/);
  assert.match(frame(), /H homes/);
  assert.deepEqual(actions, []);
  control.selectHome = select;
  await press('h', '\r');
  control.createMobilePairing = async () => { throw new ControlPlaneError(403, 'forbidden', 'Owner required.'); };
  await press('m');
  assert.match(frame(), /Owner required/);
  assert.match(frame(), /Main Property/);
  assert.match(frame(), /Kitchen/);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('search and paging select by property ID, including duplicate names and a reordered refresh', async context => {
  const homes = Array.from({length: 40}, (_, index) => ({
    ...mainHome, name: 'Cottage', id: 'cottage-' + index,
  }));
  const {instance, frame, press, control, actions, reads, stream, stops} = await managedDashboard(homes);
  Object.defineProperty(instance.stdout, 'rows', {value: 15});
  instance.stdout.emit('resize');
  await tick();
  await press('\u001B[F');
  assert.match(frame(), /cottage-39/);
  assert.ok(frame().split('\n').length <= 15);
  await press('\u001B[5~');
  assert.doesNotMatch(frame(), /› .*cottage-39/);
  await press('\u001B[H', '\u001B[A');
  assert.match(frame(), /cottage-39/);
  await press('/', 'Q', '\r');
  assert.match(frame(), /No matching homes/);
  assert.deepEqual(actions, []);
  await press('\u007F', 'COTTAGE-27');
  assert.match(frame(), /1 of 40/);
  assert.deepEqual(reads, ['list']);
  await press('\r');
  assert.deepEqual(reads, ['list', 'select:cottage-27', 'status:cottage-27']);
  const firstStream = stream();
  await press('s');
  assert.deepEqual(stops, ['cottage-27']);
  control.listHomes = async () => { throw new Error('Coordinator offline'); };
  await press('r');
  assert.match(frame(), /Last known/);
  assert.match(frame(), /Coordinator offline/);
  control.listHomes = async () => homes.toReversed();
  await press('r');
  assert.doesNotMatch(frame(), /Coordinator offline/);
  assert.match(frame(), /cottage-27/);
  await press('\r', 's', '/', 'cottage-2', '\u001B');
  await context.waitFor(() => assert.doesNotMatch(frame(), /Search homes/));
  await press('\u001B[H', '\r');
  firstStream.onSnapshot(runtime(mainHome));
  firstStream.onError?.(new ControlPlaneError(403, 'home_access_lost', 'Old property revoked.'));
  await tick();
  assert.match(frame(), /cottage-39/);
  assert.doesNotMatch(frame(), /Old property revoked|Main Property/);
  assert.deepEqual(actions, ['stream:cottage-27', 'stream:cottage-27', 'stream:cottage-39']);
});

test('local filters distinguish issues from overrides and update in place across outages', async () => {
  const {frame, press, stream, actions, reads} = await managedDashboard();
  await press('\r');
  const base = runtime(mainHome);
  const [fixture] = base.lights;
  assert.ok(fixture);
  const camera = {
    id: 'camera-1', name: 'Entry', homeId: base.homeId, state: 'online',
    sourceKind: 'onvif', profile: 'T', calibrated: true,
    reprojectionError: null, cloudInferenceEnabled: false, inferenceFps: 0, lastFrameAt: null,
  } as const;
  const snapshot: RuntimeSnapshot = {
    ...base,
    lifecycle: 'active', lifecycleStatus: 'queued', appliedLifecycle: 'shadow',
    cameras: [
      {...camera, calibrationStatus: 'rejected'},
      {...camera, id: 'camera-2', name: 'Porch', lastFrameAt: mainHome.updatedAt, calibrationStatus: 'rejected'},
      {...camera, id: 'camera-3', name: 'Patio', lastFrameAt: mainHome.updatedAt, calibrated: false},
    ],
    lights: [
      fixture,
      {...fixture, id: 'desk', displayName: 'Desk', entityId: 'light.desk', reportedState: 'on', overrideMode: 'forced_on'},
      {...fixture, id: 'door', displayName: 'Door', entityId: 'light.door', reportedState: 'unknown', overrideMode: 'external_override'},
      {...fixture, id: 'stair', displayName: 'Stair', entityId: 'light.stair', connected: false},
    ],
    zones: [{homeId: base.homeId, id: 'study', name: 'Study', sectionId: null,
      transition: 'pending_off', active: true, reasons: ['direct_visibility']}],
  };
  stream().onSnapshot(snapshot);
  await tick();
  await tick();
  assert.match(frame(), /Requested active \(queued\)/);
  assert.match(frame(), /[Aa]pplied shadow/);
  assert.match(frame(), /7 issues.*2 overrides/);
  assert.match(frame(), /Study.*pending off.*direct visibility/);
  assert.match(frame(), /Desk.*forced on/);
  assert.doesNotMatch(frame(), /forced_on|external_override/);
  await press('i');
  assert.match(frame(), /Issues only/);
  assert.doesNotMatch(frame(), /Desk|Study/);
  assert.match(frame(), /No frame reported · Camera · Entry/);
  assert.match(frame(), /Review calibration · Camera · Porch/);
  for (const issue of ['Needs calibration', 'Check room', 'Disconnected', 'Mismatch', 'No reading']) {
    assert.ok(frame().includes(issue), issue);
  }
  await press('v');
  assert.match(frame(), /Overrides only/);
  assert.match(frame(), /Desk.*forced on/);
  assert.match(frame(), /Door.*external override/);
  assert.doesNotMatch(frame(), /Entry|Kitchen|Study|Stair/);
  stream().onState?.('reconnecting');
  await tick();
  await tick();
  assert.match(frame(), /Last known.*reconnecting/i);
  assert.match(frame(), /Door.*external override/);
  stream().onState?.('live');
  stream().onSnapshot({...base, lights: [], occupancy: []});
  await tick();
  await tick();
  assert.match(frame(), /No manual overrides/);
  assert.doesNotMatch(frame(), /Last known|Door|Desk/);
  await press('i');
  assert.match(frame(), /No issues/);
  await press('i');
  assert.match(frame(), /No readings/);
  stream().onSnapshot({...base, edge: {...base.edge, state: 'offline'}});
  await tick();
  await tick();
  assert.match(frame(), /Last known/);
  assert.match(frame(), /edge offline/);
  assert.deepEqual(actions, ['stream:home-1']);
  assert.deepEqual(reads, ['list', 'select:home-1', 'status:home-1']);
});

test('occupancy confirmation stays bound to the reviewed room across live changes', async () => {
  const {frame, press, actions, stream, control} = await managedDashboard();
  await press('\r');
  const base = runtime(mainHome);
  const [hall] = base.occupancy;
  assert.ok(hall);
  const den = {...hall, sectionId: 'den', name: 'Den', count: 2};
  stream().onSnapshot({...base, occupancy: [hall, den]});
  await tick();
  await tick();
  await press('\u001B[B', 'o');
  assert.match(frame(), /Clear.*Den.*2/);
  await press('n');
  assert.deepEqual(actions, ['stream:home-1']);
  await press('o');
  const updated = {...base, occupancy: [{...den, count: 1}, hall]};
  stream().onSnapshot(updated);
  control.homeStatus = async () => updated;
  await tick();
  await press('y');
  assert.match(frame(), /changed/i);
  assert.deepEqual(actions, ['stream:home-1']);
  await press('o', 'y');
  assert.deepEqual(actions, ['stream:home-1', 'occupancy:home-1:den']);
});

test('a replaced world invalidates a pending count correction without changing the count', async () => {
  const {frame, press, stream, actions} = await managedDashboard();
  await press('\r', 'o');
  assert.match(frame(), /Clear occupancy in Hall/);
  stream().onSnapshot(runtime({...mainHome, worldRevision: 2}));
  await press('y');
  assert.match(frame(), /property model changed/);
  assert.match(frame(), /Hall · 1 person · uncertain/);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('confirmation checks the scoped property even when the stream misses a change', async () => {
  const base = runtime(mainHome);
  const [hall] = base.occupancy;
  assert.ok(hall);
  const cases: ['a' | 'o', RuntimeSnapshot][] = [
    ['a', runtime({...mainHome, worldRevision: 2})],
    ['a', runtime({...mainHome, eventSequence: 2})],
    ['a', runtime({...mainHome, lifecycle: 'degraded'})],
    ['a', runtime({...mainHome, role: 'manager'})],
    ['a', {...base, edge: {...base.edge, id: 'another-edge'}}],
    ['o', {...base, occupancy: [{...hall, count: 2}]}],
    ['o', {...base, occupancy: [{...hall, coverage: 'covered'}]}],
    ['o', {...base, occupancy: [{...hall, coverage: 'blind', inferredOccupancyEnabled: false}]}],
    ['o', {...base, occupancy: [{...hall, confidence: 'confirmed'}]}],
    ['o', {...base, occupancy: [{...hall, sectionId: 'other'}]}],
    ['o', runtime({...mainHome, configRevision: 3})],
    ['o', runtime({...mainHome, eventSequence: 2})],
    ['o', runtime({...mainHome, role: 'manager'})],
    ['o', runtime({...mainHome, id: 'another-home'})],
  ];
  for (const [key, changed] of cases) {
    const {instance, frame, press, stream, actions, control} = await managedDashboard();
    await press('\r', key);
    stream().onState?.('reconnecting');
    control.homeStatus = async id => {
      assert.equal(id, mainHome.id);
      return changed;
    };
    await press('y');
    assert.deepEqual(actions, ['stream:home-1']);
    assert.match(frame(), /changed/i);
    assert.doesNotMatch(frame(), /Enter confirm|another-home/);
    instance.unmount();
  }
});

test('covered sections explain why count correction is unavailable in terminal details', async () => {
  const {press, control, frame, actions} = await managedDashboard();
  const base = runtime(mainHome);
  control.homeStatus = async () => ({...base, occupancy: base.occupancy.map(row => ({...row, coverage:'covered'}))});
  await press('\r', '/', 'section-hall', '\r', '\r', 'o');
  assert.match(frame(), /Only blind sections/);
  assert.doesNotMatch(frame(), /Clear occupancy|Enter confirm|O reconcile/i);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('a failed check keeps the reviewed action available for an explicit retry', async () => {
  const {press, frame, actions, reviews, stream, control} = await managedDashboard();
  await press('\r', 'o');
  stream().onError?.(new Error('Live updates interrupted.'));
  const read = control.homeStatus;
  control.homeStatus = async () => { throw new Error('Network down'); };
  await press('\r');
  assert.deepEqual(actions, ['stream:home-1']);
  assert.match(frame(), /Network down/);
  assert.match(frame(), /not sent/i);
  assert.match(frame(), /Clear occupancy in Hall/);
  control.homeStatus = read;
  await press('y');
  assert.deepEqual(reviews, [{count: 1, worldRevision: 1, edgeId: 'edge-1'}]);
  assert.deepEqual(actions, ['stream:home-1', 'occupancy:home-1:section-hall']);
  assert.match(frame(), /Reconciliation requested for Hall/);
  assert.doesNotMatch(frame(), /Enter confirm|Network down/);
});

test('a live update during the confirmation read cancels the stale action', async context => {
  const {press, frame, stream, actions, control} = await managedDashboard();
  await press('\r', 'a');
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => pending.promise;
  await press('y');
  stream().onSnapshot(runtime({...mainHome, worldRevision: 2, eventSequence: 4}));
  pending.resolve(runtime(mainHome));
  await context.waitFor(() => assert.doesNotMatch(frame(), /Working|Checking/));
  assert.deepEqual(actions, ['stream:home-1']);
  assert.match(frame(), /property model changed/);
});

test('a delayed confirmation read cannot restore controls removed by a resync', async context => {
  const {press, frame, stream, actions, control} = await managedDashboard();
  await press('\r', 'a');
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => pending.promise;
  await press('y');
  stream().onState?.('resyncing');
  stream().onSnapshot(runtime({...mainHome, role: 'viewer', eventSequence: 4}));
  stream().onState?.('reconnecting');
  await context.waitFor(() => assert.match(frame(), /viewer/));
  pending.resolve(runtime(mainHome));
  await context.waitFor(() => assert.match(frame(), /access changed/));
  assert.match(frame(), /viewer/);
  assert.doesNotMatch(frame(), /A activate|M pair phone|O reconcile/);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('repeated confirmation keys start only one check and one reconciliation', async context => {
  const {instance, press, frame, actions, control} = await managedDashboard();
  await press('\r', 'o');
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  let checks = 0;
  control.homeStatus = async () => {
    if (actions.length === 1) checks++;
    return pending.promise;
  };
  instance.stdin.write('y');
  instance.stdin.write('\r');
  await context.waitFor(() => assert.match(frame(), /Checking current property/));
  pending.resolve(runtime(mainHome));
  await context.waitFor(() => assert.match(frame(), /Reconciliation requested/));
  assert.equal(checks, 1);
  assert.deepEqual(actions, ['stream:home-1', 'occupancy:home-1:section-hall']);
});

test('live reconciliation results follow the accepted correction, including after a failed follow-up read', async () => {
  const {press, frame, stream, control} = await managedDashboard();
  await press('\r', 'o');
  const base = runtime(mainHome);
  const clear = control.clearOccupancy;
  const correction = {sectionId: 'section-hall', correctionId: 'x'.repeat(43), requestedCount: 0,
    worldRevision: base.worldRevision};
  control.clearOccupancy = async (...args) => {
    const receipt = await clear(...args);
    control.homeStatus = async () => { throw new Error('Offline'); };
    return {...receipt, correctionId: correction.correctionId, cleanupWarning: 'Retry key cleanup failed.'};
  };
  await press('y');
  assert.match(frame(), /Reconciliation requested for Hall/);
  stream().onSnapshot({...base, eventSequence: base.eventSequence + 1, occupancyCorrections: [
    {...correction, status: 'rejected'},
    {...correction, correctionId: 'y'.repeat(43), status: 'applied'},
  ]});
  await tick();
  await tick();
  assert.match(frame(), /Controller rejected the correction to 0/);
  assert.match(frame(), /Retry key cleanup failed/);
  assert.match(frame(), /Hall · 1 person/);
  assert.doesNotMatch(frame(), /Awaiting edge|Controller applied/);
  stream().onSnapshot({...base, eventSequence: base.eventSequence + 2, occupancyCorrections: []});
  await tick();
  await tick();
  assert.match(frame(), /result unconfirmed/i);
  assert.doesNotMatch(frame(), /Awaiting edge|Controller applied/);
});

test('a queued count correction keeps its cleanup warning even if the follow-up read fails', async () => {
  const {press, frame, actions, control} = await managedDashboard();
  await press('\r', 'o');
  const clear = control.clearOccupancy;
  control.clearOccupancy = async (...args) => {
    const receipt = await clear(...args);
    control.homeStatus = async () => { throw new Error('Offline'); };
    return {...receipt, cleanupWarning: 'Unable to clear the local retry key.'};
  };
  await press('y');
  assert.match(frame(), /Reconciliation requested for Hall/);
  assert.match(frame(), /Unable to clear the local retry key/);
  assert.match(frame(), /Refresh failed · Offline/);
  assert.doesNotMatch(frame(), /Unable to reconcile|Command not sent/);
  assert.deepEqual(actions, ['stream:home-1', 'occupancy:home-1:section-hall']);
});

test('an unreadable session after validation shows generic acceptance without prior property data', async () => {
  const {press, frame, control} = await managedDashboard();
  await press('\r', 'o');
  control.clearOccupancy = async () => {
    throw new UnreadableSessionError('Request accepted. Unlock secure storage to clear the local retry key.');
  };
  await press('y');
  assert.match(frame(), /Request accepted.*retry key/);
  assert.doesNotMatch(frame(), /Main Property|home-1|Hall|Kitchen|Unable to reconcile/);
});

test('rejected access after acceptance keeps a generic receipt and clears property details', async context => {
  const {press, frame, actions, stops, control} = await managedDashboard();
  await press('\r', 'm');
  assert.match(frame(), /ABCD-EFGH/);
  control.homeStatus = async () => {
    if (actions.at(-1)?.startsWith('occupancy:')) {
      throw new ControlPlaneError(403, 'home_access_lost', 'Access to Main Property ended.');
    }
    return runtime(mainHome);
  };
  await press('o', 'y');
  await context.waitFor(() => assert.deepEqual(stops, ['home-1']));
  assert.equal(actions.at(-1), 'occupancy:home-1:section-hall');
  assert.match(frame(), /Command accepted/);
  assert.match(frame(), /access/i);
  assert.doesNotMatch(frame(), /Main Property|home-1|Hall|Kitchen|ABCD-EFGH|Reconciliation requested/);
});

test('access loss on the stream fences a late confirmation check or follow-up read', async context => {
  for (const accepted of [false, true]) {
    const {instance, press, frame, stream, actions, stops, control} = await managedDashboard();
    await press('\r', 'a');
    const pending = Promise.withResolvers<RuntimeSnapshot>();
    control.homeStatus = async () => accepted && actions.length === 1 ? runtime(mainHome) : pending.promise;
    await press('y');
    stream().onError?.(new ControlPlaneError(401, 'session_ended', 'Session ended.'));
    await context.waitFor(() => assert.deepEqual(stops, ['home-1']));
    pending.resolve(runtime(mainHome));
    await tick();
    await tick();
    assert.equal(frame().includes('Command accepted.'), accepted);
    assert.doesNotMatch(frame(), /Main Property|home-1|Kitchen|Activation requested/);
    assert.deepEqual(actions, accepted ? ['stream:home-1', 'lifecycle:home-1:active:2'] : ['stream:home-1']);
    instance.unmount();
  }
});

test('activation requires a current review and keeps its receipt if refresh fails', async context => {
  const {frame, press, actions, reviews, stream, control} = await managedDashboard();
  await press('\r', 'a', 'n');
  assert.match(frame(), /Activation cancelled/);
  assert.doesNotMatch(frame(), /shadow mode remains active/i);
  await press('a');
  stream().onSnapshot({...runtime(mainHome), configRevision: 4});
  await tick();
  await press('y');
  assert.match(frame(), /changed/i);
  assert.deepEqual(actions, ['stream:home-1']);
  control.homeStatus = async () => {
    if (actions.length > 1) throw new Error('Network down');
    return runtime({...mainHome, configRevision: 4});
  };
  await press('a', '\r');
  assert.match(frame(), /Activation requested/);
  assert.match(frame(), /[Rr]efresh failed/);
  assert.match(frame(), /Network down/);
  assert.doesNotMatch(frame(), /Unable to activate|automation is active/);
  assert.deepEqual(actions, ['stream:home-1', 'lifecycle:home-1:active:4']);
  assert.deepEqual(reviews, [{lifecycle: 'active', revision: 4, worldRevision: 1}]);
  stream().onSnapshot(runtime({...mainHome, configRevision: 5, lifecycle: 'active'}));
  await context.waitFor(() => assert.match(frame(), /A request Shadow/));
  await press('a');
  assert.match(frame(), /Shadow mode requested/);
  assert.match(frame(), /[Rr]efresh failed/);
  assert.equal(actions.at(-1), 'lifecycle:home-1:shadow:5');
});

test('read-only roles and modified keys cannot issue management requests', async () => {
  const {frame, press, actions} = await managedDashboard([{...mainHome, role: 'viewer'}]);
  await press('\r');
  assert.match(frame(), /viewer/);
  assert.doesNotMatch(frame(), /A activate|M pair phone|O reconcile|L light candidates|C discover/i);
  await press('c', 'l', 'm', 'o', 'a', 'y');
  assert.deepEqual(actions, ['stream:home-1']);
  const manager = await managedDashboard([{...mainHome, role: 'manager'}]);
  await manager.press('\r', 'a', 'm', 'y', '\u0001', '\u000f');
  assert.deepEqual(manager.actions, ['stream:home-1']);
  await manager.press('c', 'l');
  assert.deepEqual(manager.actions, ['stream:home-1', 'cameras:home-1', 'lights:home-1']);
  assert.doesNotMatch(manager.frame(), /M pair phone|A activate/);
});

test('an in-flight refresh cannot restore a revoked property or disclose its pairing', async context => {
  const {frame, press, control, stream, stops} = await managedDashboard();
  await press('\r', 'm');
  assert.match(frame(), /ABCD-EFGH/);
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => pending.promise;
  await press('r');
  stream().onError?.(new ControlPlaneError(401, 'session_ended', 'Session ended.'));
  await context.waitFor(() => assert.deepEqual(stops, ['home-1']));
  pending.resolve(runtime(mainHome));
  await tick();
  await tick();
  assert.match(frame(), /Session ended/);
  assert.doesNotMatch(frame(), /Kitchen|Main Property|ABCD-EFGH|refreshed/);
});

test('find a reading by entity ID without dispatching shortcuts or restarting the stream', async context => {
  const {frame, press, stream, actions, reads} = await managedDashboard();
  await press('\r', '/', 'a', 'm', 'c', 'q');
  assert.match(frame(), /No matching readings/);
  assert.doesNotMatch(frame(), /Enable physical|ABCD-EFGH/);
  await press('\u001B');
  await context.waitFor(() => assert.doesNotMatch(frame(), /Search readings/));
  await press('i', '/', '\u001B[200~LIGHT.KITCHEN\u001B[201~');
  assert.match(frame(), /Issues only/);
  assert.match(frame(), /Kitchen · reported off/);
  assert.doesNotMatch(frame(), /Hall/);
  const base = runtime(mainHome);
  stream().onSnapshot({...base, lights: base.lights.map(light => ({...light, reportedState: 'on'}))});
  await context.waitFor(() => assert.match(frame(), /No matching readings/));
  await press('\u001B');
  await context.waitFor(() => assert.match(frame(), /Hall/));
  await press('i', '/', 'KITCHEN', '\r');
  assert.match(frame(), /› Fixture · Kitchen · reported on/);
  assert.doesNotMatch(frame(), /Search readings/);
  assert.deepEqual(actions, ['stream:home-1']);
  assert.deepEqual(reads, ['list', 'select:home-1', 'status:home-1']);
});

test('a role change during refresh limits controls without rolling back live readings', async context => {
  const {frame, press, stream, control, actions} = await managedDashboard();
  await press('\r');
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => pending.promise;
  await press('r');
  const high = runtime({...mainHome, eventSequence: 11, lifecycle: 'active'});
  stream().onSnapshot(high);
  pending.resolve(runtime({...mainHome, role: 'viewer'}));
  await context.waitFor(() => assert.match(frame(), /viewer/));
  // Incremental events can still carry the role inherited from the initial read.
  stream().onSnapshot({...high, eventSequence: 12});
  await press('a', 'c', 'm', 'o', 'y');
  assert.match(frame(), /Requested active/);
  assert.doesNotMatch(frame(), /A request Shadow|M pair phone|O reconcile/);
  assert.deepEqual(actions, ['stream:home-1']);
  control.homeStatus = async () => ({...high, eventSequence: 12});
  await press('r');
  assert.match(frame(), /A request Shadow/);
});

test('a promotion survives inherited stream roles until a new scoped read removes access', async context => {
  const viewer = {...mainHome, role: 'viewer'} as const;
  const {press, frame, actions, stream, control} = await managedDashboard([viewer]);
  await press('\r');
  assert.doesNotMatch(frame(), /A activate/);
  control.homeStatus = async () => runtime(mainHome);
  await press('r');
  assert.match(frame(), /A activate/);
  stream().onSnapshot(runtime({...viewer, eventSequence: 4, lifecycle: 'active'}));
  await context.waitFor(() => assert.match(frame(), /Requested active/));
  assert.match(frame(), /A request Shadow/);
  await press('c');
  assert.deepEqual(actions, ['stream:home-1', 'cameras:home-1']);
  stream().onState?.('resyncing');
  stream().onSnapshot(runtime({...viewer, eventSequence: 5}));
  stream().onState?.('reconnecting');
  await context.waitFor(() => assert.match(frame(), /viewer/));
  assert.doesNotMatch(frame(), /A activate|M pair phone|O reconcile/);
  await press('a', 'c', 'm', 'o', 'y');
  assert.deepEqual(actions, ['stream:home-1', 'cameras:home-1']);
});

test('a full terminal page keeps the focused fixture next to its ID and the action hints visible', async context => {
  const {instance, frame, press, stream, reads} = await managedDashboard([{...mainHome, lifecycle: 'active'}]);
  Object.defineProperty(instance.stdout, 'columns', {value: 80, configurable: true});
  instance.stdout.emit('resize');
  await press('\r');
  const base = runtime({...mainHome, lifecycle: 'active'});
  const [fixture] = base.lights;
  assert.ok(fixture);
  stream().onSnapshot({...base, lights: Array.from({length: 100}, (_, index) => ({
    ...fixture, displayName: 'Living Room Lamp ' + index, id: 'fixture-' + index,
    entityId: 'light.lamp_' + index, reportedState: 'on',
  }))});
  await context.waitFor(() => assert.match(frame(), /1\/101/));
  await press('\u001B[6~');
  assert.match(frame(), /› Fixture · Living Room Lamp (\d+).*\n\s+fixture-\1 · light.lamp_\1/);
  assert.match(frame(), /A request Shadow .* S switch home · Q exit/);
  assert.ok(frame().split('\n').length <= 24);
  await press('\u001B[F');
  assert.match(frame(), /101\/101/);
  assert.match(frame(), /› Fixture · Living Room Lamp 99/);
  Object.defineProperties(instance.stdout, {columns: {value: 60}, rows: {value: 20}});
  instance.stdout.emit('resize');
  await context.waitFor(() => assert.match(frame(), /A request Shadow .* S homes · Q exit/));
  assert.match(frame(), /› Fixture · Living Room Lamp 99/);
  assert.ok(frame().split('\n').length <= 20);
  assert.deepEqual(reads, ['list', 'select:home-1', 'status:home-1']);
});

function linkedReadings(home: HomeSummary = mainHome): RuntimeSnapshot {
  const base = runtime(home);
  const [light] = base.lights;
  assert.ok(light);
  return {
    ...base,
    cameras: [{
      homeId: home.id, id: 'camera-1', name: 'Back door', state: 'online',
      sourceKind: 'onvif', profile: 'T', calibrated: true, eyeCalibrated: false,
      reprojectionError: null, cloudInferenceEnabled: true, cloudInferenceActive: null,
      inferenceFps: 0, lastFrameAt: null, calibrationStatus: 'queued',
    }],
    lights: [
      {...light, id: 'light-2', entityId: 'light.north', displayName: 'Kitchen', reportedState: 'on'},
      {...light, managed: true, overrideMode: 'forced_on', lastReason: 'manual_override',
        zoneIds: ['zone-1', 'zone-without-data']},
    ],
    zones: [{homeId: home.id, id: 'zone-1', name: 'Breakfast table', sectionId: 'section-hall',
      active: true, transition: 'pending_off', reasons: ['direct_visibility']}],
  };
}

test('word search finds related readings locally and details keep the same target across live changes', async context => {
  const other = {...mainHome, id: 'home-2', name: 'Main Annex', edgeOnline: true};
  const {press, frame, reads, actions, stream, control} = await managedDashboard([{...mainHome, edgeOnline: false}, other]);
  await press('/', 'OFFLINE main OWNER');
  assert.match(frame(), /1 of 2/);
  const base = linkedReadings();
  control.homeStatus = async id => {
    reads.push(`status:${id}`);
    return base;
  };
  await press('\r', '/', 'breakfast Light.KITCHEN forced', '\r');
  assert.match(frame(), /light-1 · light.kitchen/);
  assert.doesNotMatch(frame(), /Search readings/);
  await press('\r');
  assert.match(frame(), /Kitchen/);
  assert.match(frame(), /reported off.*desired on/i);
  assert.match(frame(), /manual override/i);
  assert.match(frame(), /Breakfast table.*zone-1.*pending off/i);
  assert.match(frame(), /zone-without-data.*no reading/i);
  assert.match(frame(), /Resume Auto/);
  stream().onSnapshot({...base, eventSequence: 4, lights: base.lights.toReversed()
    .map(light => ({...light, reportedState: 'on'}))});
  await context.waitFor(() => assert.match(frame(), /reported on.*desired on/i));
  assert.match(frame(), /light.kitchen/);
  assert.doesNotMatch(frame(), /light.north/);
  stream().onSnapshot({...base, eventSequence: 5, lights: base.lights.slice(0, 1)});
  await context.waitFor(() => assert.match(frame(), /no longer available/i));
  await press('1', '0', 'u', 'y');
  assert.doesNotMatch(frame(), /light.north|Enter confirm|Resume Auto/);
  await press('\u001B');
  await context.waitFor(() => assert.match(frame(), /All readings/));
  assert.deepEqual(reads, ['list', 'select:home-1', 'status:home-1']);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('viewers can inspect a zone, section, camera and fixture without changing property state', async context => {
  const viewer = {...mainHome, role: 'viewer'} as const;
  const {press, frame, actions, control} = await managedDashboard([viewer]);
  control.homeStatus = async () => linkedReadings(viewer);
  await press('\r', '/', 'ZONE hall table', '\r', '\r');
  assert.match(frame(), /direct visibility/i);
  assert.match(frame(), /Hall.*section-hall/);
  assert.match(frame(), /Kitchen.*light-1/);
  await press('\u001B');
  await context.waitFor(() => assert.match(frame(), /› Zone · Breakfast table/));
  await press('/', 'section-hall uncertain', '\r', '\r');
  assert.match(frame(), /inferred occupancy.*enabled/i);
  assert.match(frame(), /Breakfast table.*zone-1/);
  await press('o', 'y', '\r', '/', 'door queued', '\r', '\r');
  assert.match(frame(), /Floor only.*queued/i);
  assert.match(frame(), /No frame reported/i);
  assert.match(frame(), /cloud.*enabled.*unconfirmed/i);
  await press('\r', 'v', '\r', '1', '0', 'u', 'y');
  assert.match(frame(), /light.kitchen/);
  assert.doesNotMatch(frame(), /Force on|Force off|U Resume Auto|Enter confirm|O reconcile/i);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('a watchlist keeps readings in pin order through recovery, filtering and live changes', async context => {
  const viewer = {...mainHome, role: 'viewer'} as const;
  const {press, frame, actions, reads, stream, control} = await managedDashboard([viewer]);
  const base = linkedReadings(viewer);
  control.homeStatus = async id => {
    reads.push('status:' + id);
    return base;
  };
  await press('\r', 'i', 'p');
  assert.match(frame(), /P unpin.*W watchlist/);
  await press('v', '\r', 'P');
  assert.match(frame(), /P unpin/);
  await press('\r', 'v', '\u001B[F', 'p', '/', 'section-hall uncertain', '\r', 'p', 'w');
  assert.match(frame(), /4\/4 · Watchlist/);
  assert.match(frame(), /Back door.*Kitchen.*Breakfast table.*Hall/s);
  assert.match(frame(), /› .*Hall/);
  assert.doesNotMatch(frame(), /Force on|O reconcile/);
  await press('/', 'light.kitchen', '\r', '\r', '0', 'u', 'y');
  assert.match(frame(), /light-1 · light.kitchen/);
  assert.doesNotMatch(frame(), /Enter confirm|Force off/);
  stream().onState?.('reconnecting');
  await context.waitFor(() => assert.match(frame(), /Last known.*reconnecting/));
  stream().onSnapshot({...base, eventSequence: 4, lights: base.lights.toReversed().map(light => ({
    ...light, reportedState: 'on', overrideMode: 'auto',
  }))});
  stream().onState?.('live');
  await context.waitFor(() => assert.match(frame(), /reported on.*desired on.*auto/));
  await press('\r');
  assert.match(frame(), /2\/4 · Watchlist/);
  assert.match(frame(), /Back door.*› .*Kitchen.*Breakfast table.*Hall/s);
  assert.doesNotMatch(frame(), /Last known|light.north|Mismatch|forced on/);
  await press('p');
  assert.match(frame(), /2\/3 · Watchlist/);
  assert.match(frame(), /› .*Breakfast table/);
  assert.doesNotMatch(frame(), /Kitchen/);
  await press('w');
  assert.match(frame(), /All readings/);
  assert.match(frame(), /3 pinned/);
  assert.match(frame(), /› ★ Zone · Breakfast table/);
  await press('?');
  assert.match(frame(), /P pin or unpin · W watchlist/);
  assert.match(frame(), /Pins clear when you leave this property/);
  assert.deepEqual(actions, ['stream:home-1']);
  assert.deepEqual(reads, ['list', 'select:home-1', 'status:home-1']);
});

test('missing pins retain identity without old telemetry or controls for a replacement fixture', async context => {
  const {press, frame, actions, stream, control} = await managedDashboard();
  const base = linkedReadings();
  control.homeStatus = async () => base;
  await press('\r', 'v', 'p', 'w', '\r');
  assert.match(frame(), /light-1 · light.kitchen/);
  stream().onSnapshot({...base, eventSequence: 5, lights: base.lights.map(light => ({
    ...light, entityId: 'light.replacement_' + light.id, displayName: 'Replacement',
  }))});
  await context.waitFor(() => assert.match(frame(), /no longer available/i));
  await press('1', '0', 'u', 'y');
  assert.match(frame(), /light-1 · light.kitchen/);
  assert.doesNotMatch(frame(), /Replacement|reported off|manual override|Force on|Resume Auto|Enter confirm/);
  await press('\r');
  assert.match(frame(), /1\/1 · Watchlist/);
  assert.match(frame(), /No reading.*Kitchen/);
  assert.doesNotMatch(frame(), /Replacement|reported off|forced on/);
  stream().onSnapshot({...base, eventSequence: 4});
  await press('r');
  assert.match(frame(), /No reading.*Kitchen/);
  stream().onSnapshot({...base, eventSequence: 6});
  await context.waitFor(() => assert.match(frame(), /Mismatch.*Kitchen.*reported off/));
  stream().onSnapshot({...base, eventSequence: 7, lights: []});
  await context.waitFor(() => assert.match(frame(), /No reading.*Kitchen/));
  await press('p');
  assert.match(frame(), /No pins/);
  assert.doesNotMatch(frame(), /Kitchen/);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('pin shortcuts respect search, paste, confirmation and failed follow-up reads', async context => {
  const {press, frame, actions, stream, control, stops} = await managedDashboard();
  const base = linkedReadings();
  control.homeStatus = async () => base;
  await press('\r', 'v', '/', 'p', 'w');
  assert.match(frame(), /Search readings \/pw/);
  await press('\u001B');
  await context.waitFor(() => assert.doesNotMatch(frame(), /Search readings/));
  await press('\u0010', '\u001B[200~pw\u001B[201~', 'w');
  assert.match(frame(), /No pins/);
  await press('w', 'v', 'p', 'w', '\r', 'u', 'p', 'w');
  assert.match(frame(), /Resume Auto.*Kitchen/);
  control.homeStatus = async () => {
    if (actions.length > 1) throw new Error('Connection lost');
    return base;
  };
  await press('y');
  assert.match(frame(), /Resume Auto requested.*Refresh failed.*Connection lost/s);
  await press('\r', 'w', 'w');
  assert.match(frame(), /1\/1 · Watchlist/);
  assert.match(frame(), /Last known/);
  assert.match(frame(), /Resume Auto requested/);
  control.homeStatus = async () => ({...base, lights: base.lights.map(light => ({...light, overrideMode: 'auto'}))});
  await press('r');
  assert.match(frame(), /Kitchen.*auto/);
  assert.doesNotMatch(frame(), /Last known|Refresh failed/);
  stream().onError?.(new ControlPlaneError(403, 'home_access_lost', 'Access ended.'));
  await context.waitFor(() => assert.deepEqual(stops, [mainHome.id]));
  assert.doesNotMatch(frame(), /Watchlist|Kitchen|light-1|home-1/);
  await press('h', '\r', 'w');
  assert.match(frame(), /No pins/);
  assert.deepEqual(actions, ['stream:home-1', 'mode:home-1:light-1:auto:2:forced_on', 'stream:home-1']);
});

test('watchlists fit a small terminal and clear on leaving the property, even with matching IDs', async context => {
  const other = {...mainHome, id: 'home-2', name: 'Annex'};
  const {instance, press, frame, stream, stops, actions} = await managedDashboard([mainHome, other]);
  Object.defineProperties(instance.stdout, {
    columns: {value: 40, configurable: true}, rows: {value: 12, configurable: true},
  });
  instance.stdout.emit('resize');
  await press('\r', 'p', '\u001B[B', 'p', 'w');
  assert.match(frame(), /2\/2 · Watchlist/);
  assert.match(frame(), /› ! Mismatch · Fixture · Kitchen/);
  assert.match(frame(), /P unpin.*W all/);
  assert.ok(frame().split('\n').length <= 12, frame());
  await press('/', 'kitchen');
  assert.match(frame(), /Esc clear/);
  assert.doesNotMatch(frame(), /Esc all/);
  await press('\r');
  assert.match(frame(), /2\/2 · Watchlist · Esc all/);
  const base = runtime(mainHome);
  stream().onSnapshot({...base, lights: base.lights.map(light => ({...light, reportedState: 'on'}))});
  await context.waitFor(() => assert.match(frame(), /reported on · Fixture · Kitchen/i));
  Object.defineProperties(instance.stdout, {columns: {value: 60}, rows: {value: 16}});
  instance.stdout.emit('resize');
  await context.waitFor(() => assert.match(frame(), /V overrides · Esc all/));
  Object.defineProperties(instance.stdout, {columns: {value: 32}, rows: {value: 10}});
  instance.stdout.emit('resize');
  stream().onState?.('reconnecting');
  stream().onError?.(new Error('Connection interrupted'));
  await context.waitFor(() => assert.match(frame(), /Last known.*edge online/));
  await press('\u001B[H');
  assert.match(frame(), /1\/2 · Watchlist/);
  assert.match(frame(), /Hall/);
  assert.ok(frame().split('\n').length <= 10, frame());
  await press('s', '\u001B[B', '\r', 'w');
  assert.match(frame(), /Annex/);
  assert.match(frame(), /No pins/);
  assert.doesNotMatch(frame(), /Hall|Kitchen/);
  assert.deepEqual(stops, ['home-1']);
  assert.deepEqual(actions, ['stream:home-1', 'stream:home-2']);
});

test('forty columns keep selection, actions, failure and scrollable details reachable after resizing', async context => {
  const {press, frame, instance, control, stream, actions} = await managedDashboard();
  const resize = (columns: number, rows: number) => {
    Object.defineProperties(instance.stdout, {
      columns: {value: columns, configurable: true}, rows: {value: rows, configurable: true},
    });
    instance.stdout.emit('resize');
  };
  const fits = (height: number) => assert.ok(frame().split('\n').length <= height, frame());
  const base = runtime(mainHome);
  const [light] = base.lights;
  assert.ok(light);
  const many = {...base, lights: Array.from({length: 500}, (_, i) => ({
    ...light, id: `fixture-long-${i}`, displayName: `Lamp ${i} ${'広'.repeat(60)}`,
    entityId: `light.${'long_'.repeat(8)}${i}`,
    zoneIds: Array.from({length: 25}, (_, z) => 'mapped-' + z),
  }))};
  control.homeStatus = async () => many;
  resize(40, 12);
  await press('\r', '\u001B[F');
  fits(12);
  assert.match(frame(), /501\/501/);
  assert.match(frame(), /Lamp 499/);
  assert.match(frame(), /Enter details/);
  assert.match(frame(), /R refresh/);
  await press('\r', '\u001B[F');
  await context.waitFor(() => assert.match(frame(), /mapped-24/));
  assert.match(frame(), /Esc back/i);
  fits(12);
  resize(56, 14);
  await press('\u001B[H');
  await context.waitFor(() => assert.match(frame(), /Lamp 499/));
  fits(14);
  await press('0', 'y');
  assert.deepEqual(actions, ['stream:home-1'], 'a cropped confirmation must be reviewed through the end');
  assert.match(frame(), /End/);
  await press('\u001B[F');
  assert.match(frame(), /Enter confirm/);
  assert.match(frame(), /Unmanaged.*controller will not operate/s);
  fits(14);
  await press('n', '\r');
  stream().onState?.('reconnecting');
  stream().onError?.(new Error('Socket interrupted. ' + 'Retry later. '.repeat(16)));
  control.homeStatus = async () => { throw new Error('Coordinator offline. ' + 'More info. '.repeat(20)); };
  await press('r');
  assert.match(frame(), /Last known/);
  assert.match(frame(), /Refresh failed|Unable to refresh/i);
  assert.match(frame(), /Lamp 499/);
  assert.match(frame(), /R refresh/);
  fits(14);
  resize(32, 10);
  await context.waitFor(() => {
    fits(10);
    assert.match(frame(), /Last known.*edge online/);
    assert.match(frame(), /Lamp 499/);
    assert.match(frame(), /Enter details/);
    assert.match(frame(), /R refresh.*\? more/);
  });
  await press('?', '\u001B[F');
  fits(10);
  assert.match(frame(), /Q exit/);
  await press('\u001B[H');
  assert.match(frame(), /Coordinator/);
  fits(10);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('fixture controls require explicit confirmation, scoped recheck and the reviewed revision', async context => {
  const manager = {...mainHome, role: 'manager'} as const;
  const {press, frame, actions, control, reads} = await managedDashboard([manager]);
  const base = linkedReadings(manager);
  control.homeStatus = async id => {
    reads.push(`status:${id}`);
    return base;
  };
  await press('\r', 'v', '1', '0', 'u', 'y', '\r', '\u0015', '\u001B[200~0y\u001B[201~');
  assert.doesNotMatch(frame(), /Enter confirm/);
  await press('0');
  assert.match(frame(), /Force off.*Kitchen/);
  assert.match(frame(), /light-1.*light.kitchen/);
  assert.match(frame(), /config 2/i);
  assert.match(frame(), /home-1/);
  assert.match(frame(), /until Resume Auto/i);
  await press('n', '1', '\u001B');
  await context.waitFor(() => assert.match(frame(), /Light request cancelled/));
  assert.deepEqual(actions, ['stream:home-1']);
  assert.deepEqual(reads, ['list', 'select:home-1', 'status:home-1']);
  await press('0', '\r');
  assert.match(frame(), /Force off requested/);
  assert.match(frame(), /reported off.*desired on/i);
  await press('1', 'y', 'u');
  assert.match(frame(), /Resume Auto.*Kitchen/);
  await press('y');
  assert.match(frame(), /Resume Auto requested/);
  assert.deepEqual(actions, [
    'stream:home-1', 'mode:home-1:light-1:forced_off:2:forced_on',
    'mode:home-1:light-1:forced_on:2:forced_on', 'mode:home-1:light-1:auto:2:forced_on',
  ]);
  assert.deepEqual(reads.slice(3), Array(6).fill('status:home-1'));
});

test('a light review expires on replacement, removal, role, state, connection or revision changes', async () => {
  const base = linkedReadings();
  const [other, fixture] = base.lights;
  assert.ok(other && fixture);
  for (const changed of [
    {...base, lights: [other]},
    {...base, lights: [other, {...fixture, homeId: 'other'}]},
    {...base, lights: [other, {...fixture, entityId: 'light.replacement'}]},
    {...base, lights: [other, {...fixture, displayName: 'New name'}]},
    {...base, lights: [other, {...fixture, connected: false}]},
    {...base, lights: [other, {...fixture, reportedState: 'on' as const}]},
    {...base, lights: [other, {...fixture, desiredOn: false}]},
    {...base, lights: [other, {...fixture, overrideMode: 'external_override' as const}]},
    {...base, home: {...base.home, role: 'viewer' as const}},
    {...base, configRevision: 3},
    {...base, worldRevision: 2},
  ]) {
    const {press, frame, instance, actions, control} = await managedDashboard();
    control.homeStatus = async () => base;
    await press('\r', 'v', '\r', 'u');
    control.homeStatus = async () => changed;
    await press('y');
    assert.match(frame(), /changed/i);
    assert.doesNotMatch(frame(), /Enter confirm/);
    assert.deepEqual(actions, ['stream:home-1']);
    instance.unmount();
  }
});

test('failed checks retry explicitly, and a failed refresh after a light request retries only the read', async context => {
  const {press, frame, actions, control, instance} = await managedDashboard();
  const base = linkedReadings();
  control.homeStatus = async () => base;
  await press('\r', 'v', '\r', 'u');
  control.homeStatus = async () => { throw new Error('Offline'); };
  await press('y');
  assert.match(frame(), /not sent.*Offline/);
  assert.match(frame(), /Enter confirm/);
  assert.deepEqual(actions, ['stream:home-1']);
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  let checks = 0;
  control.homeStatus = async id => {
    assert.equal(id, mainHome.id);
    if (++checks === 1) return pending.promise;
    throw new Error('Lost connection');
  };
  instance.stdin.write('y');
  instance.stdin.write('\r');
  await context.waitFor(() => assert.match(frame(), /Checking current property/));
  pending.resolve(base);
  await context.waitFor(() => assert.match(frame(), /Refresh failed.*Lost connection/));
  assert.match(frame(), /Resume Auto requested/);
  assert.match(frame(), /Last known/);
  assert.doesNotMatch(frame(), /Enter confirm|Unable to resume/);
  await press('r');
  assert.match(frame(), /Resume Auto requested/);
  assert.match(frame(), /Lost connection/);
  control.homeStatus = async () => ({...base, lights: base.lights.map(l => ({...l, overrideMode: 'auto'}))});
  await press('r');
  assert.match(frame(), /light.kitchen/);
  assert.match(frame(), /reported off.*desired on.*auto/i);
  assert.doesNotMatch(frame(), /Last known|Lost connection|U Resume Auto/);
  await press('u', 'y');
  assert.match(frame(), /already in Auto/);
  assert.doesNotMatch(frame(), /Enter confirm/);
  await press('\r');
  assert.match(frame(), /No manual overrides/);
  assert.deepEqual(actions, ['stream:home-1', 'mode:home-1:light-1:auto:2:forced_on']);
});


test('camera advice follows the live fault and retires on recovery, even with an old diagnostic', async context => {
  const {press, frame, control, stream, actions} = await managedDashboard();
  const base = linkedReadings();
  const [source] = base.cameras;
  assert.ok(source);
  const camera = {...source, state: 'auth_error', healthIssue: 'authentication_failed'} as const;
  control.homeStatus = async () => ({...base, cameras: [camera]});
  await press('\r', 'i', '/', 'sign-in door', '\r', '\r');
  assert.match(frame(), /Camera sign-in failed/);
  assert.match(frame(), /Check the camera account and stream permissions/);
  stream().onSnapshot({...base, eventSequence: 4, cameras: [{...camera, state: 'offline', healthIssue: null}]});
  await context.waitFor(() => assert.match(frame(), /Check feed/));
  assert.doesNotMatch(frame(), /stream permissions/);
  stream().onSnapshot({...base, eventSequence: 5, cameras: [{...camera, state: 'online', lastFrameAt: mainHome.updatedAt}]});
  await context.waitFor(() => assert.match(frame(), /Awaiting calibration/));
  assert.doesNotMatch(frame(), /Check feed|stream permissions|Camera sign-in failed/);
  assert.deepEqual(actions, ['stream:home-1']);
});

test('a late check cannot change or operate another fixture, and a mismatched receipt never reports success', async context => {
  const {press, frame, control, stream, actions} = await managedDashboard();
  const base = linkedReadings();
  const [other, light] = base.lights;
  assert.ok(other && light);
  control.homeStatus = async () => base;
  await press('\r', 'v', '\r', 'u');
  const pending = Promise.withResolvers<RuntimeSnapshot>();
  control.homeStatus = () => pending.promise;
  await press('y');
  const changed = {...base, lights: [other, {...light, desiredOn: false}], eventSequence: 4};
  stream().onSnapshot(changed);
  pending.resolve(base);
  await context.waitFor(() => assert.match(frame(), /Fixture changed/));
  assert.deepEqual(actions, ['stream:home-1']);
  control.homeStatus = async () => changed;
  control.resumeAuto = async () => ({...other, displayName: 'Wrong device'});
  await press('u', 'y');
  assert.match(frame(), /Unexpected fixture receipt/);
  assert.doesNotMatch(frame(), /Resume Auto requested|Wrong device/);
  control.resumeAuto = async () => { throw new ControlPlaneError(409, 'revision_conflict', 'Revision changed.'); };
  await press('u', 'y');
  assert.match(frame(), /Revision changed/);
  assert.match(frame(), /R refresh/);
  assert.doesNotMatch(frame(), /Resume Auto requested|Enter confirm/);
});

test('access loss after a fixture request removes details and reports only a generic acknowledgement', async context => {
  const {press, frame, control, actions, stops} = await managedDashboard();
  control.homeStatus = async () => {
    if (actions.length > 1) throw new ControlPlaneError(403, 'home_access_lost', 'Main Property denied.');
    return linkedReadings();
  };
  await press('\r', 'v', '\r', 'u', 'y');
  await context.waitFor(() => assert.deepEqual(stops, [mainHome.id]));
  assert.match(frame(), /Command accepted/);
  assert.doesNotMatch(frame(), /Main Property|home-1|Kitchen|light-1|Resume Auto/);
});

test('property status and shortcuts reveal complete diagnostics without exposing another home on retry', async context => {
  const {press, frame, control, actions} = await managedDashboard();
  await press('\r');
  const long = 'First blocker\n' + 'Calibration pending. '.repeat(8) + 'Check the floor.';
  control.homeStatus = async () => { throw new Error(long); };
  await press('r', '?');
  assert.match(frame(), /Check the floor/);
  assert.match(frame(), /World 1.*config 2.*event 3/);
  assert.match(frame(), /C discover cameras/);
  await press('?');
  await context.waitFor(() => assert.match(frame(), /All readings/));
  const base = linkedReadings();
  control.homeStatus = async () => ({...base, lights: base.lights.map(light => ({
    ...light, homeId: 'other', displayName: 'Private light',
  }))});
  await press('r');
  assert.match(frame(), /Last known/);
  assert.doesNotMatch(frame(), /Private light|refreshed/);
  assert.deepEqual(actions, ['stream:home-1']);
});


test('opening a mismatched property never subscribes and a subsequent explicit retry can recover', async () => {
  const {control, frame, press, actions, reads} = await managedDashboard();
  const select = control.selectHome;
  const status = control.homeStatus;
  control.selectHome = async () => ({...mainHome, id: 'other'});
  await press('\r');
  assert.match(frame(), /property changed/i);
  assert.deepEqual(reads, ['list']);
  control.selectHome = select;
  control.homeStatus = async () => runtime({...mainHome, id: 'other', name: 'Private home'});
  await press('\r');
  assert.match(frame(), /Home selected.*Unexpected property/);
  assert.doesNotMatch(frame(), /Private home|Kitchen/);
  assert.deepEqual(actions, []);
  control.homeStatus = status;
  await press('\r');
  assert.match(frame(), /Kitchen/);
  assert.deepEqual(actions, ['stream:home-1']);
});
