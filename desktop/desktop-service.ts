import {existsSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DesktopWorkspace} from './desktop-workspace.js';
import {lumenVersion, packageRoot} from './runtime.js';
import {HttpControlPlaneClient} from './services/control-plane.js';
import {collectDoctor, renderDoctor} from './services/diagnostics.js';
import {createInstallerAdapter} from './services/installer.js';
import {preferredInstallerKinds, resolveRuntimePaths, supportedArch, supportedPlatform} from './services/platform-paths.js';
import {ApplicationProcesses, GuideServer, openBrowser} from './services/processes.js';
import {SessionStore} from './services/session-store.js';
import {DirectoryUpdateSource} from './services/update-source.js';
import {UpdateService} from './services/update-service.js';
import {GitHubUpdateSource} from './services/github-updates.js';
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

/** The native editor owns this private child and all of its resources. */
export async function createDesktopRuntime(editor?: string) {
  const platform = supportedPlatform();
  const arch = supportedArch();
  const root = basename(packageRoot) === 'app' ? dirname(packageRoot) : packageRoot;
  const paths = resolveRuntimePaths({platform, arch, env: process.env, home: homedir(), appRoot: root});
  const native = editor ?? paths.editor;
  const session = new SessionStore(join(paths.config, 'session.json'));
  const guide = new GuideServer(paths.guide);
  const models = new ApplicationProcesses({guide, editorPath: native});
  const local = !!process.env.LUMEN_UPDATE_SOURCE || existsSync(join(paths.updateFeed, 'manifest.json'));
  const settings = new DesktopPreferences({
    config: paths.config, source: local ? 'the configured local release feed' : 'GitHub Releases',
    version: lumenVersion,
    updater: channel => new UpdateService({
      source: local ? new DirectoryUpdateSource(paths.updateFeed, {channel, preferredKinds: preferredInstallerKinds(platform)})
        : new GitHubUpdateSource(channel),
      installer: createInstallerAdapter(platform), currentVersion: lumenVersion, platform, arch, cacheDirectory: paths.cache,
    }),
  });
  const save = async (name: string, archive: string) => {
    const directory = join(paths.config, 'exports');
    await mkdir(directory, {recursive: true, mode: 0o700});
    const file = join(directory, name + '-' + randomUUID() + '.json');
    await writeFile(file, archive, {mode: 0o600, flag: 'wx'});
    return file;
  };
  const fallback = 'http://127.0.0.1:8787';
  const preferencesPage = settingsPage(settings, lumenVersion, archive => save('LumenSight-Preferences', archive));
  const diagnostics = () => collectDoctor({version: lumenVersion, platform, arch, paths: {
    ...paths, editor: native, updateFeed: local ? paths.updateFeed : settings.source}, update: settings.state});
  const workspace = new DesktopWorkspace(process.env.LUMEN_CONTROL_URL ?? fallback, {
    // Local editing and release checks must never prompt to unlock the keychain.
    restoreEndpoint: async () => process.env.LUMEN_CONTROL_URL ?? (await session.load(fallback)).endpoint,
    connect: address => new HttpControlPlaneClient({endpoint: address, sessionStore: session}),
    saveAccount: archive => save('LumenSight-Account', archive),
    settings: preferencesPage,
    browse: url => openBrowser(url),
    saveSnapshot: archive => save('LumenSight-Status', archive),
    alerts: () => settings.value,
    guide: open => guide.start(open), stopGuide: () => guide.stop(),
    diagnostics: async () => {
      const report = await diagnostics();
      return {description: renderDoctor(report), healthy: report.healthy};
    },
    saveDiagnostics: async () => {
      const report = await diagnostics();
      return save('LumenSight-Diagnostics', JSON.stringify({
        name: report.name, version: report.version, platform, arch, healthy: report.healthy,
        editorReady: report.editor.ready, guideReady: report.guide.ready, runtime: report.node.version,
        updateStatus: report.update?.status ?? 'unchecked',
      }, null, 2));
    },
    openModel: (home, address) => models.launchEditor(['--home', home, '--endpoint', address]),
  });
  return {
    async request({key, home, target, fields}: FormRequest) {
      try {
        switch (key) {
          case 'launch': await settings.launch(); break;
          case 'allow': case 'decline': await settings.answer(key === 'allow'); break;
          case 'dismiss': await settings.dismiss(); break;
          case 'notice': return {background: true, settings: settings.summary,
            settingsRows: (await preferencesPage('settings', '', {})).rows,
            ...(home && workspace.selected?.id === home ? {live: workspace.livePage()} : {})};
          default: return {...await workspace.request(key, home, target, fields), settings: settings.summary};
        }
        return {background: true, settings: settings.summary};
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The request failed. Check your connection and try again.';
        if (['launch', 'allow', 'decline', 'dismiss', 'notice'].includes(key)) {
          return {background: true, settings: {...settings.summary, warning: message}};
        }
        return {...workspace.failure(error instanceof Error ? error : message), settings: settings.summary};
      }
    },
    failure: (message: string) => workspace.failure(message),
    async close() { workspace.close(); settings.stop(); await guide.stop(); },
  };
}

async function main() {
  const editor = process.argv[2];
  if (!editor) throw new Error('Start LumenSight Editor from the application menu.');
  const runtime = await createDesktopRuntime(editor);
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
          result = await runtime.request(r);
        } catch (error) {
          result = runtime.failure('The desktop request could not be read. Reopen Home controls.');
        }
        const reply = JSON.stringify(result);
        process.stdout.write((Buffer.byteLength(reply) <= 8 * 1024 * 1024 ? reply : JSON.stringify(runtime.failure('Too many results to display.'))) + '\n');
      }
      if (pending.length > 128 * 1024) throw new Error('Form too large.');
    }
  } finally { await runtime.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => { process.exitCode = 1; });
}
