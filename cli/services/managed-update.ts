import {spawn, type ChildProcess} from 'node:child_process';
import {constants} from 'node:fs';
import {copyFile, lstat, mkdir, mkdtemp, readFile, realpath, readdir, rm, unlink} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {incompatibleBuild, ReleaseError, runningChannel} from '../../shared/releases.js';
import {GitHubUpdateSource} from './github-updates.js';
import {
  installedVersion, installPaths, updateDirectory, verifyPackage,
  type Package, type Product, type Replacement, type RestartPlan,
} from './package-runner.js';
import {preferredInstallerKinds, samePath, supportedArch, supportedPlatform} from './platform-paths.js';
import {portablePaths, portableRoot, stagePortable} from './portable-update.js';
import {DirectoryUpdateSource, prepareDestination, type UpdateCandidate} from './update-source.js';

export interface PreparedRestart {
  apply(): Promise<void>;
  cancel(): Promise<void>;
}

export interface RestartRequest {
  product: Product;
  executable: string;
  pid: number;
  version: string;
  file: string;
  sha256: string;
  bytes: number;
  target: string;
  localFeed?: string;
  portable?: boolean;
}

const cannotPrepare = 'Could not prepare a verified recovery package. Keep this version open. Check your release source, connection and free space, then retry.';
const changed = 'This installation changed or is outside the system package location. Reopen the installed app from its original shortcut and check again.';
const cannotStart = 'Could not start the updater. Check your system package manager and close any other update, then retry.';

export async function readUpdateResult(product: Product) {
  const directory = updateDirectory(product);
  const file = join(directory, 'result');
  try {
    if (process.platform === 'win32') {
      // Windows keeps the private runtime locked until the worker exits.
      for (const name of await readdir(directory)) {
        const pid = /^runtime-([1-9]\d{0,8})-[A-Za-z0-9]{6}\.exe$/u.exec(name)?.[1];
        if (!pid) continue;
        try { process.kill(Number(pid), 0); }
        catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
            await unlink(join(directory, name)).catch(() => {});
          }
        }
      }
    }
    const info = await lstat(file);
    if (!info.isFile() || info.size > 32) return;
    const status = await readFile(file, 'utf8');
    await unlink(file);
    switch (status) {
      case 'updated': return {failure: false, status: 'Update installed. This version passed its startup check.'};
      case 'unchanged': return {failure: true, status: 'Installation did not finish. The original version still works. Review system permission and retry.'};
      case 'restored': return {failure: true, status: 'The new version did not start. Your previous version was restored. Check for a newer release.'};
      case 'repair': return {failure: true, status: 'Startup and recovery could not be confirmed. Repair this installation with the matching package before editing.'};
      case 'interrupted': return {failure: true, status: 'The installation changed or did not close in time. Check the running version before retrying.'};
    }
  } catch { /* No completed update for this profile. */ }
  return undefined;
}

function send(child: ChildProcess, message: RestartPlan | 'apply', response: string, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(failed, 15_000);
    function done() {
      clearTimeout(timer);
      child.off('message', receive);
      child.off('exit', failed);
      child.off('disconnect', failed);
      signal?.removeEventListener('abort', failed);
    }
    function failed() { done(); reject(new Error(cannotStart)); }
    function receive(value: unknown) {
      if (value !== response) return failed();
      done();
      resolve();
    }
    if (signal?.aborted || !child.connected) return failed();
    child.once('message', receive);
    child.once('exit', failed);
    child.once('disconnect', failed);
    signal?.addEventListener('abort', failed, {once: true});
    child.send(message, error => { if (error) failed(); });
  });
}

export function launchUpdateWorker(execPath: string, worker: string, cwd: string) {
  const env = {...process.env};
  // A channel switch must select the new build's profile. Do not pass the old
  // runtime identity, Node switches, or service credentials to an installer.
  for (const key of Object.keys(env)) {
    if (/^(?:NODE_|ELECTRON_|LUMEN_(?!UPDATE_SOURCE$))/iu.test(key)) delete env[key];
  }
  // Electron's fork sets ELECTRON_RUN_AS_NODE even with a custom execPath.
  // That makes both the startup check and relaunch run Studio as a Node CLI.
  const child = spawn(execPath, [worker], {
    cwd, env, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.on('error', () => { if (child.connected) child.disconnect(); });
  return child;
}

function prepared(candidate: UpdateCandidate, file: string): Package {
  const {kind, sha256, size} = candidate.artifact;
  return {kind, sha256, size, version: candidate.version, file};
}

/** Recheck the live feed even when a local receipt was restored. Snapshot both
 * packages outside the installation so neither can be replaced by a later download. */
export async function stageReplacement(request: RestartRequest, directory: string, signal: AbortSignal,
  progress: (percent: number) => void, http = fetch): Promise<Replacement> {
  const {product, target, version, pid} = request;
  const platform = supportedPlatform();
  const arch = supportedArch();
  const channel = runningChannel(target);
  const source = request.localFeed && product === 'editor'
    ? new DirectoryUpdateSource(request.localFeed, {channel, preferredKinds: preferredInstallerKinds(platform)})
    : new GitHubUpdateSource(channel, http);
  const offered = await source.exact(target, platform, arch, signal, product);
  if (offered.version === version || offered.artifact.sha256 !== request.sha256 || offered.artifact.size !== request.bytes) {
    throw new ReleaseError('The release changed after review. Check for updates and download it again.');
  }
  const next = prepared(offered, await prepareDestination(directory, offered));
  signal.throwIfAborted();
  await copyFile(request.file, next.file, constants.COPYFILE_EXCL);
  await verifyPackage(next, signal);
  const previous = await source.exact(version, platform, arch, signal, product);
  if (previous.artifact.kind !== offered.artifact.kind) throw new Error(cannotPrepare);
  let reported = -1;
  const file = await source.stage(previous, directory, ({copiedBytes, totalBytes}) => {
    const percent = Math.floor(copiedBytes * 100 / totalBytes);
    if (reported !== percent) progress(percent);
    reported = percent;
  }, signal);
  const current = prepared(previous, file);
  await verifyPackage(current, signal);
  return {product, pid, current, next};
}

export async function prepareRestart(request: RestartRequest, signal: AbortSignal,
  progress: (percent: number) => void): Promise<PreparedRestart> {
  const portable = request.product === 'studio' && request.portable;
  const root = portableRoot(request.executable);
  const paths = portable ? portablePaths(root) : installPaths(request.product);
  const check = async () => {
    signal.throwIfAborted();
    if (!samePath(paths.executable, request.executable) ||
        await installedVersion(paths).catch(() => undefined) !== request.version) throw new Error(changed);
  };
  await check();
  const directory = updateDirectory(request.product);
  await mkdir(directory, {recursive: true, mode: 0o700});
  const work = await mkdtemp(portable ? join(dirname(root), '.lumensight-update-') : join(await realpath(directory), 'attempt-'))
    .catch(() => { throw new Error('Could not prepare the update folder. Check free space and folder permissions, then retry.'); });
  const discard = () => rm(work, {recursive: true, force: true, maxRetries: 3}).catch(() => {});
  let plan: RestartPlan;
  try {
    plan = portable ? await stagePortable(request, work, signal, progress) :
      await stageReplacement(request, work, signal, progress);
    await check();
  } catch (error) {
    await discard();
    signal.throwIfAborted();
    if (error instanceof ReleaseError || (error instanceof Error &&
        [changed, cannotPrepare, incompatibleBuild].includes(error.message))) throw error;
    if (portable) {
      throw new Error('Could not verify the portable app. Check your connection, folder permissions and free space, then retry.');
    }
    throw new Error(cannotPrepare);
  }

  // A user can leave confirmation open indefinitely. Only start the worker
  // and take the installation lock after an explicit restart decision.
  let decided = false;
  return {
    async cancel() {
      if (decided) return;
      decided = true;
      await discard();
    },
    async apply() {
      if (decided) throw new Error(cannotStart);
      decided = true;
      let worker: ChildProcess | undefined;
      let runtime: string | undefined;
      let applying = false;
      try {
        await check();
        // Windows locks the loaded executable across the package transaction.
        if (process.platform === 'win32') {
          const copy = join(directory, 'runtime-' + process.pid + '-' + basename(work).slice(-6) + '.exe');
          await copyFile(paths.node, copy, constants.COPYFILE_EXCL);
          runtime = copy;
        }
        signal.throwIfAborted();
        const script = fileURLToPath(new URL('./package-runner.js', import.meta.url));
        worker = launchUpdateWorker(runtime ?? paths.node, script, directory);
        await send(worker, plan, 'ready', signal);
        signal.throwIfAborted();
        if (!worker.connected) throw new Error(cannotStart);
        applying = true;
        await send(worker, 'apply', 'accepted');
        worker.unref();
      } catch (error) {
        if (worker?.connected) worker.disconnect();
        const cleanup = async () => {
          if (runtime) await unlink(runtime).catch(() => {});
          // Once approval was sent only the worker can dispose of a backup,
          // even if its acknowledgement was lost.
          if (!applying) await discard();
        };
        if (worker?.pid && worker.exitCode === null && worker.signalCode === null) worker.once('exit', cleanup);
        else await cleanup();
        signal.throwIfAborted();
        if (error instanceof Error && error.message === changed) throw error;
        throw new Error(cannotStart);
      }
    },
  };
}
