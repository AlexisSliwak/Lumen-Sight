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
  assert.equal(manifest.version, version);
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
  for (const old of [launcher, join(app, 'dist', 'cli'), join(app, 'node_modules'), join(app, 'dist', 'node_modules', 'ink'),
      join(native, 'lumen_editor' + (windows ? '.exe' : ''))]) {
    assert.ok(!existsSync(old), 'Unexpected terminal component ' + old);
  }
  Object.assign(process.env, {
    APPDATA: profile, LOCALAPPDATA: profile, HOME: profile, USERPROFILE: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_STATE_HOME: profile,
    LUMEN_UPDATE_SOURCE: join(profile, 'feed'), LUMEN_CONTROL_URL: 'http://127.0.0.1:1',
  });
  const {createDesktopRuntime} = await import(pathToFileURL(join(app, 'dist', 'desktop', 'desktop-service.js')));
  const runtime = await createDesktopRuntime(editor);
  try {
    const request = key => runtime.request({key, home: '', target: '', fields: {}});
    const launch = await request('launch');
    assert.equal(launch.settings.ask, true);
    assert.equal(launch.settings.running,
      'LumenSight v' + version + ' · ' + (version.includes('-nightly.') ? 'Nightly' : 'Stable'));
    await request('decline');
    const report = await request('doctor');
    assert.equal(report.healthy, true, report.description);
    assert.equal(report.settings.automatic, false);
    assert.ok((await request('start')).actions.some(a => a.key === 'login'));
    const guide = await request('guide-local');
    const response = await fetch(guide.description);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('<meta name="guide-version" content="' + version + '">'), 'Guide must match the installed release');
    assert.match(html, /Home controls/);
    assert.ok(!html.includes('pnpm dev --'));
    console.log(launch.settings.running, '· editor, desktop service and packaged guide ready');
  } finally { await runtime.close(); }
} finally { await rm(profile, {recursive: true, force: true}); }
