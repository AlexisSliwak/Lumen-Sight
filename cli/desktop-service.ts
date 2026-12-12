import {mkdir, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DesktopWorkspace} from './desktop-workspace.js';
import {lumenVersion, packageRoot} from './runtime.js';
import {HttpControlPlaneClient} from './services/control-plane.js';
import {collectDoctor, renderDoctor, updateStatusText} from './services/diagnostics.js';
import {createInstallerAdapter} from './services/installer.js';
import {preferredInstallerKinds, resolveRuntimePaths, supportedArch, supportedPlatform} from './services/platform-paths.js';
import {ApplicationProcesses, GuideServer} from './services/processes.js';
import {SessionStore} from './services/session-store.js';
import {DirectoryUpdateSource} from './services/update-source.js';
import {UpdateService} from './services/update-service.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function decodeDesktopRequest(line: string) {
  if (Buffer.byteLength(line) > 128 * 1024) throw new Error('Form too large.');
  const request: unknown = JSON.parse(line);
  if (!record(request) || typeof request.key !== 'string' || typeof request.home !== 'string' ||
      typeof request.target !== 'string' || !record(request.fields)) throw new Error('Invalid desktop request.');
  const fields: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(request.fields)) {
    if (name.length > 1024 || typeof value !== 'string') throw new Error('Invalid form field.');
    fields[name] = value;
  }
  return {key: request.key, home: request.home, target: request.target, fields};
}

export type FormRequest = ReturnType<typeof decodeDesktopRequest>;

/** Shared construction for the packaged native editor and Electron's main process. */
export async function createDesktopRuntime(editor?: string,
  saveAccount?: (archive: string) => Promise<string | undefined>) {
  const platform = supportedPlatform();
  const arch = supportedArch();
  const root = basename(packageRoot) === 'app' ? dirname(packageRoot) : packageRoot;
  const paths = resolveRuntimePaths({platform, arch, env: process.env, home: homedir(), appRoot: root});
  const native = editor ?? paths.editor;
  const session = new SessionStore(join(paths.config, 'session.json'));
  const guide = new GuideServer(paths.guide);
  const models = new ApplicationProcesses({guide, editorPath: native});
  const updates = new UpdateService({source: new DirectoryUpdateSource(paths.updateFeed, {preferredKinds: preferredInstallerKinds(platform)}),
    installer: createInstallerAdapter(platform), currentVersion: lumenVersion, platform, arch, cacheDirectory: paths.cache});
  const fallback = 'http://127.0.0.1:8787';
  const endpoint = process.env.LUMEN_CONTROL_URL ?? (await session.load(fallback).catch(() => undefined))?.endpoint ?? fallback;
  let client: HttpControlPlaneClient | undefined;
  const workspace = new DesktopWorkspace(endpoint, {
    connect: address => {
      client = new HttpControlPlaneClient({endpoint: address, sessionStore: session});
      return client;
    },
    saveAccount: saveAccount ?? (async archive => {
      const directory = join(paths.config, 'exports');
      await mkdir(directory, {recursive: true, mode: 0o700});
      const file = join(directory, 'LumenSight-Account-' + randomUUID() + '.json');
      await writeFile(file, archive, {mode: 0o600, flag: 'wx'});
      return file;
    }),
    guide: () => guide.start(), stopGuide: () => guide.stop(),
    diagnostics: async () => {
      const report = await collectDoctor({version: lumenVersion, platform, arch, paths: {...paths, editor: native}, updates});
      return {description: renderDoctor(report), healthy: report.healthy};
    },
    update: async install => {
      if (process.env.LUMEN_RELEASE_CHANNEL === 'nightly') {
        return 'Download a nightly desktop archive from GitHub Releases to update this build.';
      }
      return updateStatusText(install ? await updates.install({confirm: () => true}) : await updates.check());
    },
    openModel: (home, address) => models.launchEditor(['--home', home, '--endpoint', address]),
  });
  return {
    workspace, guide, paths, version: lumenVersion,
    localEditor: () => models.launchEditor([]),
    property(home: string, requireOwner = false): HttpControlPlaneClient {
      if (!client || !home || workspace.selected?.id !== home) {
        throw new Error('Open this property before requesting its data.');
      }
      if (requireOwner && workspace.selected.role !== 'owner') throw new Error('Owner access is required.');
      return client;
    },
  };
}

async function main() {
  const editor = process.argv[2];
  if (!editor) throw new Error('Start LumenSight Editor from the application menu.');
  const {workspace, guide} = await createDesktopRuntime(editor);
  // Private parent/child pipe. Requests run in order and each gets exactly one reply.
  let pending = '';
  process.stdin.setEncoding('utf8');
  try {
    for await (const chunk of process.stdin) {
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        if (newline > 128 * 1024) throw new Error('Form too large.');
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        let result;
        try {
          const r = decodeDesktopRequest(line);
          result = await workspace.request(r.key, r.home, r.target, r.fields);
        } catch (error) {
          result = workspace.failure(error instanceof Error ? error.message : 'Request failed.');
        }
        const reply = JSON.stringify(result);
        process.stdout.write((Buffer.byteLength(reply) <= 8 * 1024 * 1024 ? reply : JSON.stringify(workspace.failure('Too many results to display.'))) + '\n');
      }
      if (pending.length > 128 * 1024) throw new Error('Form too large.');
    }
  } finally { await guide.stop(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => { process.exitCode = 1; });
}
