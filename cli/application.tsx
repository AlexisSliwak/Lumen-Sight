import {createInterface} from 'node:readline/promises';
import type {Command} from 'commander';
import {Command as CommanderCommand, CommanderError} from 'commander';
import {render} from 'ink';
import type {
  CameraStatus,
  EdgeStatus,
  HomeSummary,
  LightRuntimeState,
  RuntimeSnapshot,
  SectionOccupancy,
} from '../shared/contracts.js';
import {liveGroups} from '../shared/live-status.js';
import {isAutoReturn, returnDescription} from '../shared/light-overrides.js';
import {fromWire, toWire} from '../shared/wire.js';
import {belongsToHome, Dashboard} from './dashboard.js';
import {
  createControlPlaneClient,
  openDeviceAuthorization,
  type CameraSourceInput,
  type HomeAssistantConnectionStatus,
  type ManagedHomeClient,
} from './services/control-plane.js';
import {
  collectDoctor,
  collectStatus,
  renderDoctor,
  renderStatus,
  updateStatusText,
  type DoctorReport,
} from './services/diagnostics.js';
import {createInstallerAdapter} from './services/installer.js';
import {
  ApplicationProcesses,
  GuideServer,
} from './services/processes.js';
import {
  defaultApplicationRoot,
  preferredInstallerKinds,
  resolveRuntimePaths,
  supportedArch,
  supportedPlatform,
  type RuntimePaths,
  type SupportedArch,
  type SupportedPlatform,
} from './services/platform-paths.js';
import {DirectoryUpdateSource} from './services/update-source.js';
import {updateIdentity, UpdateService} from './services/update-service.js';
import {lumenVersion, packageRoot} from './runtime.js';

interface JsonOption {
  readonly json?: boolean;
}

interface UpdateOptions {
  readonly yes?: boolean;
}

interface GuideOptions {
  readonly open?: boolean;
}

interface ManagedOptions extends JsonOption {
  readonly home?: string;
}

export interface CliDependencies {
  readonly version: string;
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  readonly paths: RuntimePaths;
  readonly updates: UpdateService;
  readonly processes: ApplicationProcesses;
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly stderr: NodeJS.WriteStream;
  readonly environment: NodeJS.ProcessEnv;
  readonly collectDoctor: () => Promise<DoctorReport>;
  readonly control?: ManagedHomeClient;
}

export function createCliDependencies(): CliDependencies {
  const platform = supportedPlatform();
  const arch = supportedArch();
  const appRoot = defaultApplicationRoot(platform, packageRoot);
  const paths = resolveRuntimePaths({
    platform,
    arch,
    env: process.env,
    home: process.env.HOME ?? process.env.USERPROFILE ?? '',
    appRoot,
  });
  const updates = new UpdateService({
    source: new DirectoryUpdateSource(paths.updateFeed, {
      preferredKinds: preferredInstallerKinds(platform),
    }),
    installer: createInstallerAdapter(platform),
    currentVersion: lumenVersion,
    platform,
    arch,
    cacheDirectory: paths.cache,
  });
  const processes = new ApplicationProcesses({
    guide: new GuideServer(paths.guide),
    editorPath: paths.editor,
  });
  const diagnostics = () =>
    collectDoctor({version: lumenVersion, platform, arch, paths, updates});
  return {
    version: lumenVersion,
    platform,
    arch,
    paths,
    updates,
    processes,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    environment: process.env,
    collectDoctor: diagnostics,
    control: createControlPlaneClient(paths, process.env),
  };
}

function writeLine(stream: NodeJS.WritableStream, value: string): void {
  stream.write(`${value}\n`);
}

function writeJson(stream: NodeJS.WritableStream, value: unknown): void {
  writeLine(stream, JSON.stringify(toWire(value), null, 2));
}

function controlPlane(dependencies: CliDependencies): ManagedHomeClient {
  return (
    dependencies.control ??
    createControlPlaneClient(dependencies.paths, dependencies.environment)
  );
}

async function readPipedStdin(
  dependencies: CliDependencies,
  purpose: string,
  maximumBytes: number,
): Promise<string> {
  if (dependencies.stdin.isTTY) {
    throw new Error(`${purpose} must be piped through stdin.`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of dependencies.stdin) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += value.length;
    if (size > maximumBytes) {
      throw new Error(`${purpose} exceeds the accepted size.`);
    }
    chunks.push(value);
  }
  const value = Buffer.concat(chunks).toString('utf8');
  if (value.trim().length === 0) {
    throw new Error(`${purpose} is empty.`);
  }
  return value;
}

async function cameraSourceFromStdin(
  dependencies: CliDependencies,
): Promise<CameraSourceInput> {
  const text = await readPipedStdin(
    dependencies,
    'Camera source JSON',
    64 * 1024,
  );
  let decoded: unknown;
  try {
    decoded = fromWire(JSON.parse(text) as unknown);
  } catch {
    throw new Error('Camera source stdin must contain one valid JSON object.');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new Error('Camera source stdin must contain one valid JSON object.');
  }
  const record = decoded as Record<string, unknown>;
  const allowed = new Set([
    'sourceAddress',
    'username',
    'password',
    'profileToken',
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new Error('Camera source JSON contains an unsupported field.');
  }
  if (
    typeof record.sourceAddress !== 'string' ||
    record.sourceAddress.trim().length === 0
  ) {
    throw new Error('Camera source JSON requires source_address.');
  }
  for (const key of ['username', 'password', 'profileToken'] as const) {
    if (
      record[key] !== undefined &&
      (typeof record[key] !== 'string' || record[key].length === 0)
    ) {
      throw new Error(`Camera source JSON field ${key} must be a string.`);
    }
  }
  return {
    sourceAddress: record.sourceAddress.trim(),
    ...(typeof record.username === 'string'
      ? {username: record.username}
      : {}),
    ...(typeof record.password === 'string'
      ? {password: record.password}
      : {}),
    ...(typeof record.profileToken === 'string'
      ? {profileToken: record.profileToken}
      : {}),
  };
}

async function homeAssistantConfigurationFromStdin(
  dependencies: CliDependencies,
): Promise<{readonly baseUrl: string; readonly accessToken: string}> {
  const text = await readPipedStdin(
    dependencies,
    'Home Assistant configuration JSON',
    32 * 1024,
  );
  let decoded: unknown;
  try {
    decoded = fromWire(JSON.parse(text) as unknown);
  } catch {
    throw new Error(
      'Home Assistant configuration stdin must contain one valid JSON object.',
    );
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new Error(
      'Home Assistant configuration stdin must contain one valid JSON object.',
    );
  }
  const record = decoded as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) => key !== 'baseUrl' && key !== 'accessToken',
    ) ||
    typeof record.baseUrl !== 'string' ||
    typeof record.accessToken !== 'string' ||
    record.baseUrl.trim().length === 0 ||
    record.accessToken.length === 0
  ) {
    throw new Error(
      'Home Assistant configuration JSON requires only base_url and access_token string fields.',
    );
  }
  return {
    baseUrl: record.baseUrl.trim(),
    accessToken: record.accessToken,
  };
}

function homeAssistantLine(status: HomeAssistantConnectionStatus): string {
  return `Home Assistant: ${status.state} · ${
    status.connected ? 'connected' : status.configured ? 'configured' : 'not configured'
  }`;
}

function modeLine(value: HomeSummary | RuntimeSnapshot): string {
  const revision = value.appliedConfigRevision == null ? '' : ` (config ${value.appliedConfigRevision})`;
  const failure = value.lifecycleError ? ' · ' + value.lifecycleError.replaceAll('_', ' ') : '';
  return `Requested ${value.lifecycle} (${value.lifecycleStatus ?? 'unconfirmed'}) · Applied ${value.appliedLifecycle ?? 'unconfirmed'}${revision}${failure}`;
}

function homeLine(home: HomeSummary): string {
  const edge = home.edgeOnline === undefined ? '' : home.edgeOnline ? '  edge online' : '  edge offline';
  return `${home.id}  ${home.name}  ${home.role}  ${modeLine(home)}  config:${home.configRevision} world:${home.worldRevision}${edge}`;
}

function edgeLine(edge: EdgeStatus): string {
  return [
    `Edge: ${edge.state}`,
    edge.id ? `id ${edge.id}` : 'not paired',
    edge.lastSeenAt ? `seen ${edge.lastSeenAt}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

function cameraLine(camera: CameraStatus): string {
  const fit = !camera.calibrated ? 'not calibrated' : camera.eyeCalibrated === false ? 'floor only'
    : camera.eyeCalibrated == null ? 'eye height unconfirmed' : 'floor and eye height calibrated';
  const status = camera.calibrationStatus ? `  calibration:${camera.calibrationStatus}` : '';
  return `${camera.id}  ${camera.name}  ${camera.state}  ${camera.sourceKind}/${camera.profile}  ${fit}${status}`;
}

function lightLine(light: LightRuntimeState): string {
  const reported = light.connected ? light.reportedState : 'unavailable';
  return [
    light.id, light.displayName, `actual:${reported}`, `desired:${light.desiredOn ? 'on' : 'off'}`,
    `mode:${light.overrideMode}`, light.classification, light.entityId, light.managed ? 'managed' : 'unmanaged',
    light.overrideMode === 'auto' ? '' : returnDescription(light.overrideUntil),
    `zones:${light.zoneIds.join(',') || 'unassigned'}`,
    light.lastReason?.replaceAll('_', ' '), light.observedAt ? `observed:${light.observedAt}` : 'no observation',
  ].filter(Boolean).join('  ');
}

function occupancyLine(section: SectionOccupancy): string {
  return `${section.sectionId}  ${section.name}  people:${section.count}  ${section.confidence}  ${section.kind}`;
}

function renderHomeStatus(snapshot: RuntimeSnapshot): string {
  const {count, rows} = liveGroups(snapshot, true);
  const issues = new Map<string, string>();
  for (const group of rows) {
    for (const {issue, open} of group.readings) {
      if (issue && open) issues.set(`${open.key}:${open.target}`, `  ! ${issue}`);
    }
  }
  const overrides = snapshot.lights.filter(light => light.overrideMode !== 'auto').length;
  return [
    `${snapshot.homeId}  ${snapshot.home.name}  ${snapshot.home.role}  config:${snapshot.configRevision} world:${snapshot.worldRevision} event:${snapshot.eventSequence}`,
    modeLine(snapshot),
    (snapshot.edge.state === 'online' ? '' : 'Last known · ') + edgeLine(snapshot.edge),
    `${count} ${count === 1 ? 'issue' : 'issues'} · ${overrides} ${overrides === 1 ? 'override' : 'overrides'}`,
    `Cameras: ${snapshot.cameras.length}`,
    ...snapshot.cameras.map(camera => cameraLine(camera) + (issues.get('cameras:' + camera.id) ?? '')),
    `Occupancy sections: ${snapshot.occupancy.length}`,
    ...snapshot.occupancy.map(section => occupancyLine(section) + (issues.get('occupancy:' + section.sectionId) ?? '')),
    `Lights: ${snapshot.lights.length}`,
    ...snapshot.lights.map(light => lightLine(light) + (issues.get('lights:' + light.id) ?? '')),
    `Zones: ${snapshot.zones.length}`,
    ...snapshot.zones.map(zone => [
      zone.id, zone.name, zone.transition.replaceAll('_', ' '), zone.active ? 'active' : 'inactive',
      zone.reasons.join(', ').replaceAll('_', ' ') || 'no reason reported',
      zone.sectionId ? `section:${zone.sectionId}` : undefined,
    ].filter(Boolean).join('  ')),
  ].join('\n');
}

async function confirmUpdate(dependencies: CliDependencies): Promise<boolean> {
  if (!dependencies.stdin.isTTY) {
    writeLine(
      dependencies.stderr,
      'lumen: confirmation requires an interactive terminal; pass --yes to continue.',
    );
    return false;
  }
  const prompt = createInterface({
    input: dependencies.stdin,
    output: dependencies.stdout,
  });
  try {
    const answer = await prompt.question(
      'Open the verified staged update installer? [y/N] ',
    );
    return answer.trim().toLowerCase() === 'y';
  } finally {
    prompt.close();
  }
}

export function createProgram(
  dependencies: CliDependencies,
  result: {exitCode: number},
): Command {
  const program = new CommanderCommand()
    .name('lumen')
    .description('LumenSight local operator command line')
    .version(dependencies.version)
    .option('--no-color', 'disable terminal color')
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({
      writeOut: (value) => dependencies.stdout.write(value),
      writeErr: (value) => dependencies.stderr.write(value),
    });

  program.action(async () => {
    if (!dependencies.stdin.isTTY || !dependencies.stdout.isTTY) {
      const status = await collectStatus({
        version: dependencies.version,
        platform: dependencies.platform,
        arch: dependencies.arch,
        paths: dependencies.paths,
        updates: dependencies.updates,
      });
      writeLine(dependencies.stdout, renderStatus(status));
      return;
    }
    const noColor =
      program.opts<{color: boolean}>().color === false ||
      dependencies.environment.NO_COLOR !== undefined;
    const instance = render(
      <Dashboard
        version={dependencies.version}
        updates={dependencies.updates}
        processes={dependencies.processes}
        diagnostics={dependencies.collectDoctor}
        control={controlPlane(dependencies)}
        noColor={noColor}
      />,
      {
        stdin: dependencies.stdin,
        stdout: dependencies.stdout,
        exitOnCtrlC: false,
      },
    );
    await instance.waitUntilExit();
  });

  program
    .command('login')
    .description('authorize this CLI without placing credentials on the command line')
    .option('--no-open', 'do not open the authorization page')
    .option('--timeout <seconds>', 'device authorization timeout', '600')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (options: {
        readonly open: boolean;
        readonly timeout: string;
        readonly json?: boolean;
      }) => {
        const client = controlPlane(dependencies);
        const authorization = await client.beginDeviceLogin();
        if (options.json) {
          writeJson(dependencies.stdout, {
            userCode: authorization.userCode,
            verificationUri: authorization.verificationUri,
            expiresIn: authorization.expiresIn,
          });
        } else {
          writeLine(
            dependencies.stdout,
            `Open ${authorization.verificationUri} and enter ${authorization.userCode}.`,
          );
        }
        if (options.open) openDeviceAuthorization(authorization);
        const timeout = Number(options.timeout);
        if (!Number.isFinite(timeout) || timeout <= 0) {
          throw new Error('--timeout must be a positive number of seconds.');
        }
        await client.pollDeviceLogin(authorization, timeout);
        const user = await client.whoami();
        if (!options.json) {
          writeLine(dependencies.stdout, `Signed in as ${user.email}.`);
        }
      },
    );

  program
    .command('logout')
    .description('revoke the current CLI session')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      await controlPlane(dependencies).logout();
      if (options.json) writeJson(dependencies.stdout, {loggedOut: true});
      else writeLine(dependencies.stdout, 'Signed out.');
    });

  program
    .command('whoami')
    .description('show the signed-in account and household roles')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      const user = await controlPlane(dependencies).whoami();
      if (options.json) {
        writeJson(dependencies.stdout, user);
      } else {
        writeLine(dependencies.stdout, user.email);
        for (const membership of user.memberships) {
          writeLine(
            dependencies.stdout,
            `${membership.householdName}  ${membership.role}`,
          );
        }
      }
    });

  const homes = program
    .command('homes')
    .description('list, create, and select managed homes');
  homes
    .command('list')
    .description('list homes available to the signed-in account')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      const available = await controlPlane(dependencies).listHomes();
      if (options.json) writeJson(dependencies.stdout, {homes: available});
      else if (available.length === 0) {
        writeLine(dependencies.stdout, 'No homes are available.');
      } else {
        available.forEach((home) => writeLine(dependencies.stdout, homeLine(home)));
      }
    });
  homes
    .command('create')
    .description('create an empty draft home for edge-guided setup')
    .requiredOption('--name <name>', 'home display name')
    .option('--household <id>', 'household id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (options: {
        readonly name: string;
        readonly household?: string;
        readonly json?: boolean;
      }) => {
        const client = controlPlane(dependencies);
        const snapshot = await client.createHome({
          name: options.name,
          ...(options.household ? {householdId: options.household} : {}),
        });
        await client.selectHome(snapshot.home.id);
        const pairing = await client.pairEdge(snapshot.home.id);
        const current = await client.homeStatus(snapshot.home.id);
        if (options.json) {
          writeJson(dependencies.stdout, {
            ...current,
            edgePairing: {
              pairingId: pairing.pairingId,
              pairingCode: pairing.pairingCode,
              expiresAt: pairing.expiresAt,
            },
          });
        }
        else {
          writeLine(
            dependencies.stdout,
            `Created and selected ${current.home.name} (${current.home.id}) in draft mode.`,
          );
          writeLine(
            dependencies.stdout,
            `Pairing code ${pairing.pairingCode} expires at ${pairing.expiresAt}.`,
          );
          writeLine(
            dependencies.stdout,
            'After the edge claims this home, bind its local HTTPS endpoint, review `lumen lights candidates`, and explicitly add the initial lights.',
          );
        }
      },
    );
  homes
    .command('select')
    .description('select the default home for later commands')
    .argument('<home-id>')
    .option('--json', 'emit machine-readable JSON')
    .action(async (homeId: string, options: JsonOption) => {
      const home = await controlPlane(dependencies).selectHome(homeId);
      if (options.json) writeJson(dependencies.stdout, home);
      else writeLine(dependencies.stdout, `Selected ${home.name} (${home.id}).`);
    });

  const home = program.command('home').description('inspect the selected home');
  home
    .command('status')
    .description('show requested and applied modes, issues, cameras, occupancy, lights, and zones')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const snapshot = await controlPlane(dependencies).homeStatus(options.home);
      if (!belongsToHome(snapshot, options.home ?? snapshot.homeId)) {
        throw new Error('Unexpected property in the readings. Refresh the property.');
      }
      if (options.json) writeJson(dependencies.stdout, snapshot);
      else writeLine(dependencies.stdout, renderHomeStatus(snapshot));
    });
  home
    .command('activate')
    .description('complete the Owner review and enable physical automation')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const updated = await controlPlane(dependencies).setHomeLifecycle(
        'active',
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, updated);
      else {
        writeLine(
          dependencies.stdout,
          `Activation requested for ${updated.name} (${updated.id}). ${modeLine(updated)}`,
        );
      }
    });
  home
    .command('shadow')
    .description('request shadow mode while retaining live decisions')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const updated = await controlPlane(dependencies).setHomeLifecycle(
        'shadow',
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, updated);
      else {
        writeLine(
          dependencies.stdout,
          `Shadow mode requested for ${updated.name} (${updated.id}). ${modeLine(updated)}`,
        );
      }
    });

  const edge = program.command('edge').description('pair and inspect an edge');
  edge
    .command('status')
    .description('show the active edge lease')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const status = await controlPlane(dependencies).edgeStatus(options.home);
      if (options.json) writeJson(dependencies.stdout, status);
      else writeLine(dependencies.stdout, edgeLine(status));
    });
  edge
    .command('pair')
    .description('create a one-time edge pairing code')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const pairing = await controlPlane(dependencies).pairEdge(options.home);
      if (options.json) writeJson(dependencies.stdout, pairing);
      else {
        writeLine(
          dependencies.stdout,
          `Pairing code ${pairing.pairingCode} expires at ${pairing.expiresAt}.`,
        );
      }
    });
  edge
    .command('release')
    .description('locally fence and release the current edge before replacement')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const home = await controlPlane(dependencies).releaseEdge(options.home);
      if (options.json) writeJson(dependencies.stdout, {released: true, home});
      else {
        writeLine(
          dependencies.stdout,
          `Released the edge for ${home.name} (${home.id}); replacement pairing is now allowed.`,
        );
      }
    });
  edge
    .command('connect-local')
    .description('securely bind this CLI to the HTTPS API on a property edge')
    .requiredOption('--home <id>', 'home id')
    .requiredOption('--endpoint <https-origin>', 'local edge HTTPS origin')
    .option(
      '--token-stdin',
      'read the local edge token from piped stdin instead of LUMEN_EDGE_LOCAL_TOKEN',
    )
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (options: {
        readonly home: string;
        readonly endpoint: string;
        readonly tokenStdin?: boolean;
        readonly json?: boolean;
      }) => {
        const token = options.tokenStdin
          ? (
              await readPipedStdin(
                dependencies,
                'Local edge token',
                8 * 1024,
              )
            ).trim()
          : dependencies.environment.LUMEN_EDGE_LOCAL_TOKEN;
        if (!token) {
          throw new Error(
            'Set LUMEN_EDGE_LOCAL_TOKEN or pass --token-stdin with a piped token.',
          );
        }
        const binding = await controlPlane(dependencies).connectLocalEdge(
          options.home,
          options.endpoint,
          token,
        );
        if (options.json) writeJson(dependencies.stdout, binding);
        else {
          writeLine(
            dependencies.stdout,
            `Bound local edge for ${binding.homeId} at ${binding.endpoint}.`,
          );
        }
      },
    );
  edge
    .command('home-assistant')
    .description(
      'validate and securely store a Home Assistant connection on the local edge',
    )
    .requiredOption(
      '--config-stdin',
      'read base_url and access_token JSON from piped stdin',
    )
    .requiredOption('--home <id>', 'home id')
    .option('--json', 'emit redacted machine-readable connection status')
    .action(
      async (options: {
        readonly configStdin: boolean;
        readonly home: string;
        readonly json?: boolean;
      }) => {
        const configuration = await homeAssistantConfigurationFromStdin(
          dependencies,
        );
        const status = await controlPlane(
          dependencies,
        ).configureHomeAssistant(configuration, options.home);
        if (options.json) writeJson(dependencies.stdout, status);
        else writeLine(dependencies.stdout, homeAssistantLine(status));
      },
    );
  edge
    .command('mobile-pair')
    .description('create a one-time phone mapping pairing on the local edge')
    .requiredOption('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (options: {readonly home: string; readonly json?: boolean}) => {
        const pairing = await controlPlane(dependencies).createMobilePairing(
          options.home,
        );
        if (options.json) writeJson(dependencies.stdout, pairing);
        else {
          writeLine(
            dependencies.stdout,
            `Mobile pairing code ${pairing.pairingCode} expires at ${pairing.expiresAt}.`,
          );
          writeLine(
            dependencies.stdout,
            `Verify edge fingerprint ${pairing.edgeFingerprint}.`,
          );
        }
      },
    );

  const cameras = program
    .command('cameras')
    .description('discover and manage fixed cameras');
  cameras
    .command('list')
    .description('list authored cameras and live health')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const values = await controlPlane(dependencies).listCameras(options.home);
      if (options.json) writeJson(dependencies.stdout, {cameras: values});
      else if (values.length === 0) writeLine(dependencies.stdout, 'No cameras.');
      else values.forEach((camera) => writeLine(dependencies.stdout, cameraLine(camera)));
    });
  cameras
    .command('discover')
    .description('ask the property edge to discover ONVIF cameras')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const discovery = await controlPlane(dependencies).discoverCameras(
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, discovery);
      else {
        writeLine(
          dependencies.stdout,
          `Discovery: ${discovery.discoveryState} via ${discovery.source}`,
        );
        discovery.cameras.forEach((camera) =>
          writeLine(
            dependencies.stdout,
            `${camera.discoveryId}  ${camera.name}  ${
              camera.profiles.length > 0
                ? camera.profiles.join('/')
                : 'profile pending'
            }`,
          ),
        );
      }
    });
  cameras
    .command('connect')
    .description('bind an edge-owned ONVIF/RTSP source to an authored camera')
    .argument('<camera-id>', 'authored world camera id')
    .requiredOption(
      '--source-stdin',
      'read source_address and optional username/password/profile_token JSON from piped stdin',
    )
    .option(
      '--name <display-name>',
      'camera display name when first adding the authored ID to the catalog',
    )
    .option(
      '--profile <T|S|manual>',
      'authored profile (default: T for ONVIF, manual for RTSP)',
    )
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (
        cameraId: string,
        options: ManagedOptions & {
          readonly sourceStdin: boolean;
          readonly name?: string;
          readonly profile?: string;
        },
      ) => {
        const source = await cameraSourceFromStdin(dependencies);
        if (
          options.profile !== undefined &&
          options.profile !== 'T' &&
          options.profile !== 'S' &&
          options.profile !== 'manual'
        ) {
          throw new Error('--profile must be T, S, or manual.');
        }
        const connected = await controlPlane(dependencies).connectCamera(
          cameraId,
          {
            ...source,
            ...(options.name ? {displayName: options.name} : {}),
            ...(options.profile
              ? {profile: options.profile as 'T' | 'S' | 'manual'}
              : {}),
          },
          options.home,
        );
        if (options.json) writeJson(dependencies.stdout, connected);
        else {
          writeLine(
            dependencies.stdout,
            `Bound ${connected.camera.name} (${connected.camera.id}) to the local edge; edge state ${connected.edgeState}.`,
          );
        }
      },
    );
  cameras
    .command('calibrate')
    .description('submit mobile-assisted fiducial observations for edge solving')
    .argument('<camera-id>')
    .requiredOption(
      '--point <image-x,image-y,world-x,world-z...>',
      'at least four image/world floor correspondences',
    )
    .requiredOption('--floor-y <meters>', 'authored floor height')
    .requiredOption('--forward <x,y,z>', 'camera forward vector in world space')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (
        cameraId: string,
        options: ManagedOptions & {
          readonly point: readonly string[];
          readonly floorY: string;
          readonly forward: string;
        },
      ) => {
        const correspondences = options.point.map((value) => {
          const values = value.split(',').map(Number);
          if (
            values.length !== 4 ||
            values.some((candidate) => !Number.isFinite(candidate))
          ) {
            throw new Error(
              `Invalid --point "${value}"; use image-x,image-y,world-x,world-z.`,
            );
          }
          return {
            imageX: values[0]!,
            imageY: values[1]!,
            worldX: values[2]!,
            worldZ: values[3]!,
          };
        });
        if (correspondences.length < 4) {
          throw new Error('At least four --point values are required.');
        }
        const floorY = Number(options.floorY);
        const forward = options.forward.split(',').map(Number);
        if (!Number.isFinite(floorY)) {
          throw new Error('--floor-y must be a finite number.');
        }
        if (
          forward.length !== 3 ||
          forward.some((candidate) => !Number.isFinite(candidate))
        ) {
          throw new Error('--forward must contain three finite numbers.');
        }
        const camera = await controlPlane(dependencies).calibrateCamera(
          cameraId,
          {
            correspondences,
            floorY,
            forwardWorld: [forward[0]!, forward[1]!, forward[2]!],
          },
          options.home,
        );
        if (options.json) writeJson(dependencies.stdout, camera);
        else writeLine(dependencies.stdout, cameraLine(camera));
      },
    );
  cameras
    .command('remove')
    .description('remove a camera binding')
    .argument('<camera-id>')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (cameraId: string, options: ManagedOptions) => {
      const removed = await controlPlane(dependencies).removeCamera(
        cameraId,
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, removed);
      else writeLine(dependencies.stdout, `Removed camera ${cameraId}.`);
    });
  cameras
    .command('cloud-inference')
    .description('set Owner consent for encrypted memory-only fallback')
    .argument('<camera-id>')
    .argument('<state>', 'on or off')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (
        cameraId: string,
        state: string,
        options: ManagedOptions,
      ) => {
        if (state !== 'on' && state !== 'off') {
          throw new Error('state must be on or off.');
        }
        const camera =
          await controlPlane(dependencies).setCameraCloudInference(
            cameraId,
            state === 'on',
            options.home,
          );
        if (options.json) writeJson(dependencies.stdout, camera);
        else {
          writeLine(
            dependencies.stdout,
            `${camera.name}: encrypted cloud inference ${camera.cloudInferenceEnabled ? 'enabled' : 'disabled'}.`,
          );
        }
      },
    );

  const lights = program
    .command('lights')
    .description('list and explicitly manage Home Assistant lights');
  lights
    .command('candidates')
    .description('list selectable Home Assistant lights from the bound local edge')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const candidates = await controlPlane(dependencies).lightCandidates(
        options.home,
      );
      if (options.json) {
        writeJson(dependencies.stdout, {
          ...candidates,
          lights: candidates.lights.map((light) => ({
            entityId: light.entityId,
            name: light.name,
            reportedState: light.reportedState,
            connected: light.connected,
            observedAt: light.observedAt,
          })),
        });
      }
      else if (candidates.lights.length === 0) {
        writeLine(dependencies.stdout, 'No Home Assistant light candidates.');
      } else {
        candidates.lights.forEach((light) =>
          writeLine(
            dependencies.stdout,
            `${light.entityId}  ${light.name}  actual:${light.reportedState}  ${
              light.connected ? 'connected' : 'unavailable'
            }`,
          ),
        );
      }
    });
  lights
    .command('list')
    .description('show every light with actual and desired state')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const values = await controlPlane(dependencies).listLights(options.home);
      if (options.json) writeJson(dependencies.stdout, {lights: values});
      else if (values.length === 0) writeLine(dependencies.stdout, 'No lights.');
      else values.forEach((light) => writeLine(dependencies.stdout, lightLine(light)));
    });
  lights
    .command('add')
    .description('add one edge-attested Home Assistant candidate')
    .requiredOption('--entity <entity-id>', 'Home Assistant entity id')
    .option('--name <name>', 'display name (defaults to Home Assistant name)')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (options: ManagedOptions & {
        readonly entity: string;
        readonly name?: string;
      }) => {
        const light = await controlPlane(dependencies).addLight(
          {
            entityId: options.entity,
            displayName: options.name ?? '',
          },
          options.home,
        );
        if (options.json) writeJson(dependencies.stdout, light);
        else writeLine(dependencies.stdout, lightLine(light));
      },
    );
  lights
    .command('assign')
    .description('assign a light to authored zones and enable management')
    .argument('<light-id>')
    .requiredOption('--zone <ids...>', 'one or more zone ids')
    .option('--no-managed', 'leave the light unmanaged')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (
        lightId: string,
        options: ManagedOptions & {
          readonly zone: readonly string[];
          readonly managed: boolean;
        },
      ) => {
        const light = await controlPlane(dependencies).assignLight(
          lightId,
          options.zone,
          options.managed,
          options.home,
        );
        if (options.json) writeJson(dependencies.stdout, light);
        else writeLine(dependencies.stdout, lightLine(light));
      },
    );
  lights
    .command('classify')
    .description('mark a light indoor or bounded-property outdoor')
    .argument('<light-id>')
    .argument('<classification>', 'indoor or outdoor_property')
    .option(
      '--inferred-occupancy',
      'allow blind-section occupancy to demand this fixture',
    )
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (
        lightId: string,
        classification: string,
        options: ManagedOptions & {readonly inferredOccupancy?: boolean},
      ) => {
        if (
          classification !== 'indoor' &&
          classification !== 'outdoor_property'
        ) {
          throw new Error(
            'classification must be indoor or outdoor_property.',
          );
        }
        const light = await controlPlane(dependencies).classifyLight(
          lightId,
          classification,
          options.inferredOccupancy ?? false,
          options.home,
        );
        if (options.json) writeJson(dependencies.stdout, light);
        else writeLine(dependencies.stdout, lightLine(light));
      },
    );
  lights
    .command('set')
    .description('force a light on or off until Resume Auto or a chosen return condition')
    .argument('<light-id>')
    .argument('<state>', 'on or off')
    .option('--return-to-auto <choice>', 'manual (default), 15m, 1h, 4h, or when_empty')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(
      async (lightId: string, state: string, options: ManagedOptions & {returnToAuto?: string}) => {
        if (state !== 'on' && state !== 'off') {
          throw new Error('state must be on or off.');
        }
        const policy = options.returnToAuto ?? 'manual';
        if (!isAutoReturn(policy)) throw new Error('Choose manual, 15m, 1h, 4h, or when_empty.');
        const client = controlPlane(dependencies);
        const mode = state === 'on' ? 'forced_on' : 'forced_off';
        const light = policy === 'manual' ? await client.setLight(lightId, mode, options.home)
          : await client.setLight(lightId, mode, options.home, undefined, undefined, {returnToAuto: policy});
        if (options.json) writeJson(dependencies.stdout, light);
        else writeLine(dependencies.stdout, `Force ${state} requested. Check device feedback.\n${lightLine(light)}`);
      },
    );
  lights
    .command('resume-auto')
    .description('return a light to automatic zone control')
    .argument('<light-id>')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (lightId: string, options: ManagedOptions) => {
      const light = await controlPlane(dependencies).resumeAuto(
        lightId,
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, light);
      else writeLine(dependencies.stdout, `Resume Auto requested. Check device feedback.\n${lightLine(light)}`);
    });

  const occupancy = program
    .command('occupancy')
    .description('inspect and reconcile blind-section occupancy');
  occupancy
    .command('list')
    .description('show section person counts and uncertainty')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: ManagedOptions) => {
      const sections = await controlPlane(dependencies).listOccupancy(
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, {sections});
      else if (sections.length === 0) {
        writeLine(dependencies.stdout, 'No occupancy sections.');
      } else {
        sections.forEach((section) =>
          writeLine(dependencies.stdout, occupancyLine(section)),
        );
      }
    });
  occupancy
    .command('clear')
    .description('clear an uncertain section count after operator review')
    .argument('<section-id>')
    .option('--home <id>', 'home id')
    .option('--json', 'emit machine-readable JSON')
    .action(async (sectionId: string, options: ManagedOptions) => {
      const {cleanupWarning, ...receipt} = await controlPlane(dependencies).clearOccupancy(
        sectionId,
        options.home,
      );
      if (options.json) writeJson(dependencies.stdout, receipt);
      else writeLine(dependencies.stdout, `Occupancy reconciliation queued for ${receipt.sectionId} (${receipt.requestId}).`);
      if (cleanupWarning) writeLine(dependencies.stderr, cleanupWarning);
    });

  program
    .command('status')
    .description('show installed payload and update status')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      const status = await collectStatus({
        version: dependencies.version,
        platform: dependencies.platform,
        arch: dependencies.arch,
        paths: dependencies.paths,
        updates: dependencies.updates,
      });
      writeLine(
        dependencies.stdout,
        options.json ? JSON.stringify(status, null, 2) : renderStatus(status),
      );
    });

  program
    .command('doctor')
    .description('inspect the installed runtime and payload')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      const report = await dependencies.collectDoctor();
      writeLine(
        dependencies.stdout,
        options.json ? JSON.stringify(report, null, 2) : renderDoctor(report),
      );
      if (!report.healthy) result.exitCode = 1;
    });

  program
    .command('update')
    .description('stage and open the latest compatible installer')
    .option('-y, --yes', 'skip the interactive confirmation')
    .action(async (options: UpdateOptions) => {
      const checked = await dependencies.updates.check();
      if (checked.status === 'current') {
        writeLine(dependencies.stdout, updateStatusText(checked));
        return;
      }
      if (checked.status !== 'available') {
        writeLine(dependencies.stderr, updateStatusText(checked));
        result.exitCode = 1;
        return;
      }
      writeLine(
        dependencies.stdout,
        `Update available · v${checked.version}`,
      );
      if (checked.candidate.notes) writeLine(dependencies.stdout, checked.candidate.notes);
      let lastProgress = '';
      let confirmed = false;
      const finalState = await dependencies.updates.install({
        reviewed: updateIdentity(checked.candidate),
        confirm: async () => {
          confirmed = options.yes || (await confirmUpdate(dependencies));
          return confirmed;
        },
        onState: (state) => {
          if (state.status !== 'staging') return;
          const progress = updateStatusText(state);
          if (progress !== lastProgress) {
            lastProgress = progress;
            writeLine(dependencies.stdout, progress);
          }
        },
        beforeHandoff: () => dependencies.processes.stopAll(),
      });
      if (!confirmed && finalState.status === 'available') {
        writeLine(
          dependencies.stdout,
          'Update cancelled. The verified installer remains staged.',
        );
        if (!dependencies.stdin.isTTY && !options.yes) result.exitCode = 1;
        return;
      }
      writeLine(
        finalState.status === 'failed'
          ? dependencies.stderr
          : dependencies.stdout,
        updateStatusText(finalState),
      );
      if (finalState.status !== 'installing') result.exitCode = 1;
    });

  program
    .command('editor')
    .description('open the installed native home model editor')
    .option('--home <id>', 'open a managed home by id')
    .action(async (options: {readonly home?: string}) => {
      try {
        if (options.home) {
          const client = controlPlane(dependencies);
          await client.homeStatus(options.home);
          await dependencies.processes.launchEditor([
            '--home',
            options.home,
            '--endpoint',
            client.endpoint,
          ]);
          writeLine(
            dependencies.stdout,
            `Managed home ${options.home} opened.`,
          );
        } else {
          await dependencies.processes.launchEditor();
          writeLine(dependencies.stdout, 'Home model opened.');
        }
      } catch (error) {
        writeLine(
          dependencies.stderr,
          `lumen: unable to open the home model: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        result.exitCode = 1;
      }
    });

  program
    .command('guide')
    .description('serve the packaged operator guide locally')
    .option('--no-open', 'serve without opening a browser')
    .action(async (options: GuideOptions) => {
      try {
        const url = await dependencies.processes.guide.start(options.open);
        writeLine(dependencies.stdout, `Lumen guide · ${url}`);
        writeLine(dependencies.stdout, 'Press Ctrl+C to stop.');
        await new Promise<void>((resolveSignal) => {
          const stop = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            resolveSignal();
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
        await dependencies.processes.stopAll();
      } catch (error) {
        writeLine(
          dependencies.stderr,
          `lumen: unable to serve the guide: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        result.exitCode = 1;
      }
    });

  return program;
}

export async function runCli(
  argv: readonly string[],
  dependencies = createCliDependencies(),
): Promise<number> {
  const result = {exitCode: 0};
  const program = createProgram(dependencies, result);
  try {
    await program.parseAsync([...argv], {from: 'user'});
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? 0 : 2;
    }
    writeLine(
      dependencies.stderr,
      `lumen: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  return result.exitCode;
}
