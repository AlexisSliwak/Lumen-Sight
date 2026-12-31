import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {access, lstat, mkdtemp, readFile, realpath, rm, rmdir, unlink} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {basename, dirname, join, posix, resolve, win32} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {dataFormats, runningChannel} from '../../shared/releases.js';
import {acquireDirectory, writeLockedFile} from './directory-lock.js';
import {readyInstaller} from './studio-updates.js';
import {UpdateLock} from './update-service.js';
import {forgetPending, postponedUpdate} from './update-source.js';
import {cleanPortable, portablePaths, replacePortable, type PortablePlan} from './portable-update.js';
import {cacheDirectory, preferredInstallerKinds, samePath, supportedArch, supportedPlatform,
  type InstallerKind, type SupportedArch, type SupportedPlatform} from './platform-paths.js';

export type Product = 'studio' | 'editor';
export type Package = {file: string; sha256: string; size: number; version: string; kind: InstallerKind};
export type Replacement = {product: Product; pid: number; current: Package; next: Package};

export function installPaths(product: Product, platform: SupportedPlatform = supportedPlatform(),
  arch: SupportedArch = supportedArch(), programFiles = process.env.ProgramFiles ?? process.env.ProgramW6432) {
  const windows = platform === 'win32';
  const mac = platform === 'darwin';
  const studio = product === 'studio';
  const path = windows ? win32 : posix;
  if (windows && (!programFiles || !win32.isAbsolute(programFiles))) throw new Error('Cannot locate Program Files. Start the installed app from its original shortcut and retry.');
  const root = windows ? path.join(programFiles ?? '', 'LumenSight', studio ? 'LumenSight Studio ' + arch : 'Lumen') :
    mac ? (studio ? '/Applications/LumenSight.app/Contents' : '/Applications/LumenSight Editor.app/Contents') :
    (studio ? '/opt/lumensight-studio' : '/opt/lumensight');
  const resources = mac ? path.join(root, 'Resources') : studio ? path.join(root, 'resources') : root;
  const engine = studio ? path.join(resources, 'engine') : resources;
  const executable = studio ? path.join(root, mac ? 'MacOS/Electron' : windows ? 'LumenSight.exe' : 'LumenSight') :
    path.join(root, mac ? 'MacOS' : 'native', windows ? 'lumen_editor_native.exe' : 'lumen_editor_native');
  return {executable, engine, manifest: path.join(engine, 'app/package.json'),
    studioManifest: studio ? path.join(resources, 'app/package.json') : undefined,
    node: path.join(engine, windows ? 'runtime/node.exe' : 'runtime/bin/node')};
}

type Paths = ReturnType<typeof installPaths>;

async function regular(file: string) {
  const meta = await lstat(file);
  if (!meta.isFile() || !samePath(await realpath(file), file)) throw new Error('The installed file moved.');
  return meta;
}

export function isPortableStudio(executable: string) {
  // An incomplete environment must never turn an unknown system install into
  // a folder we manage ourselves. System preflight explains how to recover.
  try { return !samePath(executable, installPaths('studio').executable); }
  catch { return false; }
}

async function packageMetadata(path: string) {
  if ((await regular(path)).size > 128 * 1024) throw new Error('Invalid application metadata.');
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object' || !('version' in value) || typeof value.version !== 'string' ||
      !('name' in value) || !('platform' in value) || value.platform !== process.platform ||
      !('arch' in value) || value.arch !== process.arch) throw new Error('The installed build does not match this computer.');
  runningChannel(value.version);
  return {name: value.name, version: value.version, desktopFormat: 'desktopFormat' in value ? value.desktopFormat : undefined};
}

/** Only a transaction with two verified packages can recover a split or truncated
 * install. Inspect every surviving file before treating any missing file as recoverable. */
export async function installedVersion(paths: Paths, transaction?: Replacement) {
  async function inspect<T>(read: Promise<T>) {
    try { return await read; }
    catch (error) {
      if (transaction && (error instanceof SyntaxError ||
          (error instanceof Error && 'code' in error && error.code === 'ENOENT'))) return undefined;
      throw error;
    }
  }
  const executable = await inspect(regular(paths.executable));
  const node = await inspect(regular(paths.node));
  const app = await inspect(packageMetadata(paths.manifest));
  if (app && (app.name !== '@lumensight/lumen' || app.desktopFormat !== dataFormats.desktop)) {
    throw new Error('The installed data format changed.');
  }
  const studio = paths.studioManifest ? await inspect(packageMetadata(paths.studioManifest)) : undefined;
  if (studio && studio.name !== (runningChannel(studio.version) === 'nightly' ? 'lumensight-nightly' : 'lumensight')) {
    throw new Error('The installed Studio build changed.');
  }
  if (!executable || !node || !app || (paths.studioManifest && studio?.version !== app.version)) {
    if (transaction && [app, studio].every(part => !part ||
        part.version === transaction.current.version || part.version === transaction.next.version)) return undefined;
    throw new Error('Studio and its editor must be the same release.');
  }
  return app.version;
}

export async function verifyPackage(pkg: Package, signal?: AbortSignal) {
  const file = await regular(pkg.file);
  if (file.size !== pkg.size || pkg.size < 1 || !pkg.file.toLowerCase().endsWith('.' + pkg.kind)) {
    throw new Error('The installer changed. Check for updates and download it again.');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(pkg.file, {signal})) hash.update(chunk);
  if (hash.digest('hex') !== pkg.sha256.toLowerCase()) {
    throw new Error('The saved installer did not verify. Download it again.');
  }
}

// All command lines are owned by the application. Only the package manager is elevated.
export function installCommand({file, kind}: Package, systemRoot = process.env.SystemRoot) {
  switch (kind) {
    case 'msi':
      if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Could not locate Windows Installer.');
      return {program: win32.join(systemRoot, 'System32', 'msiexec.exe'), args: ['/i', file, '/passive', '/norestart']};
    case 'pkg':
      return {program: '/usr/bin/osascript', args: ['-e', 'on run argv', '-e',
        'do shell script "/usr/sbin/installer -pkg " & quoted form of (item 1 of argv) & " -target /" with administrator privileges',
        '-e', 'end run', '--', file]};
    case 'deb': return {program: '/usr/bin/pkexec', args: ['/usr/bin/dpkg', '--install', file]};
    case 'rpm': return {program: '/usr/bin/pkexec', args: ['/usr/bin/rpm', '-U', '--oldpackage', '--replacepkgs', file]};
  }
}

export type Outcome = 'updated' | 'unchanged' | 'restored' | 'interrupted' | 'repair';
interface InstallerActions {
  version(): Promise<string | undefined>;
  verify(pkg: Package): Promise<void>;
  install(pkg: Package): Promise<boolean>;
  healthy(version: string): Promise<boolean>;
}

/** A package manager may report failure after committing. Inspect the result before deciding on recovery. */
export async function replacePackage({current, next}: Replacement, actions: InstallerActions): Promise<Outcome> {
  const {version, verify, install} = actions;
  // A failed status query is a failed startup check. The version checks
  // below still fence recovery against a different or unreadable install.
  const healthy = (value: string) => actions.healthy(value).catch(() => false);
  try {
    await verify(current);
    await verify(next);
    if (await version() !== current.version) return 'interrupted';
  } catch { return 'interrupted'; }
  await install(next).catch(() => false);
  try {
    const actual = await version();
    if (actual === next.version && await healthy(actual)) return 'updated';
    if (actual === current.version && await healthy(actual)) return 'unchanged';
    // A concurrent installation must win. A failed inspection must retain the recovery package.
    if (actual && actual !== current.version && actual !== next.version) return 'interrupted';
    await verify(current);
    if (await version() !== actual) return 'interrupted';
    await install(current).catch(() => false);
    if (await version() === current.version && await healthy(current.version)) return 'restored';
  } catch { /* Leave the verified recovery package available for a manual repair. */ }
  return 'repair';
}

export function updateDirectory(product: Product) {
  return join(cacheDirectory(supportedPlatform()), product + '-restart');
}

function completed(program: string, args: string[], env: NodeJS.ProcessEnv, timeout?: number) {
  return new Promise<boolean>(resolveRun => {
    const child = spawn(program, args, {env, stdio: 'ignore', windowsHide: false, ...(timeout ? {timeout, killSignal: 'SIGKILL'} : {})});
    child.once('error', () => resolveRun(false));
    child.once('exit', code => resolveRun(code === 0));
  });
}

export function startupEnvironment(profile: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Xlib falls back to the original home when XAUTHORITY is absent.
  return {...env, APPDATA: profile, LOCALAPPDATA: profile, HOME: profile, USERPROFILE: profile,
    TMPDIR: profile, TEMP: profile, TMP: profile, XDG_DATA_HOME: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_STATE_HOME: profile,
    ...(process.platform === 'linux' && env.DISPLAY && !env.XAUTHORITY
      ? {XAUTHORITY: join(env.HOME || homedir(), '.Xauthority')} : {})};
}

async function probe(product: Product, executable: string) {
  const profile = await mkdtemp(join(tmpdir(), 'lumensight-startup-'));
  try {
    return await completed(executable, product === 'studio' ? ['--desktop-smoke-test'] :
      ['--startup-smoke-test', '--renderer=portable'], startupEnvironment(profile), 90_000);
  } finally { await rm(profile, {recursive: true, force: true, maxRetries: 3}).catch(() => {}); }
}

export async function configuredDeb(product: Product, version: string) {
  const name = product === 'studio' ? 'lumensight-studio' : 'lumensight';
  const {stdout} = await promisify(execFile)('/usr/bin/dpkg-query',
    ['-W', '--showformat=${db:Status-Status} ${db:Status-Eflag} ${Version}', name],
    {timeout: 10_000, maxBuffer: 1024, killSignal: 'SIGKILL'});
  return stdout === 'installed ok ' + version.replace('-nightly.', '~nightly.');
}

async function stopped(pid: number) {
  for (let attempt = 0; attempt < 300; ++attempt) {
    try { process.kill(pid, 0); }
    catch (error) { return error instanceof Error && 'code' in error && error.code === 'ESRCH'; }
    await delay(100);
  }
  return false;
}

function isPackage(value: unknown): value is Package {
  return !!value && typeof value === 'object' && 'version' in value && typeof value.version === 'string' &&
    'size' in value && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size > 0 &&
    'sha256' in value && typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/iu.test(value.sha256) &&
    'file' in value && typeof value.file === 'string' && resolve(value.file) === value.file &&
    'kind' in value && value.kind === preferredInstallerKinds(supportedPlatform())[0];
}

export type RestartPlan = Replacement | PortablePlan;

function isRelease(value: unknown): value is {version: string; sha256: string} {
  return !!value && typeof value === 'object' && 'version' in value && typeof value.version === 'string' &&
    'sha256' in value && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.sha256);
}

function isReplacement(value: unknown): value is RestartPlan {
  if (!value || typeof value !== 'object' || !('product' in value && (value.product === 'studio' || value.product === 'editor')) ||
      !('pid' in value && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 1) ||
      !('current' in value && 'next' in value)) return false;
  if ('portable' in value) {
    const folder = value.portable;
    return value.product === 'studio' && !!folder && typeof folder === 'object' &&
      'root' in folder && typeof folder.root === 'string' && 'work' in folder && typeof folder.work === 'string' &&
      isRelease(value.current) && isRelease(value.next) && 'archiveSha256' in value.next &&
      typeof value.next.archiveSha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.next.archiveSha256);
  }
  return isPackage(value.current) && isPackage(value.next);
}

async function preflight(plan: RestartPlan, directory: string) {
  runningChannel(plan.next.version);
  if (plan.next.version === plan.current.version) throw new Error();
  const paths = 'portable' in plan ? portablePaths(plan.portable.root) : installPaths(plan.product);
  if (!samePath(fileURLToPath(import.meta.url), join(paths.engine, 'app/dist/cli/services/package-runner.js')) ||
      await installedVersion(paths) !== plan.current.version) throw new Error();
  if ('portable' in plan) {
    if (await installedVersion(portablePaths(join(plan.portable.work, 'incoming'))) !== plan.next.version) throw new Error();
  } else {
    const {current, next} = plan;
    const work = dirname(dirname(current.file));
    if (!samePath(dirname(work), await realpath(directory)) || !/^attempt-[a-zA-Z0-9]{6}$/u.test(basename(work)) ||
        !samePath(dirname(current.file), join(work, current.version)) ||
        !samePath(dirname(next.file), join(work, next.version))) throw new Error();
    const {program, args} = installCommand(next);
    await access(program);
    if (program === '/usr/bin/pkexec' && args[0]) await access(args[0]);
    if (current.kind === 'deb' && !await configuredDeb(plan.product, current.version)) throw new Error();
  }
  return paths;
}

/** A restarted application can use a different channel cache. Retire only the
 * downloaded file whose receipt and contents still match this successful swap. */
export async function retireInstalledDownload(plan: RestartPlan, base: string) {
  const cache = runningChannel(plan.current.version) === 'nightly' ? join(base, 'nightly') : base;
  const installed = plan.current.version;
  const {version, sha256} = plan.next;
  const channel = runningChannel(version);
  const platform = supportedPlatform();
  const arch = supportedArch();
  if (plan.product === 'studio') {
    const portable = 'portable' in plan;
    const ready = await readyInstaller(cache, {version: installed, platform, arch, portable}, channel);
    if (ready?.info.version !== version || ready.sha256 !== (portable ? plan.next.archiveSha256 : sha256)) return;
    const folder = dirname(ready.file);
    await unlink(ready.file);
    await unlink(join(folder, 'ready.json'));
    await rmdir(folder).catch(() => {});
    return;
  }
  const lock = new UpdateLock(cache);
  await lock.acquire();
  try {
    const updates = join(cache, 'updates');
    if (!(await lstat(updates)).isDirectory()) return;
    const pending = await postponedUpdate(updates, installed, channel, platform, arch);
    if (pending?.version !== version || pending.artifact.sha256 !== sha256 ||
        basename(pending.sourcePath) !== basename(plan.next.file)) return;
    await unlink(pending.sourcePath);
    await forgetPending(updates, version);
    await rmdir(dirname(pending.sourcePath)).catch(() => {});
  } finally { await lock.release(); }
}

async function relaunch(executable: string) {
  const app = spawn(executable, [], {cwd: dirname(executable), stdio: 'ignore', detached: true});
  const started = await new Promise<boolean>(resolveStart => {
    app.once('error', () => resolveStart(false));
    app.once('spawn', () => resolveStart(true));
  });
  app.unref();
  return started;
}

async function run(plan: RestartPlan) {
  const {product, current, next} = plan;
  const directory = updateDirectory(product);
  const paths = await preflight(plan, directory);
  if (!process.connected) return;
  const release = await acquireDirectory(join(directory, 'active'), 3000, 'An update is already in progress.');
  const result = join(directory, 'result');
  try {
    const approved = await new Promise<boolean>(accept => {
      const timer = setTimeout(() => finish(false), 120_000);
      const receive = (message: unknown) => finish(message === 'apply');
      const disconnected = () => finish(false);
      function finish(ok: boolean) {
        clearTimeout(timer);
        process.off('message', receive);
        process.off('disconnect', disconnected);
        accept(ok);
      }
      if (!process.connected) return finish(false);
      process.once('message', receive);
      process.once('disconnect', disconnected);
      process.send?.('ready', undefined, undefined, error => { if (error) finish(false); });
    });
    // The parent still owns staging until approval.
    if (!approved) {
      if (process.connected) process.disconnect();
      return;
    }
    if (process.connected) {
      process.send?.('accepted', undefined, undefined, () => {});
      process.disconnect();
    }
    let outcome: Outcome = 'interrupted';
    try {
      if (!await stopped(plan.pid)) {
        await writeLockedFile(result, 'interrupted');
        return;
      }
      const healthy = () => probe(product, paths.executable).catch(() => false);
      if ('portable' in plan) {
        outcome = await replacePortable(plan, async expected =>
          await installedVersion(paths) === expected && await healthy());
      } else {
        outcome = await replacePackage(plan, {
          version: () => installedVersion(paths, plan), verify: verifyPackage,
          install: pkg => {
            const command = installCommand(pkg);
            return completed(command.program, command.args, process.env);
          },
          healthy: async version => (plan.next.kind !== 'deb' || await configuredDeb(product, version)) && await healthy(),
        });
      }
    } finally {
      if ('portable' in plan) await cleanPortable(plan, outcome).catch(() => {});
      else await cleanPackages(plan, outcome);
    }
    if (outcome === 'updated') {
      await retireInstalledDownload(plan, cacheDirectory(supportedPlatform())).catch(() => {});
    }
    await writeLockedFile(result, outcome).catch(() => {});
    const expected = outcome === 'updated' ? next.version : current.version;
    if (outcome !== 'repair' && await installedVersion(paths).catch(() => undefined) === expected &&
        !await relaunch(paths.executable)) {
      await writeLockedFile(result, 'interrupted').catch(() => {});
    }
  } finally { await release(); }
}

async function cleanPackages({current, next}: Replacement, outcome: Outcome) {
  const work = dirname(dirname(current.file));
  for (const pkg of [next, current]) {
    if (outcome === 'repair' && pkg === current) continue;
    if (samePath(await realpath(dirname(pkg.file)).catch(() => ''), dirname(pkg.file))) {
      await unlink(pkg.file).catch(() => {});
      await rmdir(dirname(pkg.file)).catch(() => {});
    }
  }
  await rmdir(work).catch(() => {});
}

if (process.send && process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  process.once('message', (message: unknown) => {
    if (!isReplacement(message)) { process.disconnect(); return; }
    void run(message).catch(() => {
      if (process.connected) process.disconnect();
      process.exitCode = 1;
    });
  });
}
