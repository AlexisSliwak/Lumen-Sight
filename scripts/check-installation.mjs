// CI runs this with the installed Node runtime and a disposable user profile.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const installation = resolve(process.argv[2]);
const version = process.argv[3];
assert.ok(version);
const profile = await mkdtemp(join(tmpdir(), 'lumen-install-test-'));
try {
  const app = join(installation, 'app');
  const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@lumensight/lumen');
  assert.equal(manifest.version, version);
  assert.equal(manifest.platform, process.platform);
  assert.equal(manifest.arch, process.arch);
  const {dataFormats} = await import(pathToFileURL(join(app, 'dist/shared/releases.js')));
  assert.equal(manifest.desktopFormat, dataFormats.desktop);
  assert.ok(existsSync(join(app, 'dist/cli/services/package-runner.js')));
  assert.equal(process.versions.node.split('.')[0], '24');
  assert.equal(manifest.bin, undefined, 'Install the editor without a terminal entry point');
  const windows = process.platform === 'win32';
  const native = process.platform === 'darwin' ? join(installation, '..', 'MacOS') : join(installation, 'native');
  const editor = join(native, 'lumen_editor_native' + (windows ? '.exe' : ''));
  for (const dependency of ['ws', '@bufbuild/protobuf']) {
    assert.ok(existsSync(join(app, 'dist', 'node_modules', dependency, 'package.json')), dependency);
  }
  for (const file of [editor, join(app, 'CHANGELOG.md'), join(installation, 'guide', 'index.html')]) {
    assert.ok(existsSync(file), file);
  }
  const launcher = windows ? join(installation, 'lumen.cmd')
    : process.platform === 'darwin' ? resolve(installation, '../../../..', 'usr/local/bin/lumen')
    : resolve(installation, '../..', 'usr/bin/lumen');
  for (const old of [launcher, ...['main.js', 'application.js', 'dashboard.js']
    .map(file => join(app, 'dist', 'cli', file)), join(app, 'node_modules'), join(app, 'dist', 'node_modules', 'ink'),
      join(native, 'lumen_editor' + (windows ? '.exe' : ''))]) {
    assert.ok(!existsSync(old), 'Unexpected terminal component ' + old);
  }
  // Force discovery of the packaged service, helper and guide, even in a source checkout.
  for (const name of ['LUMEN_NATIVE_ROOT', 'LUMEN_GUIDE_ROOT', 'LUMEN_APP_ROOT', 'LUMEN_STUDIO_VERSION']) delete process.env[name];
  const loginHome = process.env.HOME;
  Object.assign(process.env, {
    LUMEN_RELEASE_CHANNEL: version.includes('-nightly.') ? 'nightly' : 'stable',
    APPDATA: profile, LOCALAPPDATA: profile, HOME: profile, USERPROFILE: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_STATE_HOME: profile,
    LUMEN_UPDATE_SOURCE: join(profile, 'feed'), LUMEN_CONTROL_URL: 'http://127.0.0.1:1',
  });
  const {createDesktopRuntime} = await import(pathToFileURL(join(app, 'dist', 'cli', 'desktop-service.js')));
  const runtime = await createDesktopRuntime(editor);
  try {
    const request = key => runtime.request({key, home: '', target: '', fields: {}});
    assert.equal((await request('checkStartup')).healthy, true);
    if (process.platform === 'darwin') {
      // App paths are now fixed to the disposable profile. The native Keychain
      // client needs the login user's home to locate their unlocked keychain.
      assert.ok(loginHome);
      assert.equal(runtime.paths.config, join(profile, 'Library', 'Application Support', 'io.lumensight.lumen',
        ...(version.includes('-nightly.') ? ['nightly'] : [])));
      process.env.HOME = loginHome;
    }
    const launch = await request('launch');
    assert.equal(launch.settings.ask, true);
    assert.equal(launch.settings.running,
      'LumenSight v' + version + ' · ' + (version.includes('-nightly.') ? 'Nightly' : 'Stable'));
    assert.equal((await request('decline')).settings.ask, false);
    assert.equal((await request('settings')).title, 'Settings');
    const report = await request('doctor');
    assert.equal(report.healthy, true, report.description);
    assert.equal(report.settings.automatic, false);
    assert.match(report.description, /Not checked this session/);
    const saved = await request('saveDiagnostics');
    const exported = await readFile(saved.description, 'utf8');
    assert.equal(JSON.parse(exported).credentialsReady, true);
    assert.equal(JSON.parse(exported).updateStatus, 'unchecked');
    assert.equal(exported.includes(profile), false);
    assert.ok((await request('start')).actions.some(a => a.key === 'login'));
    const guide = await request('guide-local');
    const response = await fetch(guide.description);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('<meta name="guide-version" content="' + version + '">'), 'Guide must match the installed release');
    assert.match(html, /Live status/);
    assert.ok(!html.includes('pnpm dev --'));
    for (const file of ['app.js', 'models.js', 'vendor/three.module.min.js', 'manrope.woff2']) {
      const asset = await fetch(new URL(file, guide.description));
      assert.equal(asset.status, 200, file);
      assert.ok((await asset.arrayBuffer()).byteLength > 0);
    }
    await request('guide-stop');
    assert.equal(runtime.guide.running, false);
    console.log(launch.settings.running, '· editor, desktop service and packaged guide ready');
  } finally { await runtime.close(); }
} finally { await rm(profile, {recursive: true, force: true}); }
