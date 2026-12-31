import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {runCli, type CliDependencies} from '../application.js';
import type {RuntimeSnapshot} from '../../shared/contracts.js';
import {toWire} from '../../shared/wire.js';
import {HttpControlPlaneClient, type ManagedHomeClient} from '../services/control-plane.js';
import {SessionStore} from '../services/session-store.js';
import {updateStatusText, type DoctorReport} from '../services/diagnostics.js';
import type {ApplicationProcesses} from '../services/processes.js';
import type {UpdateService} from '../services/update-service.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, {recursive: true, force: true})),
  );
});

function terminalStream(tty: boolean): NodeJS.ReadStream & NodeJS.WriteStream {
  const stream = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
  };
  stream.isTTY = tty;
  stream.columns = 100;
  return stream as unknown as NodeJS.ReadStream & NodeJS.WriteStream;
}

function content(stream: NodeJS.ReadableStream): string {
  return (stream as PassThrough).read()?.toString() ?? '';
}

async function dependencies(
  control?: ManagedHomeClient,
): Promise<CliDependencies> {
  const root = await mkdtemp(join(tmpdir(), 'lumen-application-'));
  roots.push(root);
  const guide = join(root, 'guide');
  const editor = join(root, 'native', 'lumen_editor_native.exe');
  await mkdir(join(root, 'native'), {recursive: true});
  await mkdir(guide, {recursive: true});
  await writeFile(editor, 'editor');
  await writeFile(join(guide, 'index.html'), '<!doctype html>');
  const stdout = terminalStream(false);
  const stderr = terminalStream(false);
  const updateState = {status: 'current', version: '0.8.0'} as const;
  const updates = {
    check: async () => updateState,
  } as unknown as UpdateService;
  const healthy: DoctorReport = {
    name: 'LumenSight',
    version: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    editor: {path: editor, ready: true},
    guide: {path: join(guide, 'index.html'), ready: true},
    update: updateState,
    healthy: true,
    credentials: {path: 'windows-dpapi-current-user', ready: true},
    node: {version: '24.0.0', executable: 'node.exe', supported: true},
    updateFeed: {path: join(root, 'feed', 'manifest.json'), ready: false},
    directories: {app: root, config: 'config', state: 'state', cache: 'cache'},
  };
  return {
    version: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    paths: {
      appRoot: root,
      cache: join(root, 'cache'),
      config: join(root, 'config'),
      state: join(root, 'state'),
      updateFeed: join(root, 'feed'),
      guide,
      editor,
    },
    updates,
    processes: {
      guide: {},
      launchEditor: async () => undefined,
      stopAll: async () => undefined,
    } as unknown as ApplicationProcesses,
    stdin: terminalStream(false),
    stdout,
    stderr,
    environment: {},
    collectDoctor: async () => healthy,
    ...(control ? {control} : {}),
  };
}

test('Commander exposes production subcommands and rejects removed build flags', async () => {
  const helpDependencies = await dependencies();
  assert.equal(await runCli(['--help'], helpDependencies), 0);
  const help = content(helpDependencies.stdout);
  for (const command of [
    'login',
    'whoami',
    'homes',
    'home',
    'edge',
    'cameras',
    'lights',
    'occupancy',
    'status',
    'doctor',
    'update',
    'editor',
    'guide',
  ]) {
    assert.match(help, new RegExp(`\\b${command}\\b`));
  }

  const removed = await dependencies();
  assert.equal(await runCli(['--build'], removed), 2);
  assert.match(content(removed.stderr), /unknown option '--build'/);
});

test('non-TTY root prints one status summary and command guidance', async () => {
  const deps = await dependencies();
  assert.equal(await runCli([], deps), 0);
  const output = content(deps.stdout);
  assert.match(output, /LumenSight v0\.8\.0/);
  assert.match(output, /Commands: login, whoami, homes, home, edge, cameras/);
  assert.doesNotMatch(output, /\u001B\[/);
});

test('status and doctor JSON are stable and machine-readable', async () => {
  const statusDependencies = await dependencies();
  assert.equal(await runCli(['status', '--json'], statusDependencies), 0);
  const status = JSON.parse(content(statusDependencies.stdout)) as {
    version: string;
    update: {status: string};
  };
  assert.equal(status.version, '0.8.0');
  assert.equal(status.update.status, 'current');

  const doctorDependencies = await dependencies();
  assert.equal(await runCli(['doctor', '--json'], doctorDependencies), 0);
  const doctor = JSON.parse(content(doctorDependencies.stdout)) as {
    healthy: boolean;
    updateFeed: {ready: boolean};
  };
  assert.equal(doctor.healthy, true);
  assert.equal(doctor.updateFeed.ready, false);
});

test('managed-home commands emit stable snake-case JSON and clear light state', async () => {
  const home = {
    id: 'home-1',
    householdId: 'household-1',
    name: 'Main Property',
    role: 'owner' as const,
    lifecycle: 'shadow' as const,
    worldRevision: 4,
    configRevision: 7,
    eventSequence: 11,
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:01:00.000Z',
  };
  const light = {
    id: 'light-1',
    homeId: home.id,
    displayName: 'Kitchen',
    entityId: 'light.kitchen',
    classification: 'indoor' as const,
    zoneIds: ['zone-kitchen'],
    inferredOccupancyEligible: true,
    managed: true,
    desiredOn: true,
    reportedState: 'off' as const,
    connected: true,
    overrideMode: 'auto' as const,
    lastReason: 'blind_occupancy' as const,
    observedAt: '2026-07-20T00:01:00.000Z',
  };
  const control = {
    endpoint: 'https://control.example.test',
    listHomes: async () => [home],
    listLights: async () => [light],
  } as unknown as ManagedHomeClient;

  const homes = await dependencies(control);
  assert.equal(await runCli(['homes', 'list', '--json'], homes), 0);
  const parsed = JSON.parse(content(homes.stdout)) as {
    homes: {world_revision: number; role: string}[];
  };
  assert.equal(parsed.homes[0]?.world_revision, 4);
  assert.equal(parsed.homes[0]?.role, 'owner');

  const lights = await dependencies(control);
  assert.equal(await runCli(['lights', 'list', '--home', home.id], lights), 0);
  assert.match(
    content(lights.stdout),
    /Kitchen\s+actual:off\s+desired:on\s+mode:auto\s+indoor/,
  );
});


function propertyStatus(): RuntimeSnapshot {
  const home = {
    id: 'home-1', householdId: 'household', name: 'North', role: 'manager',
    lifecycle: 'active', lifecycleStatus: 'queued', appliedLifecycle: 'shadow', appliedConfigRevision: 6,
    worldRevision: 4, configRevision: 7, eventSequence: 11,
    createdAt: '2026-07-20T00:00:00Z', updatedAt: '2026-07-20T00:01:00Z',
  } as const;
  return {
    homeId: home.id, home, worldRevision: home.worldRevision, configRevision: home.configRevision,
    eventSequence: home.eventSequence, lifecycle: home.lifecycle, lifecycleStatus: home.lifecycleStatus,
    appliedLifecycle: home.appliedLifecycle, appliedConfigRevision: home.appliedConfigRevision,
    edge: {id: 'edge-1', homeId: home.id, state: 'offline', lastSeenAt: null,
      leaseExpiresAt: null, version: null, architecture: null},
    lights: [{
      id: 'light-1', homeId: home.id, displayName: 'Desk', entityId: 'light.desk', classification: 'indoor',
      zoneIds: ['focus', 'reading'], managed: true, inferredOccupancyEligible: false,
      desiredOn: true, reportedState: 'off', connected: false, overrideMode: 'forced_on',
      lastReason: 'manual_override', observedAt: home.updatedAt,
    }],
    cameras: [{
      homeId: home.id, id: 'camera-1', name: 'Office', state: 'online', sourceKind: 'onvif', profile: 'T',
      calibrated: true, calibrationStatus: 'queued', reprojectionError: null, cloudInferenceEnabled: false,
      inferenceFps: 0, lastFrameAt: null,
    }],
    occupancy: [{
      sectionId: 'hall', name: 'Hall', kind: 'indoor', classification: 'indoor',
      homeId: home.id, count: 0, confidence: 'uncertain', coverageUncertain: true,
      inferredOccupancyEnabled: false, updatedAt: home.updatedAt,
    }],
    zones: [{id: 'focus', homeId: home.id, name: 'Work area', sectionId: 'hall',
      transition: 'pending_off', active: true, reasons: ['direct_visibility']}],
  };
}

async function propertyCommands() {
  const app = await dependencies();
  const control = new HttpControlPlaneClient({
    endpoint: 'https://coordinator.test',
    sessionStore: new SessionStore(join(app.paths.config, 'session.json')),
    fetchImplementation: async () => assert.fail('Unexpected network request'),
  });
  return {...app, control};
}

test('home status shows scoped last-known problems, decisions, and requested vs applied mode in one read', async () => {
  const snapshot = propertyStatus();
  const app = await propertyCommands();
  const reads: (string | undefined)[] = [];
  app.control.homeStatus = async id => {
    reads.push(id);
    return snapshot;
  };
  const args = ['home', 'status', '--home', snapshot.homeId];
  assert.equal(await runCli(args, app), 0);
  const output = content(app.stdout);
  assert.deepEqual(reads, ['home-1']);
  assert.match(output, /home-1.*North.*manager/);
  assert.match(output, /requested active.*queued.*applied shadow.*6/i);
  assert.match(output, /Last known.*offline/);
  assert.match(output, /3 issues.*1 override/i);
  assert.match(output, /camera-1.*Office.*eye height unconfirmed.*queued.*No frame reported/i);
  assert.match(output, /Hall.*people:0.*Check coverage/);
  assert.match(output, /Desk.*actual:unavailable.*desired:on.*mode:forced_on.*light.desk.*focus.*reading.*Disconnected/);
  assert.match(output, /focus.*Work area.*pending off.*direct visibility.*hall/);
  assert.equal(await runCli([...args, '--json'], app), 0);
  assert.deepEqual(JSON.parse(content(app.stdout)), toWire(snapshot));
  assert.equal(content(app.stderr), '');
});

test('home status refuses mixed property data before displaying text or writing JSON', async () => {
  const app = await propertyCommands();
  const snapshot = propertyStatus();
  for (const json of [false, true]) {
    app.control.homeStatus = async () => ({...snapshot, zones: snapshot.zones.map(zone => ({...zone, homeId: 'another-home'}))});
    const args = ['home', 'status', '--home', snapshot.homeId];
    if (json) args.push('--json');
    assert.equal(await runCli(args, app), 1);
    assert.equal(content(app.stdout), '');
    const error = content(app.stderr);
    assert.match(error, /Unexpected property/);
    assert.doesNotMatch(error, /North|focus|another-home/);
  }
});

test('light commands distinguish a request from device feedback and keep JSON unmodified', async () => {
  const app = await propertyCommands();
  const [light] = propertyStatus().lights;
  assert.ok(light);
  const calls: unknown[] = [];
  app.control.setLight = async (...args) => {
    calls.push(args);
    return light;
  };
  app.control.resumeAuto = async (...args) => {
    calls.push(args);
    return {...light, overrideMode: 'auto'};
  };
  const set = ['lights', 'set', light.id, 'on', '--home', light.homeId];
  assert.equal(await runCli(set, app), 0);
  const requested = content(app.stdout);
  assert.match(requested, /Force on requested.*device feedback/i);
  assert.match(requested, /Desk.*actual:unavailable.*desired:on.*light.desk/);
  assert.doesNotMatch(requested, /turned on|actual:on/i);
  assert.equal(await runCli(['lights', 'resume-auto', light.id, '--home', light.homeId], app), 0);
  assert.match(content(app.stdout), /Resume Auto requested/i);
  assert.equal(await runCli([...set, '--json'], app), 0);
  assert.deepEqual(JSON.parse(content(app.stdout)), toWire(light));
  assert.equal(await runCli([...set, '--return-to-auto', '1h'], app), 0);
  assert.notEqual(await runCli([...set, '--return-to-auto', 'later'], app), 0);
  assert.deepEqual(calls, [
    [light.id, 'forced_on', light.homeId], [light.id, light.homeId], [light.id, 'forced_on', light.homeId],
    [light.id, 'forced_on', light.homeId, undefined, undefined, {returnToAuto:'1h'}],
  ]);
});

test('occupancy clear keeps a storage warning off the receipt and exits successfully', async () => {
  for (const json of [false, true]) {
    const app = await dependencies();
    let locked = false;
    const sessionStore = new SessionStore(join(app.paths.config, 'session.json'), {
      protection: 'windows-dpapi-current-user',
      protect: async (_, data) => {
        if (locked) throw new Error('private provider diagnostic');
        return Buffer.from(data).toString('base64');
      },
      unprotect: async (_, data) => Buffer.from(data ?? '', 'base64').toString(),
    });
    const endpoint = 'https://coordinator.test';
    await sessionStore.save({endpoint, authGeneration: 'owner', tokens: {
      accessToken: 'test', refreshToken: 'refresh',
      accessTokenExpiresAt: '2099-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z',
    }});
    let requestId: string | null = null;
    const control = new HttpControlPlaneClient({endpoint, sessionStore, fetchImplementation: async (_url, init) => {
      requestId = new Headers(init?.headers).get('idempotency-key');
      locked = true;
      return Response.json({home_id: 'north', section_id: 'hall', request_id: requestId, requested_count: 0, status: 'queued'});
    }});
    const args = ['occupancy', 'clear', 'hall', '--home', 'north'];
    if (json) args.push('--json');
    assert.equal(await runCli(args, {...app, control}), 0);
    const output = content(app.stdout);
    if (json) assert.deepEqual(JSON.parse(output), {
      home_id: 'north', section_id: 'hall', request_id: requestId, requested_count: 0, status: 'queued',
    });
    else assert.match(output, /Occupancy reconciliation queued for hall/);
    assert.doesNotMatch(output, /retry key|provider diagnostic/i);
    const warning = content(app.stderr);
    assert.match(warning, /retry key/i);
    assert.doesNotMatch(warning, /provider diagnostic/);
  }
});

test('Owner lifecycle and cloud-inference controls are explicit CLI actions', async () => {
  const lifecycleCalls: string[] = [];
  const inferenceCalls: Array<{
    cameraId: string;
    enabled: boolean;
    homeId?: string;
  }> = [];
  const home = {
    id: 'home-1',
    householdId: 'household-1',
    name: 'Main Property',
    role: 'owner' as const,
    lifecycle: 'active' as const,
    worldRevision: 4,
    configRevision: 8,
    eventSequence: 12,
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:01:00.000Z',
  };
  const control = {
    endpoint: 'https://control.example.test',
    setHomeLifecycle: async (lifecycle: 'shadow' | 'active') => {
      lifecycleCalls.push(lifecycle);
      return {...home, lifecycle};
    },
    setCameraCloudInference: async (
      cameraId: string,
      enabled: boolean,
      homeId?: string,
    ) => {
      inferenceCalls.push({
        cameraId,
        enabled,
        ...(homeId ? {homeId} : {}),
      });
      return {
        id: cameraId,
        homeId: home.id,
        name: 'Backyard',
        state: 'online' as const,
        sourceKind: 'onvif' as const,
        profile: 'T' as const,
        calibrated: true,
        reprojectionError: 0.4,
        cloudInferenceEnabled: enabled,
        inferenceFps: 5,
        lastFrameAt: null,
      };
    },
  } as unknown as ManagedHomeClient;

  const activate = await dependencies(control);
  assert.equal(
    await runCli(['home', 'activate', '--home', home.id, '--json'], activate),
    0,
  );
  assert.equal(
    (JSON.parse(content(activate.stdout)) as {lifecycle: string}).lifecycle,
    'active',
  );

  const shadow = await dependencies(control);
  assert.equal(
    await runCli(['home', 'shadow', '--home', home.id], shadow),
    0,
  );
  const shadowNotice = content(shadow.stdout);
  assert.match(shadowNotice, /Shadow mode requested/u);
  assert.doesNotMatch(shadowNotice, /physical commands are disabled/u);

  const inference = await dependencies(control);
  assert.equal(
    await runCli(
      [
        'cameras',
        'cloud-inference',
        'camera-1',
        'on',
        '--home',
        home.id,
        '--json',
      ],
      inference,
    ),
    0,
  );
  assert.equal(
    (JSON.parse(content(inference.stdout)) as {
      cloud_inference_enabled: boolean;
    }).cloud_inference_enabled,
    true,
  );
  const activationText = await dependencies(control);
  assert.equal(await runCli(['home', 'activate', '--home', home.id], activationText), 0);
  const notice = content(activationText.stdout);
  assert.match(notice, /Activation requested/);
  assert.doesNotMatch(notice, /physical automation is enabled/);
  assert.deepEqual(lifecycleCalls, ['active', 'shadow', 'active']);
  assert.deepEqual(inferenceCalls, [
    {cameraId: 'camera-1', enabled: true, homeId: home.id},
  ]);
});

test('home creation immediately starts the required edge-pairing flow', async () => {
  const selected: string[] = [];
  const home = {
    id: 'home-created',
    householdId: 'household-1',
    name: 'Lake House',
    role: 'owner' as const,
    lifecycle: 'draft' as const,
    worldRevision: 0,
    configRevision: 0,
    eventSequence: 0,
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z',
  };
  const control = {
    endpoint: 'https://control.example.test',
    createHome: async () => ({
      homeId: home.id,
      worldRevision: 0,
      configRevision: 0,
      eventSequence: 0,
      lifecycle: 'draft' as const,
      home,
      edge: {
        id: null,
        homeId: home.id,
        state: 'unpaired' as const,
        lastSeenAt: null,
        leaseExpiresAt: null,
        version: null,
        architecture: null,
      },
      cameras: [],
      occupancy: [],
      zones: [],
      lights: [],
    }),
    selectHome: async (homeId: string) => {
      selected.push(homeId);
      return home;
    },
    pairEdge: async () => ({
      pairingId: 'pairing-1',
      pairingCode: 'ABCD-EFGH',
      expiresAt: '2026-07-20T00:10:00.000Z',
      home: {...home, configRevision: 1},
    }),
    homeStatus: async () => ({
      homeId: home.id,
      worldRevision: 0,
      configRevision: 1,
      eventSequence: 1,
      lifecycle: 'draft' as const,
      home: {...home, configRevision: 1, eventSequence: 1},
      edge: {
        id: null,
        homeId: home.id,
        state: 'pairing' as const,
        lastSeenAt: null,
        leaseExpiresAt: null,
        version: null,
        architecture: null,
      },
      cameras: [],
      occupancy: [],
      zones: [],
      lights: [],
    }),
  } as unknown as ManagedHomeClient;
  const deps = await dependencies(control);
  assert.equal(
    await runCli(
      ['homes', 'create', '--name', 'Lake House', '--json'],
      deps,
    ),
    0,
  );
  const output = JSON.parse(content(deps.stdout)) as {
    home: {id: string};
    edge_pairing: {pairing_code: string};
  };
  assert.equal(output.home.id, home.id);
  assert.equal(output.edge_pairing.pairing_code, 'ABCD-EFGH');
  assert.deepEqual(selected, [home.id]);
});

test('editor --home validates access and passes only home and endpoint arguments', async () => {
  const launched: string[][] = [];
  const control = {
    endpoint: 'https://control.example.test',
    homeStatus: async () => ({
      home: {id: 'home-1'},
    }),
  } as unknown as ManagedHomeClient;
  const deps = await dependencies(control);
  deps.processes.launchEditor = async (args: readonly string[] = []) => {
    launched.push([...args]);
  };
  assert.equal(await runCli(['editor', '--home', 'home-1'], deps), 0);
  assert.deepEqual(launched, [
    ['--home', 'home-1', '--endpoint', 'https://control.example.test'],
  ]);
  assert.doesNotMatch(launched.flat().join(' '), /token|credential|password/iu);
});

test('local edge binding accepts only environment or stdin tokens and emits no secret', async () => {
  const calls: {
    homeId?: string;
    endpoint?: string;
    token?: string;
  } = {};
  const control = {
    endpoint: 'https://control.example.test',
    connectLocalEdge: async (
      homeId: string,
      endpoint: string,
      token: string,
    ) => {
      Object.assign(calls, {homeId, endpoint, token});
      return {homeId, endpoint};
    },
  } as unknown as ManagedHomeClient;
  const deps = await dependencies(control);
  deps.environment.LUMEN_EDGE_LOCAL_TOKEN =
    'edge-local-token-that-must-not-be-printed';
  assert.equal(
    await runCli(
      [
        'edge',
        'connect-local',
        '--home',
        'home-1',
        '--endpoint',
        'https://edge.example.test:7341',
        '--json',
      ],
      deps,
    ),
    0,
  );
  assert.deepEqual(calls, {
    homeId: 'home-1',
    endpoint: 'https://edge.example.test:7341',
    token: 'edge-local-token-that-must-not-be-printed',
  });
  assert.deepEqual(JSON.parse(content(deps.stdout)), {
    home_id: 'home-1',
    endpoint: 'https://edge.example.test:7341',
  });
  assert.doesNotMatch(
    content(deps.stdout) + content(deps.stderr),
    /edge-local-token-that-must-not-be-printed/u,
  );

  const stdinCalls: string[] = [];
  const stdinControl = {
    endpoint: 'https://control.example.test',
    connectLocalEdge: async (
      homeId: string,
      endpoint: string,
      token: string,
    ) => {
      stdinCalls.push(token);
      return {homeId, endpoint};
    },
  } as unknown as ManagedHomeClient;
  const stdinDeps = await dependencies(stdinControl);
  (
    stdinDeps.stdin as unknown as PassThrough
  ).end('stdin-edge-token-that-must-remain-private\n');
  assert.equal(
    await runCli(
      [
        'edge',
        'connect-local',
        '--home',
        'home-1',
        '--endpoint',
        'https://edge.example.test:7341',
        '--token-stdin',
        '--json',
      ],
      stdinDeps,
    ),
    0,
  );
  assert.deepEqual(stdinCalls, [
    'stdin-edge-token-that-must-remain-private',
  ]);
  assert.doesNotMatch(
    content(stdinDeps.stdout) + content(stdinDeps.stderr),
    /stdin-edge-token-that-must-remain-private/u,
  );

  const argvDeps = await dependencies(control);
  assert.equal(
    await runCli(
      [
        'edge',
        'connect-local',
        '--home',
        'home-1',
        '--endpoint',
        'https://edge.example.test:7341',
        '--token',
        'argv-token-must-be-rejected',
      ],
      argvDeps,
    ),
    2,
  );
  const argvError = content(argvDeps.stderr);
  assert.match(argvError, /unknown option '--token'/u);
  assert.doesNotMatch(argvError, /argv-token-must-be-rejected/u);
});

test('Home Assistant setup accepts credentials only from stdin and emits redacted status', async () => {
  const configured: {
    input?: {baseUrl: string; accessToken: string};
    homeId: string | undefined;
  } = {homeId: undefined};
  const control = {
    endpoint: 'https://control.example.test',
    configureHomeAssistant: async (
      input: {baseUrl: string; accessToken: string},
      homeId?: string,
    ) => {
      configured.input = input;
      configured.homeId = homeId;
      return {
        configured: true,
        connected: true,
        state: 'online' as const,
        reconnectAttempt: 0,
      };
    },
  } as unknown as ManagedHomeClient;
  const deps = await dependencies(control);
  const secret = 'home-assistant-token-that-must-never-be-printed';
  (deps.stdin as unknown as PassThrough).end(JSON.stringify({
    base_url: 'http://homeassistant.local:8123',
    access_token: secret,
  }));
  assert.equal(
    await runCli(
      [
        'edge',
        'home-assistant',
        '--config-stdin',
        '--home',
        'home-1',
        '--json',
      ],
      deps,
    ),
    0,
  );
  assert.deepEqual(configured, {
    input: {
      baseUrl: 'http://homeassistant.local:8123',
      accessToken: secret,
    },
    homeId: 'home-1',
  });
  assert.deepEqual(JSON.parse(content(deps.stdout)), {
    configured: true,
    connected: true,
    state: 'online',
    reconnect_attempt: 0,
  });
  assert.doesNotMatch(
    content(deps.stdout) + content(deps.stderr),
    /home-assistant-token-that-must-never-be-printed/u,
  );

  const help = await dependencies(control);
  assert.equal(
    await runCli(['edge', 'home-assistant', '--help'], help),
    0,
  );
  const helpText = content(help.stdout);
  assert.match(helpText, /--config-stdin/u);
  assert.doesNotMatch(helpText, /--(?:url|token|password)\b/u);
});

test('mobile pairing and camera source stdin produce stable redacted JSON', async () => {
  const sourceCalls: unknown[] = [];
  const camera = {
    id: 'camera-authored-1',
    homeId: 'home-1',
    name: 'Backyard',
    state: 'connecting' as const,
    sourceKind: 'rtsp' as const,
    profile: 'manual' as const,
    calibrated: false,
    reprojectionError: null,
    cloudInferenceEnabled: false,
    inferenceFps: 5,
    lastFrameAt: null,
  };
  const control = {
    endpoint: 'https://control.example.test',
    createMobilePairing: async () => ({
      homeId: 'home-1',
      endpoint: 'https://edge.example.test:7341',
      pairingId: 'pairing-1',
      pairingCode: 'ABCD-EFGH',
      expiresAt: '2026-07-20T01:05:00.000Z',
      edgeFingerprint: 'a'.repeat(64),
    }),
    lightCandidates: async () => ({
      lights: [
        {
          entityId: 'light.back_patio',
          name: 'Back Patio',
          reportedState: 'off' as const,
          connected: true,
          observedAt: 1_753_000_000_000,
        },
      ],
      source: 'local_edge' as const,
      edgeEndpoint: 'https://edge.example.test:7341',
    }),
    connectCamera: async (
      cameraId: string,
      source: unknown,
      homeId?: string,
    ) => {
      sourceCalls.push({cameraId, source, homeId});
      return {
        camera,
        localEdge: {
          homeId: 'home-1',
          endpoint: 'https://edge.example.test:7341',
        },
        edgeState: 'offline' as const,
      };
    },
  } as unknown as ManagedHomeClient;

  const mobile = await dependencies(control);
  assert.equal(
    await runCli(
      ['edge', 'mobile-pair', '--home', 'home-1', '--json'],
      mobile,
    ),
    0,
  );
  assert.deepEqual(JSON.parse(content(mobile.stdout)), {
    home_id: 'home-1',
    endpoint: 'https://edge.example.test:7341',
    pairing_id: 'pairing-1',
    pairing_code: 'ABCD-EFGH',
    expires_at: '2026-07-20T01:05:00.000Z',
    edge_fingerprint: 'a'.repeat(64),
  });

  const candidates = await dependencies(control);
  assert.equal(
    await runCli(
      ['lights', 'candidates', '--home', 'home-1', '--json'],
      candidates,
    ),
    0,
  );
  assert.deepEqual(JSON.parse(content(candidates.stdout)), {
    lights: [
      {
        entity_id: 'light.back_patio',
        name: 'Back Patio',
        reported_state: 'off',
        connected: true,
        observed_at: 1_753_000_000_000,
      },
    ],
    source: 'local_edge',
    edge_endpoint: 'https://edge.example.test:7341',
  });

  const cameras = await dependencies(control);
  const secretSource =
    '{"source_address":"rtsp://camera.local/live","username":"operator","password":"very-secret-camera-password","profile_token":"low"}';
  (cameras.stdin as unknown as PassThrough).end(secretSource);
  assert.equal(
    await runCli(
      [
        'cameras',
        'connect',
        'camera-authored-1',
        '--source-stdin',
        '--home',
        'home-1',
        '--json',
      ],
      cameras,
    ),
    0,
  );
  assert.deepEqual(sourceCalls, [
    {
      cameraId: 'camera-authored-1',
      source: {
        sourceAddress: 'rtsp://camera.local/live',
        username: 'operator',
        password: 'very-secret-camera-password',
        profileToken: 'low',
      },
      homeId: 'home-1',
    },
  ]);
  const output = content(cameras.stdout);
  assert.deepEqual(JSON.parse(output), {
    camera: {
      id: 'camera-authored-1',
      home_id: 'home-1',
      name: 'Backyard',
      state: 'connecting',
      source_kind: 'rtsp',
      profile: 'manual',
      calibrated: false,
      reprojection_error: null,
      cloud_inference_enabled: false,
      inference_fps: 5,
      last_frame_at: null,
    },
    local_edge: {
      home_id: 'home-1',
      endpoint: 'https://edge.example.test:7341',
    },
    edge_state: 'offline',
  });
  assert.doesNotMatch(output + content(cameras.stderr), /camera\.local|operator|very-secret/u);

  const help = await dependencies(control);
  assert.equal(
    await runCli(['cameras', 'connect', '--help'], help),
    0,
  );
  const helpText = content(help.stdout);
  assert.match(helpText, /<camera-id>.*--source-stdin/su);
  assert.doesNotMatch(helpText, /--(?:url|username|password|token)\b/u);
});

test('installer progress reserves 100% for the verified final byte count', () => {
  const status = (copiedBytes: number, totalBytes: number) =>
    updateStatusText({status: 'staging', version: '0.9.1', progress: {copiedBytes, totalBytes}});
  assert.equal(status(262_144, 262_145), 'Staging v0.9.1 · 99%');
  assert.equal(status(262_145, 262_145), 'Staging v0.9.1 · 100%');
  assert.equal(status(0, 0), 'Staging v0.9.1 · 100%');
});
