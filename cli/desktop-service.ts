import {existsSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {RuntimeSnapshot} from '../shared/contracts.js';
import {DesktopWorkspace} from './desktop-workspace.js';
import {lumenVersion, packageRoot} from './runtime.js';
import {HttpControlPlaneClient} from './services/control-plane.js';
export {temporaryReadFailure} from './services/control-plane.js';
import {collectDoctor, collectStatus, renderDoctor, startupReady} from './services/diagnostics.js';
import {createInstallerAdapter} from './services/installer.js';
import {configDirectory, preferredInstallerKinds, resolveRuntimePaths, supportedArch, supportedPlatform} from './services/platform-paths.js';
import {ApplicationProcesses, GuideServer} from './services/processes.js';
import {SessionStore} from './services/session-store.js';
import {DirectoryUpdateSource} from './services/update-source.js';
import {UpdateService} from './services/update-service.js';

import {GitHubUpdateSource} from './services/github-updates.js';
import {prepareRestart, readUpdateResult} from './services/managed-update.js';
import {separateEditorPreferences} from './services/studio-settings.js';
import {DesktopPreferences} from './services/preferences.js';
import {settingsPage} from './settings-page.js';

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
  studio?: {
    saveJson(name: string, archive: string): Promise<string | undefined>;
    snapshot(): RuntimeSnapshot | undefined;
  }) {
  const platform = supportedPlatform();
  const arch = supportedArch();
  const root = basename(packageRoot) === 'app' ? dirname(packageRoot) : packageRoot;
  const paths = resolveRuntimePaths({platform, arch, env: process.env, home: homedir(), appRoot: root});
  const native = editor ?? paths.editor;
  const session = new SessionStore(join(paths.config, 'session.json'));
  const guide = new GuideServer(paths.guide);
  const models = new ApplicationProcesses({guide, editorPath: native});
  const local = !!process.env.LUMEN_UPDATE_SOURCE || existsSync(join(paths.updateFeed, 'manifest.json'));
  const studioVersion = process.env.LUMEN_STUDIO_VERSION;
  const config = configDirectory(platform);
  await separateEditorPreferences(config);
  const updater = (channel: 'stable' | 'nightly') => new UpdateService({
    source: local ? new DirectoryUpdateSource(paths.updateFeed, {channel, preferredKinds: preferredInstallerKinds(platform)})
      : new GitHubUpdateSource(channel),
    installer: createInstallerAdapter(platform), currentVersion: lumenVersion, platform, arch, cacheDirectory: paths.cache,
  });
  const settings = studioVersion ? undefined : new DesktopPreferences({
    config: join(config, 'editor'), source: local ? 'the configured local release feed' : 'GitHub Releases',
    version: lumenVersion,
    updater, restore: (channel, signal) => updater(channel).restore(channel, signal),
    result: () => readUpdateResult('editor'),
    prepareRestart: (candidate, file, signal, progress) => prepareRestart({
      product: 'editor', executable: native, pid: process.ppid, version: lumenVersion, file,
      target: candidate.version, bytes: candidate.artifact.size, sha256: candidate.artifact.sha256,
      ...(local ? {localFeed: paths.updateFeed} : {}),
    }, signal, progress),
  });
  const save = async (name: string, archive: string) => {
    if (studio) return studio.saveJson(name, archive);
    const directory = join(paths.config, 'exports');
    await mkdir(directory, {recursive: true, mode: 0o700});
    const file = join(directory, name + '-' + randomUUID() + '.json');
    await writeFile(file, archive, {mode: 0o600, flag: 'wx'});
    return file;
  };
  const fallback = 'http://127.0.0.1:8787';
  const preferencesPage = settings && settingsPage(settings, lumenVersion, async archive => {
    const file = await save('LumenSight-Preferences', archive);
    if (!file) throw new Error('Export cancelled.');
    return file;
  });
  const diagnostics = () => collectDoctor({version: lumenVersion, platform, arch, paths: {...paths, editor: native},
    ...(settings?.state ? {observedUpdate: settings.state} : {}),
    ...(studioVersion ? {sourceName: 'Managed by Studio'} : !local ? {sourceName: settings?.source ?? 'GitHub Releases'} : {})});
  let client: HttpControlPlaneClient | undefined;
  const workspace = new DesktopWorkspace(process.env.LUMEN_CONTROL_URL ?? fallback, {
    ...(studioVersion ? {studioVersion} : {}),
    ...(preferencesPage ? {settings: preferencesPage} : {}),
    ...(settings ? {alerts: () => settings.value} : {}),
    ...(studio ? {studioStream: studio.snapshot} : {}),
    // Local editing and release checks must never prompt to unlock the keychain.
    restoreEndpoint: async () => process.env.LUMEN_CONTROL_URL ?? (await session.load(fallback)).endpoint,
    connect: address => {
      client = new HttpControlPlaneClient({endpoint: address, sessionStore: session});
      return client;
    },
    saveAccount: archive => save('LumenSight-Account', archive),
    saveSnapshot: archive => save('LumenSight-Status', archive),
    guide: open => guide.start(open), stopGuide: () => guide.stop(),
    diagnostics: async () => {
      const report = await diagnostics();
      return {description: renderDoctor(report), healthy: report.healthy};
    },
    saveDiagnostics: async () => {
      const report = await diagnostics();
      return save('LumenSight-Diagnostics', JSON.stringify({
        name: report.name, version: report.version, platform, arch, healthy: report.healthy,
        editorReady: report.editor.ready, guideReady: report.guide.ready, credentialsReady: report.credentials.ready, runtime: report.node.version,
        updateStatus: report.update?.status ?? 'unchecked',
      }, null, 2));
    },
    openModel: (home, address) => models.launchEditor(['--home', home, '--endpoint', address]),
  });
  return {
    workspace, guide, paths, version: lumenVersion,
    async request(request: FormRequest) {
      const {key, home, target, fields} = request;
      if (key === 'checkStartup') {
        // An unattended, disposable profile must be able to start offline with a locked keyring.
        const status = await collectStatus({version: lumenVersion, platform, arch, paths: {...paths, editor: native}});
        return {title: 'Startup check', healthy: startupReady(status), actions: []};
      }
      if ((key === 'restartReady' || key === 'restartLater') && settings) {
        const restart = await settings.finishRestart(key === 'restartReady');
        return {background: true, restart, settings: settings.summary,
          ...(preferencesPage ? {settingsRows: (await preferencesPage('settings', '', {})).rows} : {})};
      }
      if (['launch', 'allow', 'decline', 'dismiss', 'notice'].includes(key)) {
        const loss = workspace.takeStreamLoss();
        if (loss) return workspace.failure(loss);
        try {
          if (key === 'launch') await settings?.launch();
          if (key === 'allow' || key === 'decline') await settings?.answer(key === 'allow');
          if (key === 'dismiss') await settings?.dismiss();
          return {background: true, settings: settings?.summary,
            ...(key === 'notice' && preferencesPage ? {settingsRows: (await preferencesPage('settings', '', {})).rows} : {}),
            ...(key === 'notice' && home && workspace.selected?.id === home ? {live: workspace.livePage()} : {})};
        } catch (error) {
          const warning = error instanceof Error ? error.message : 'Open Settings to review your update preferences.';
          return {background: true, settings: {...settings?.summary, warning}};
        }
      }
      return {...await workspace.request(key, home, target, fields), settings: settings?.summary};
    },
    async close() { workspace.close(); settings?.stop(); await guide.stop(); },
    get editorOpen() { return models.editorOpen; },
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
  const runtime = await createDesktopRuntime(editor);
  const {workspace} = runtime;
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
        let request: FormRequest | undefined;
        try {
          request = decodeDesktopRequest(line);
          result = await runtime.request(request);
        } catch (error) {
          result = workspace.failure(error, request);
        }
        const reply = JSON.stringify(result);
        process.stdout.write((Buffer.byteLength(reply) <= 8 * 1024 * 1024 ? reply : JSON.stringify(workspace.failure('Too many results to display.'))) + '\n');
      }
      if (pending.length > 128 * 1024) throw new Error('Form too large.');
    }
  } finally { await runtime.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => { process.exitCode = 1; });
}
