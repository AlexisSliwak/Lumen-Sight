import {access, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createPlatformSessionProtector, verifySessionProtection, type SessionProtector} from './session-store.js';
import type {RuntimePaths, SupportedArch, SupportedPlatform} from './platform-paths.js';
import type {UpdateService, UpdateState} from './update-service.js';

export interface PayloadCheck {
  readonly path: string;
  readonly ready: boolean;
  readonly detail?: string;
}

export interface LumenStatus {
  readonly name: 'LumenSight';
  readonly version: string;
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  readonly editor: PayloadCheck;
  readonly guide: PayloadCheck;
  readonly update: UpdateState | undefined;
}

export interface DoctorReport extends LumenStatus {
  readonly healthy: boolean;
  readonly credentials: PayloadCheck;
  readonly node: {
    readonly version: string;
    readonly executable: string;
    readonly supported: boolean;
  };
  readonly updateFeed: PayloadCheck | string;
  readonly directories: {
    readonly app: string;
    readonly config: string;
    readonly state: string;
    readonly cache: string;
  };
}

async function regularFile(path: string): Promise<PayloadCheck> {
  try {
    const metadata = await stat(path);
    return {
      path,
      ready: metadata.isFile(),
      ...(metadata.isFile() ? {} : {detail: 'Not a regular file.'}),
    };
  } catch (error) {
    return {
      path,
      ready: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readableManifest(feedPath: string): Promise<PayloadCheck> {
  const path = join(feedPath, 'manifest.json');
  try {
    await access(path);
    return {path, ready: true};
  } catch (error) {
    return {
      path,
      ready: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function collectStatus(options: {
  version: string;
  platform: SupportedPlatform;
  arch: SupportedArch;
  paths: RuntimePaths;
  updates?: UpdateService;
  observedUpdate?: UpdateState;
}): Promise<LumenStatus> {
  const [editor, guide, update] = await Promise.all([
    regularFile(options.paths.editor),
    regularFile(join(options.paths.guide, 'index.html')),
    options.updates ? options.updates.check() : options.observedUpdate,
  ]);
  return {
    name: 'LumenSight',
    version: options.version,
    platform: options.platform,
    arch: options.arch,
    editor,
    guide,
    update,
  };
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
const nodeSupported = Number.isInteger(nodeMajor) && nodeMajor >= 24;

export function startupReady(status: LumenStatus) {
  return status.editor.ready && status.guide.ready && nodeSupported;
}

export async function credentialCheck(
  provider: SessionProtector = createPlatformSessionProtector(),
): Promise<PayloadCheck> {
  const path = provider.protection;
  try {
    await verifySessionProtection(provider);
    return {path, ready: true};
  } catch {
    // Provider diagnostics may echo input. Keep a bounded, actionable remedy.
    const detail = path === 'linux-secret-service'
      ? 'Install secret-tool (libsecret-tools on Debian), start Secret Service and unlock the desktop keyring.'
      : path === 'windows-dpapi-current-user'
        ? 'Check the DPAPI helper installation and sign in to your interactive Windows profile.'
        : 'Unlock the login keychain and allow LumenSight to use it.';
    return {path, ready: false, detail};
  }
}

export async function collectDoctor(options: {
  version: string;
  platform: SupportedPlatform;
  arch: SupportedArch;
  paths: RuntimePaths;
  updates?: UpdateService;
  observedUpdate?: UpdateState;
  sourceName?: string;
  credentials?: SessionProtector;
}): Promise<DoctorReport> {
  const [status, updateFeed, credentials] = await Promise.all([
    collectStatus(options),
    options.sourceName ?? readableManifest(options.paths.updateFeed),
    credentialCheck(options.credentials),
  ]);
  return {
    ...status,
    healthy: startupReady(status) && credentials.ready,
    credentials,
    node: {
      version: process.versions.node,
      executable: process.execPath,
      supported: nodeSupported,
    },
    updateFeed,
    directories: {
      app: options.paths.appRoot,
      config: options.paths.config,
      state: options.paths.state,
      cache: options.paths.cache,
    },
  };
}

export function updateStatusText(state: UpdateState | undefined): string {
  if (!state) return 'Not checked this session';
  switch (state.status) {
    case 'checking':
      return 'Checking for updates';
    case 'current':
      return `Already at the latest version · v${state.version}`;
    case 'available':
      return `${state.downloaded ? 'Verified installer ready' : 'Update available'} · v${state.version}`;
    case 'staging': {
      const percent = state.progress.copiedBytes === state.progress.totalBytes
        ? 100
        : Math.floor(
            (state.progress.copiedBytes / state.progress.totalBytes) * 100,
          );
      return `Staging v${state.version} · ${percent}%`;
    }
    case 'installing':
      return `Opening installer for v${state.version}`;
    case 'unavailable':
      return `Update status unavailable · ${state.reason}`;
    case 'failed':
      return `Update failed · ${state.reason}`;
  }
}

export function renderStatus(status: LumenStatus): string {
  return [
    `LumenSight v${status.version} · ${status.platform}/${status.arch}`,
    `Home model: ${status.editor.ready ? 'ready' : 'missing'} · ${status.editor.path}`,
    `Guide: ${status.guide.ready ? 'ready' : 'missing'} · ${status.guide.path}`,
    `Update: ${updateStatusText(status.update)}`,
    '',
    'Run `lumen` in an interactive terminal to open the dashboard.',
    'Commands: login, whoami, homes, home, edge, cameras, lights, occupancy, status, doctor, update, editor, guide',
  ].join('\n');
}

export function renderDoctor(report: DoctorReport): string {
  return [
    `LumenSight diagnostics · ${report.healthy ? 'healthy' : 'needs attention'}`,
    `Version: v${report.version}`,
    `Platform: ${report.platform}/${report.arch}`,
    `Node runtime: ${report.node.supported ? 'ready' : 'unsupported'} · v${report.node.version} · ${report.node.executable}`,
    `Native editor: ${report.editor.ready ? 'ready' : 'missing'} · ${report.editor.path}`,
    `Packaged guide: ${report.guide.ready ? 'ready' : 'missing'} · ${report.guide.path}`,
    `Secure sign-in: ${report.credentials.ready ? 'ready' : report.credentials.detail} · ${report.credentials.path}`,
    typeof report.updateFeed === 'string' ? 'Update source: ' + report.updateFeed :
      `Update feed: ${report.updateFeed.ready ? 'ready' : 'unavailable'} · ${report.updateFeed.path}`,
    `Update: ${updateStatusText(report.update)}`,
    `Application: ${report.directories.app}`,
    `Config: ${report.directories.config}`,
    `State: ${report.directories.state}`,
    `Cache: ${report.directories.cache}`,
  ].join('\n');
}
