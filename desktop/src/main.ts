import {app, BrowserWindow, dialog, ipcMain, nativeImage, protocol, screen, session, shell, type Session} from 'electron';
import {mkdtempSync} from 'node:fs';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {dirname, join} from 'node:path';
import {clearPlacements, loadPlacement, restorePlacement, savePlacement} from '../../dist/cli/services/studio-settings.js';
import {feedbackUrl, releasesUrl} from '../../shared/releases';
import {SettingsDesk} from './settings-desk';
import {checkPairingExpiry} from './controller-setup';
import type {HomeLiveSubscription} from '../../dist/cli/services/home-live-stream.js';
import type {Feed, HomeLiveConnectionState, RuntimeSnapshot, StudioReply, StudioSnapshot, StudioState} from './contracts';
import {ServiceDesk} from './services';

const version = app.getVersion();
const nightly = /^\d+\.\d+\.\d+-nightly\.\d{12}\.\d+$/u.test(version);
const productName = nightly ? 'LumenSight Nightly' : 'LumenSight';
const icon = join(__dirname, nightly ? 'icon-nightly.png' : 'icon-stable.png');
app.setName(productName);
if (process.platform === 'win32') app.setAppUserModelId('io.lumensight.studio');
// The editor and its private services inherit the same release channel.
process.env.LUMEN_STUDIO_VERSION = version;
if (nightly) {
  process.env.LUMEN_RELEASE_CHANNEL = 'nightly';
  app.setPath('userData', join(app.getPath('appData'), productName));
} else delete process.env.LUMEN_RELEASE_CHANNEL;
const packagedSmoke = process.argv.includes('--desktop-smoke-test');
const testing = packagedSmoke || (!app.isPackaged && process.argv.includes('--verify-studio'));
const profile = testing ? mkdtempSync(join(tmpdir(), 'lumensight-ui-')) : undefined;
if (profile) {
  app.setPath('userData', profile);
  for (const name of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
    process.env[name] = profile;
  }
  app.setPath('home', profile);
  process.env.LUMEN_CONTROL_URL = 'http://127.0.0.1:8787';
}

app.enableSandbox();
protocol.registerSchemesAsPrivileged([{scheme: 'lumen', privileges: {standard: true, secure: true}}]);
const base = 'lumen://studio/';
const lab = 'lumen://study/';
const problems: string[] = [];
let study: BrowserWindow | undefined;

async function serve(partition: Session, studyOnly: boolean) {
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', event => event.preventDefault());
  const origin = studyOnly ? lab : base;
  const files = new Map<string, [string, string]>();
  files.set(origin, [studyOnly ? 'study.html' : 'index.html', 'text/html; charset=utf-8']);
  if (!studyOnly) {
    files.set(base + 'mark.svg', ['mark.svg', 'image/svg+xml']);
    files.set(base + 'room.css', ['room.css', 'text/css']);
    files.set(base + 'room.js', ['room.js', 'text/javascript']);
    for (const f of await readdir(__dirname)) {
      if (/^[a-z0-9-]+\.woff2$/u.test(f)) files.set(base + f, [f, 'font/woff2']);
    }
  }
  partition.webRequest.onBeforeRequest((request, respond) => respond({cancel: !files.has(request.url)}));
  partition.protocol.handle('lumen', async request => {
    const asset = files.get(request.url);
    if (request.method !== 'GET' || !asset) return new Response(null, {status: 404});
    return new Response(new Uint8Array(await readFile(join(__dirname, asset[0]))),
      {headers: {'Content-Type': asset[1], 'X-Content-Type-Options': 'nosniff'}});
  });
}

function geometry(saved?: ReturnType<typeof loadPlacement>) {
  return restorePlacement(saved, screen.getPrimaryDisplay().workArea, screen.getAllDisplays().map(d => d.workArea));
}

function resetWindow(win: BrowserWindow | undefined) {
  if (!win || win.isDestroyed()) return;
  if (win.isMaximized()) win.unmaximize();
  const {x, y, width, height} = geometry();
  win.setBounds({x, y, width, height});
}

function windowFor(studyOnly: boolean): BrowserWindow {
  const directory = app.getPath('userData');
  const name = studyOnly ? 'study' : 'studio';
  const saved = loadPlacement(directory, name);
  const win = new BrowserWindow({
    title: studyOnly ? productName + ' · Light study' : productName,
    icon,
    ...geometry(saved), ...(testing ? {minWidth: 320} : {}),
    backgroundColor: '#101617', show: false,
    webPreferences: {
      partition: studyOnly ? 'study' : 'studio',
      ...(studyOnly ? {} : {preload: join(__dirname, 'preload.cjs')}),
      devTools: false, sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, backgroundThrottling: !testing, spellcheck: false,
    },
  });
  win.setMenu(null);
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing || input.alt ||
        !(process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta)) return;
    const step = input.key === '+' || input.key === '=' ? 1 : input.key === '-' ? -1 : input.key === '0' ? 0 : undefined;
    if (step === undefined) return;
    event.preventDefault();
    const tenths = Math.round(win.webContents.getZoomFactor() * 10);
    win.webContents.setZoomFactor(step === 0 ? 1 : Math.min(20, Math.max(5, tenths + step)) / 10);
  });
  if (saved?.maximized) win.maximize();
  let timer: NodeJS.Timeout | undefined;
  const remember = () => {
    clearTimeout(timer);
    if (win.isDestroyed()) return;
    try { savePlacement(directory, name, {...win.getNormalBounds(), maximized: win.isMaximized()}); }
    catch { /* A read-only profile must still be able to close the window. */ }
  };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(remember, 350); };
  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('maximize', schedule);
  win.on('unmaximize', schedule);
  win.on('close', remember);
  // Both channels share the static HTML title. Keep the native channel label.
  win.on('page-title-updated', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  if (testing) {
    win.webContents.on('console-message', details => {
      if (details.level === 'error') problems.push(details.message);
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      console.error(details.reason);
      app.exit(1);
    });
  }
  return win;
}

async function openStudy() {
  if (study && !study.isDestroyed()) {
    study.focus();
    return;
  }
  const win = windowFor(true);
  study = win;
  win.once('closed', () => { study = undefined; });
  await win.loadURL(lab);
  if (!testing) win.show();
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\r\n\0]/u.test(value)) {
    throw new Error('Enter a valid selection.');
  }
  return value;
}

async function saveJson(win: BrowserWindow, name: string, contents: string): Promise<string | undefined> {
  const selection = await dialog.showSaveDialog(win, {
    title: 'Save a private copy', defaultPath: name + '.json', filters: [{name: 'JSON', extensions: ['json']}],
  });
  if (selection.canceled || !selection.filePath) return;
  if (!selection.filePath.toLowerCase().endsWith('.json')) throw new Error('Choose a file name ending in .json.');
  try {
    await writeFile(selection.filePath, contents, {mode: 0o600, flag: 'wx'});
  } catch {
    throw new Error('Choose a new file name in a folder you can write to. Existing files are kept.');
  }
  return selection.filePath;
}

async function start() {
  if (process.platform === 'darwin') app.dock?.setIcon(icon);
  const {createDesktopRuntime, decodeDesktopRequest, temporaryReadFailure} = await import('../../dist/cli/desktop-service.js');
  await Promise.all([serve(session.fromPartition('study'), true), serve(session.fromPartition('studio'), false)]);
  const runtime = await createDesktopRuntime(undefined, {
    saveJson: (name, archive) => saveJson(win, name, archive),
    snapshot: () => last,
  });
  if (version !== runtime.version) throw new Error('Desktop and engine versions disagree.');
  const {workspace} = runtime;
  const win = windowFor(false);
  let activeChanges = 0;
  const settings = new SettingsDesk(win, nightly ? dirname(runtime.paths.config) : runtime.paths.config,
    runtime.paths.cache, version, (name, contents) => saveJson(win, name, contents), () => {
      clearPlacements(app.getPath('userData'));
      resetWindow(win);
      resetWindow(study);
    }, () => {
      if (runtime.editorOpen) throw new Error('Save your layouts and close the editor before restarting Studio.');
      if (study && !study.isDestroyed()) throw new Error('Close Light study when you’re finished with it, then retry.');
      if (activeChanges) throw new Error('Wait for the current workspace or service change to finish, then retry.');
    });
  const desk = new ServiceDesk(win, runtime.paths.config, version);
  let subscription: HomeLiveSubscription | undefined;
  let activeHome = '';
  let connection: HomeLiveConnectionState = 'stopped';
  let last: RuntimeSnapshot | undefined;
  let latest: NodeJS.Timeout | undefined;
  let monitor: {home: string; expires: number; read: ReturnTypeOfMonitor} | undefined;
  type ReturnTypeOfMonitor = Awaited<ReturnType<ReturnType<typeof runtime.property>['openSightMonitor']>>;
  function roomState(snapshot: RuntimeSnapshot): StudioSnapshot {
    return {snapshot, localPause: workspace.pendingLocalPause(snapshot.home, snapshot.edge.id)};
  }
  function send(feed: Feed) {
    if (activeHome === feed.home && !win.isDestroyed()) win.webContents.send('feed', feed);
  }
  function stop() {
    activeHome = '';
    connection = 'stopped';
    monitor = undefined;
    subscription?.stop();
    subscription = undefined;
    last = undefined;
    clearTimeout(latest);
    latest = undefined;
  }
  function checkAccess(home: string, error: unknown) {
    if (!home || home !== activeHome || workspace.selected?.id !== home) return;
    const page = workspace.accessLost(error);
    if (!page) return;
    if (!page.signedIn) desk.forgetRailway();
    send({type: 'access-lost', home, page});
    stop();
  }
  function watch(snapshot: RuntimeSnapshot) {
    stop();
    const home = snapshot.homeId;
    activeHome = home;
    last = snapshot;
    subscription = runtime.property(home).streamHome(home, snapshot, {
      onSnapshot(next) {
        if (home !== activeHome) return;
        if (last?.edge.id !== next.edge.id || last.home.role !== next.home.role) monitor = undefined;
        last = next;
        latest ??= setTimeout(() => {
          latest = undefined;
          if (last) send({type: 'snapshot', home, ...roomState(last)});
        }, 75);
      },
      onError(error) { checkAccess(home, error); },
      onState(state) {
        if (home !== activeHome) return;
        connection = state;
        send({type: 'state', home, state});
      },
    });
  }
  function handle(channel: string, handler: (...values: unknown[]) => Promise<unknown>) {
    let pending = false;
    ipcMain.handle(channel, async (event, ...values: unknown[]): Promise<StudioReply<unknown>> => {
      if (win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
          event.senderFrame.url !== base) return {ok:false, message:'Open the desktop studio to continue.'};
      // Reading the last published settings is safe while another window holds the write lock.
      const readSettings = channel === 'settings' && values[0] === 'read';
      if (pending && (channel === 'plan' || channel === 'sight')) {
        return {ok:true, value:{temporarilyUnavailable:'Waiting for the previous controller read.'}};
      }
      if (pending && !readSettings) return {ok:false, message:'Wait for the current request to finish.'};
      if (settings.restarting && !readSettings) return {ok:false, message:'Studio is restarting.'};
      const changing = ['workspace', 'pause', 'restore', 'operate', 'railway', 'edge-setup', 'edge-rebind', 'open'].includes(channel);
      if (changing) ++activeChanges;
      if (!readSettings) pending = true;
      const home = activeHome;
      const watched = subscription;
      // Electron logs rejected IPC handlers, including the native stack. Send
      // operator-facing failures as values and reject only inside the preload.
      try { return {ok:true, value:await handler(...values)}; }
      catch (error) {
        if ((channel === 'plan' || channel === 'sight') && temporaryReadFailure(error)) {
          return {ok:true, value:{temporarilyUnavailable:error.message}};
        }
        if (subscription === watched) checkAccess(home, error);
        return {ok:false, message:error instanceof Error ? error.message : 'Could not complete the request.'};
      }
      finally {
        if (!readSettings) pending = false;
        if (changing) --activeChanges;
      }
    });
  }
  handle('settings', (action, value) => settings.request(action, value));
  handle('support', async kind => {
    if (kind !== 'bug' && kind !== 'idea' && kind !== 'releases') throw new Error('Choose a support destination.');
    const url = kind === 'releases' ? releasesUrl : feedbackUrl(kind, version, process.platform);
    try { await shell.openExternal(url); }
    catch { throw new Error('Could not open a browser. Check your default browser and try again.'); }
  });
  handle('workspace', async (input): Promise<StudioState> => {
    const {key, home, target, fields} = decodeDesktopRequest(JSON.stringify(input));
    if (key === 'install' || key === 'check') throw new Error('Select Application to manage desktop updates.');
    const prior = workspace.lastSnapshot;
    const wasSignedIn = workspace.signedIn;
    if (key === 'logout' || key === 'resetSession' || key === 'server' || key === 'deleteAccount') desk.forgetRailway();
    try {
      const page = await workspace.request(key, home, target, fields);
      const snapshot = workspace.lastSnapshot;
      if (key === 'bind' || key === 'release') monitor = undefined;
      if (!page.signedIn && wasSignedIn) desk.forgetRailway();
      if (!page.home || page.home !== activeHome) stop();
      if (snapshot && (snapshot !== prior || !subscription)) {
        // A live event may arrive while the overview HTTP response is in flight.
        if (!last || last.homeId !== snapshot.homeId ||
            (snapshot.eventSequence >= last.eventSequence && snapshot.configRevision >= last.configRevision &&
             snapshot.worldRevision >= last.worldRevision)) {
          const refreshed = key === 'select' || key === 'create' || key === 'start'
            ? undefined : subscription?.refreshAtCursor?.(snapshot);
          if (refreshed) last = refreshed;
          else watch(snapshot);
        }
      }
      return {version, page, connection, ...(last && page.home === last.homeId ? roomState(last) : {})};
    } catch (error) {
      const page = workspace.failure(error, {key, home, target});
      if (!page.signedIn && wasSignedIn) desk.forgetRailway();
      if (activeHome !== page.home) stop();
      return {page, version, connection, ...(last ? roomState(last) : {})};
    }
  });
  handle('plan', async id => runtime.property(string(id), true).localPlan(string(id)));
  handle('sight', async id => {
    const home = string(id);
    const client = runtime.property(home, true);
    if (!testing && !win.isVisible()) throw new Error('Return to the room to resume live sight.');
    if (!monitor || monitor.home !== home || performance.now() >= monitor.expires) {
      const watched = subscription;
      const writer = last?.edge.id;
      const read = await client.openSightMonitor(home);
      // An Owner may have signed out or switched rooms during the capability check.
      if (!watched || watched !== subscription || activeHome !== home || !writer || last?.edge.id !== writer ||
          last.home.role !== 'owner') throw new Error('Reopen the sight monitor.');
      monitor = {home, expires: performance.now() + 55_000, read};
    }
    const current = monitor;
    try {
      const report = await current.read();
      if (current !== monitor) throw new Error('Reopen the sight monitor.');
      return report;
    } catch (err) {
      if (current === monitor) monitor = undefined;
      throw err;
    }
  });
  // Read the coordinator and local controller in parallel. Each transport
  // retains its own one-request limit.
  handle('readiness', async id => runtime.property(string(id)).readiness(string(id), false));
  handle('local-readiness', async id => {
    try { return await runtime.property(string(id), true).readiness(string(id), true); }
    catch (error) {
      // An unbound remote Owner may request activation. A bound controller
      // that fails to respond is a separate, blocking state.
      if (error instanceof Error && 'code' in error && error.code === 'local_edge_binding_required') return null;
      throw error;
    }
  });
  handle('frame', async (id, camera) => {
    if (!testing && !win.isVisible()) throw new Error('Reopen the camera to get a new frame.');
    return runtime.property(string(id), true).calibrationFrame(string(id), string(camera));
  });
  handle('pause', async (id, revision, reviewedEdge) => {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error('Review the latest local revision first.');
    }
    const home = string(id);
    const client = runtime.property(home, true);
    const edge = last?.edge.id;
    if (!edge || edge !== reviewedEdge || last?.homeId !== home || last.home.role !== 'owner') {
      throw new Error('Open the bound controller’s property before pausing.');
    }
    const applied = await client.localPause(home, revision, edge);
    if (runtime.property(home, true) !== client || last?.homeId !== home ||
        last.edge.id !== edge || last.home.role !== 'owner') {
      throw new Error('The selected controller changed. Check its current mode.');
    }
    if (typeof applied !== 'number') return applied;
    workspace.recordLocalPause(home, edge, applied, last.eventSequence);
    return roomState(last);
  });
  handle('restore', async (id, revision, digest) => {
    if (typeof revision !== 'number') throw new Error('Review the current world before restoring.');
    return runtime.property(string(id), true).restoreWorld(string(id), revision, string(digest));
  });
  // A slow Docker engine must not hold up a read from Railway. Each channel
  // still admits one inspection at a time and changes stay serialized.
  handle('inspect-local', async () => desk.inspect('local'));
  handle('inspect-railway', async () => desk.inspect('railway'));
  handle('operate', async (provider, identity, id, revision, operation) =>
    desk.operate(string(provider), string(identity), string(id), string(revision), string(operation)));
  handle('railway', async token => desk.connectRailway(string(token)));
  handle('forget', async () => desk.forgetRailway());
  async function controllerOwner(home: string) {
    const client = runtime.property(home, true);
    if ((await client.homeStatus(home)).home.role !== 'owner' || runtime.property(home, true) !== client) {
      throw new Error('Reopen this property with an Owner account.');
    }
    return {
      coordinator: client.endpoint,
      bind: async (endpoint: string, token: string) => {
        if (runtime.property(home, true) !== client) throw new Error('The account changed. Reconnect the controller.');
        await client.connectLocalEdge(home, endpoint, token);
        if (activeHome === home) monitor = undefined;
      },
    };
  }
  handle('edge-setup', async (id, code, url, expiresAtMs) => {
    const home = string(id);
    checkPairingExpiry(expiresAtMs);
    const {coordinator, bind} = await controllerOwner(home);
    await desk.setupEdge(home, coordinator, string(code), string(url), bind, expiresAtMs);
  });
  handle('edge-rebind', async id => {
    const home = string(id);
    const {coordinator, bind} = await controllerOwner(home);
    await desk.rebind(home, coordinator, bind);
  });
  handle('open', async tool => {
    switch (tool) {
      case 'editor': return runtime.localEditor();
      case 'guide': await runtime.guide.start(); return;
      case 'railway': return shell.openExternal('https://railway.com/dashboard');
      case 'study': return openStudy();
      default: throw new Error('Unknown tool.');
    }
  });
  win.once('closed', () => {
    // Electron can quit on the last window before an aborted update removes
    // its temporary files. Bound the wait if a transfer or guide is stuck.
    const hold = (event: Electron.Event) => event.preventDefault();
    app.on('will-quit', hold);
    stop();
    desk.forgetRailway();
    study?.close();
    const cleanup = Promise.allSettled([settings.close(), runtime.close()]);
    void Promise.race([cleanup, delay(5_000, undefined, {ref: false})]).then(() => {
      app.off('will-quit', hold);
      app.quit();
    });
  });
  await win.loadURL(base);
  if (!testing) { win.show(); return; }
  if (win.getTitle() !== productName || nativeImage.createFromPath(icon).isEmpty()) {
    throw new Error('Desktop channel title or icon missing.');
  }
  if (packagedSmoke) {
    const healthy = await win.webContents.executeJavaScript(`
      (async () => {
        await document.fonts.ready;
        for (let step = 0; step < 150; step++) {
          if (document.querySelector('.welcome .interior')) {
            return location.href === 'lumen://studio/' && typeof process === 'undefined' &&
              typeof require === 'undefined' && typeof window.lumen?.request === 'function' &&
              document.querySelector('.logo img')?.naturalWidth > 0 && document.fonts.check('16px Manrope');
          }
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        return false;
      })()
    `);
    const label = await win.webContents.executeJavaScript("document.querySelector('.version')?.title");
    const expectedVersion = process.env.LUMEN_RELEASE_TAG?.slice(1) || version;
    if (!healthy || label !== expectedVersion || problems.length) {
      throw new Error('Installed workspace failed its startup or release channel check.');
    }
    console.log('LumenSight desktop smoke passed.');
    win.close();
    return;
  }
  // The test script is deliberately absent from release archives.
  const verify = require(join(__dirname, '..', 'tests', 'verify.cjs'));
  await verify(win, problems, () => study);
  win.close();
}

if (!testing && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === base);
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  void app.whenReady().then(start).catch(error => {
    if (testing) console.error(error);
    else dialog.showErrorBox('LumenSight could not start', 'Check the desktop installation and try again.');
    app.exit(1);
  });
}
