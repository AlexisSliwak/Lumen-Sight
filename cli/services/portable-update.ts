import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, readdir, readlink, realpath, rename, rm} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {ReleaseError, runningChannel} from '../../shared/releases.js';
import {checkDesktop, installDesktop, unpackReady} from './studio-updates.js';
import {retrySharingViolation} from './directory-lock.js';
import type {Outcome} from './package-runner.js';
import {samePath} from './platform-paths.js';

export type PortablePlan = {
  product: 'studio';
  pid: number;
  portable: {root: string; work: string};
  current: {version: string; sha256: string};
  next: {version: string; sha256: string; archiveSha256: string};
};

export function portableRoot(executable: string) {
  return process.platform === 'darwin' ? resolve(dirname(executable), '../..') : dirname(executable);
}

export function portablePaths(root: string) {
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const resources = join(root, mac ? 'Contents/Resources' : 'resources');
  const engine = join(resources, 'engine');
  return {
    engine, executable: join(root, mac ? 'Contents/MacOS/Electron' : windows ? 'LumenSight.exe' : 'LumenSight'),
    manifest: join(engine, 'app/package.json'), studioManifest: join(resources, 'app/package.json'),
    node: join(engine, windows ? 'runtime/node.exe' : 'runtime/bin/node'),
  };
}

// Include every name and file, even hidden files. A user's files in the application
// folder must block replacement, never be swept away with the old binaries.
export async function treeDigest(root: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  let count = 0;
  async function walk(path: string): Promise<void> {
    signal?.throwIfAborted();
    if (++count > 120_000) throw new Error('Too many files in the portable app.');
    const meta = await lstat(path);
    const name = relative(root, path);
    const entry = (type: string, content = '') => hash.update(JSON.stringify([type, name, content]));
    if (meta.isDirectory()) {
      entry('directory');
      for (const child of (await readdir(path)).sort()) await walk(join(path, child));
    } else if (meta.isFile()) {
      const digest = createHash('sha256');
      for await (const part of createReadStream(path, {signal})) digest.update(part);
      entry('file', digest.digest('hex'));
    } else if (meta.isSymbolicLink() && process.platform !== 'win32') {
      const link = await readlink(path);
      // Linux SONAME links and macOS frameworks belong to the archive. Neither
      // the link text nor its final destination may point outside this copy.
      const outside = (value: string) => {
        const target = relative(root, value);
        return isAbsolute(target) || target === '..' || target.startsWith('..' + sep);
      };
      if (isAbsolute(link) || outside(resolve(dirname(path), link)) || outside(await realpath(path))) {
        throw new Error('Unexpected link in the app.');
      }
      entry('link', link);
    } else throw new Error('Unexpected file in the portable app.');
  }
  if (!samePath(await realpath(root), root) || !(await lstat(root)).isDirectory()) throw new Error('The application folder moved.');
  await walk(root);
  return hash.digest('hex');
}

function unpackedRoot(binary: string) {
  return process.platform === 'darwin' ? binary : dirname(binary);
}

export async function stagePortable(request: {
  executable: string; pid: number; version: string; target: string; file: string; sha256: string;
}, work: string, signal: AbortSignal, progress: (value: number) => void, http = fetch): Promise<PortablePlan> {
  const {version, target, pid} = request;
  const root = portableRoot(request.executable);
  const device = {platform: process.platform, arch: process.arch, portable: true, version};
  const exact = (value: string) => checkDesktop(device, runningChannel(value), http, signal, value);
  const offer = await exact(target);
  if (offer.installer.sha256 !== request.sha256) throw new ReleaseError('The release changed. Check for updates again.');
  // Compare against the exact running release. Free the temporary reference
  // before expanding the incoming archive, leaving the installed tree intact.
  const reference = unpackedRoot(await installDesktop(await exact(version), work, signal, progress, http, true));
  const folder = dirname(reference);
  if (!samePath(dirname(folder), work) || !basename(folder).startsWith('LumenSight-' + version + '-')) {
    throw new Error('Unexpected comparison folder.');
  }
  const current = {version, sha256: await treeDigest(reference, signal)};
  await rm(folder, {recursive: true, force: true, maxRetries: 3});
  if (await treeDigest(root, signal) !== current.sha256) {
    throw new ReleaseError('This portable copy contains extra or modified files. Move your own files outside the app folder and try again.');
  }
  const archive = await unpackReady(offer, request.file, work, signal, http);
  await move(unpackedRoot(archive), join(work, 'incoming'));
  const next = {version: target, sha256: await treeDigest(join(work, 'incoming'), signal), archiveSha256: request.sha256};
  return {product: 'studio', pid, portable: {root, work}, current, next};
}

// Windows can hold the folder briefly after the last application process exits.
function move(source: string, target: string) {
  return retrySharingViolation(() => rename(source, target), process.platform === 'win32' ? 20 : 0, 100);
}

export async function replacePortable(plan: PortablePlan, healthy: (version: string) => Promise<boolean>): Promise<Outcome> {
  const {root, work} = plan.portable;
  const incoming = join(work, 'incoming');
  const previous = join(work, 'previous');
  if (!samePath(dirname(root), dirname(work)) || !/^\.lumensight-update-[A-Za-z0-9]{6}$/u.test(basename(work)) ||
      !samePath(await realpath(work), work)) return 'interrupted';
  try {
    if (await treeDigest(incoming) !== plan.next.sha256 ||
        await treeDigest(root) !== plan.current.sha256) return 'interrupted';
    await move(root, previous);
  } catch { return 'interrupted'; }
  let placed = false;
  try {
    await move(incoming, root);
    placed = true;
    if (await healthy(plan.next.version)) return 'updated';
  } catch { /* Put back the original at the exact shortcut path below. */ }
  try {
    if (placed) await move(root, incoming);
    await move(previous, root);
    return await healthy(plan.current.version) ? 'restored' : 'repair';
  } catch { return 'repair'; }
}

/** Leave an interrupted recovery and any files changed since staging untouched. */
export async function cleanPortable(plan: PortablePlan, outcome: Outcome) {
  if (outcome === 'repair') return;
  const {root, work} = plan.portable;
  if (!samePath(dirname(root), dirname(work)) || !/^\.lumensight-update-[A-Za-z0-9]{6}$/u.test(basename(work)) ||
      !samePath(await realpath(work), work)) return;
  const [folder, release] = outcome === 'updated' ? ['previous', plan.current] as const : ['incoming', plan.next] as const;
  const files = await readdir(work);
  if (files.length !== 1 || files[0] !== folder || await treeDigest(join(work, folder)) !== release.sha256) return;
  await rm(work, {recursive: true, force: true, maxRetries: 3});
}
