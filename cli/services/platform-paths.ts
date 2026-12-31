import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

export type SupportedPlatform = 'win32' | 'darwin' | 'linux';
export type SupportedArch = 'x64' | 'arm64';
export type InstallerKind = 'msi' | 'pkg' | 'deb' | 'rpm';

export interface PlatformContext {
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly appRoot: string;
}

export interface RuntimePaths {
  readonly appRoot: string;
  readonly cache: string;
  readonly config: string;
  readonly state: string;
  readonly updateFeed: string;
  readonly guide: string;
  readonly editor: string;
}

export function samePath(left: string, right: string) {
  return process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() :
    resolve(left) === resolve(right);
}

export function supportedPlatform(value = process.platform): SupportedPlatform {
  if (value === 'win32' || value === 'darwin' || value === 'linux') {
    return value;
  }
  throw new Error(`Lumen does not support platform "${value}".`);
}

export function supportedArch(value = process.arch): SupportedArch {
  if (value === 'x64' || value === 'arm64') {
    return value;
  }
  throw new Error(`Lumen does not support architecture "${value}".`);
}

function firstExisting(candidates: readonly string[]): string {
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export function defaultApplicationRoot(
  platform: SupportedPlatform,
  fallbackRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.LUMEN_APP_ROOT) {
    return resolve(env.LUMEN_APP_ROOT);
  }
  if (platform === 'win32') {
    return fallbackRoot;
  }
  if (platform === 'darwin') {
    const installed = '/Applications/LumenSight Editor.app/Contents/Resources';
    return existsSync(join(installed, 'app', 'package.json')) ? installed : fallbackRoot;
  }
  const installed = '/opt/lumensight';
  return existsSync(join(installed, 'package.json')) ? installed : fallbackRoot;
}

export function defaultUpdateFeed(
  platform: SupportedPlatform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.LUMEN_UPDATE_SOURCE) {
    return resolve(env.LUMEN_UPDATE_SOURCE);
  }
  if (platform === 'win32') {
    const programData = env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData';
    return join(programData, 'LumenSight', 'UpdateFeed');
  }
  if (platform === 'darwin') {
    return '/Library/Application Support/LumenSight/UpdateFeed';
  }
  return '/var/lib/lumensight/update-feed';
}

export function cacheDirectory(
  platform: SupportedPlatform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === 'win32') {
    return join(
      env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'),
      'LumenSight',
      'Lumen',
      'Cache',
    );
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Caches', 'io.lumensight.lumen');
  }
  return join(env.XDG_CACHE_HOME ?? join(home, '.cache'), 'lumensight');
}

export function configDirectory(
  platform: SupportedPlatform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === 'win32') {
    return join(
      env.APPDATA ?? join(home, 'AppData', 'Roaming'),
      'LumenSight',
      'Lumen',
    );
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'io.lumensight.lumen');
  }
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'lumensight');
}

export function stateDirectory(
  platform: SupportedPlatform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === 'win32') {
    return join(
      env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'),
      'LumenSight',
      'Lumen',
      'State',
    );
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'io.lumensight.lumen');
  }
  return join(env.XDG_STATE_HOME ?? join(home, '.local', 'state'), 'lumensight');
}

export function resolveRuntimePaths(context: PlatformContext): RuntimePaths {
  const {platform, env, home} = context;
  const root = resolve(context.appRoot);
  const profile = (path: string) =>
    env.LUMEN_RELEASE_CHANNEL === 'nightly' ? join(path, 'nightly') : path;
  const executable = platform === 'win32'
    ? 'lumen_editor_native.exe'
    : 'lumen_editor_native';
  const configuredNativeRoot = env.LUMEN_NATIVE_ROOT
    ? resolve(env.LUMEN_NATIVE_ROOT)
    : undefined;
  const configuredGuideRoot = env.LUMEN_GUIDE_ROOT
    ? resolve(env.LUMEN_GUIDE_ROOT)
    : undefined;

  const editorCandidates = [
    ...(configuredNativeRoot ? [
      join(configuredNativeRoot, executable),
      join(configuredNativeRoot, 'Release', executable),
      join(configuredNativeRoot, 'Debug', executable),
    ] : []),
    ...(platform === 'darwin' ? [join(root, '..', 'MacOS', executable)] : []),
    join(root, 'native', executable),
    join(root, executable),
    join(root, 'bin', executable),
    join(root, 'build', 'managed', 'release', 'Release', executable),
    join(root, 'build', 'managed', 'release', executable),
    join(root, 'build', 'managed', 'debug', 'Debug', executable),
    join(root, 'build', 'managed', 'debug', executable),
  ];
  const guideCandidates = [
    ...(configuredGuideRoot ? [configuredGuideRoot] : []),
    join(root, 'guide'),
    join(root, 'share', 'lumensight', 'guide'),
    join(root, 'guide-site', 'dist'),
  ];

  return {
    appRoot: root,
    cache: profile(cacheDirectory(platform, env, home)),
    config: profile(configDirectory(platform, env, home)),
    state: profile(stateDirectory(platform, env, home)),
    updateFeed: defaultUpdateFeed(platform, env),
    guide: firstExisting(guideCandidates),
    editor: firstExisting(editorCandidates),
  };
}

export function inferInstallerKind(
  platform: SupportedPlatform,
  filePath: string,
): InstallerKind {
  const extension = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
  if (platform === 'win32' && extension === 'msi') return 'msi';
  if (platform === 'darwin' && extension === 'pkg') return 'pkg';
  if (platform === 'linux' && (extension === 'deb' || extension === 'rpm')) {
    return extension;
  }
  throw new Error(`Unsupported installer "${filePath}" for ${platform}.`);
}

export function preferredInstallerKinds(
  platform: SupportedPlatform,
  osRelease?: string,
): readonly InstallerKind[] {
  if (platform === 'win32') return ['msi'];
  if (platform === 'darwin') return ['pkg'];
  let release = osRelease;
  if (release === undefined) {
    try {
      release = readFileSync('/etc/os-release', 'utf8');
    } catch {
      release = '';
    }
  }
  const fields = new Map<string, string>();
  for (const line of release.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
      .toLowerCase();
    fields.set(key, value);
  }
  const family = `${fields.get('ID') ?? ''} ${fields.get('ID_LIKE') ?? ''}`;
  if (/\b(fedora|rhel|centos|suse|opensuse|rocky|almalinux)\b/.test(family)) {
    return ['rpm', 'deb'];
  }
  return ['deb', 'rpm'];
}

export function executableDirectory(executable = process.execPath): string {
  return dirname(executable);
}
