import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {dataFormats, formatMarker} from '../../shared/releases.js';
import {prepareRestart, stageReplacement, type RestartRequest} from '../services/managed-update.js';
import {installCommand, installedVersion, installPaths, replacePackage, retireInstalledDownload, startupEnvironment, verifyPackage,
  type Package, type Replacement} from '../services/package-runner.js';
import {rememberPending} from '../services/update-source.js';
import {preferredInstallerKinds, supportedPlatform} from '../services/platform-paths.js';

const stable = '0.9.0';
const nightly = '0.9.0-nightly.202612302001.10';
const kind = preferredInstallerKinds(supportedPlatform())[0] ?? assert.fail();
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const data = (version: string) => Buffer.from('Inert fixture for ' + version);
const pkg = (version: string): Package => ({
  kind, file: 'fixture.' + kind, version, sha256: digest(data(version)), size: data(version).length,
});
const plan: Replacement = {pid: process.pid, product: 'studio', current: pkg(stable), next: pkg(nightly)};

async function fixture(t: TestContext, version = stable, target = nightly) {
  // macOS temp directories can be aliases. Model an installation at its physical location.
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'package-runner-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, 'download.' + kind);
  const request: RestartRequest = {product: 'studio', pid: process.pid, executable: join(directory, 'copy'), version,
    file, target, sha256: digest(data(target)), bytes: data(target).length};
  await writeFile(file, data(target));
  return {request, directory};
}

test('the isolated startup check only needs the editor, service, supported runtime and guide', async t => {
  const {directory, request} = await fixture(t);
  const script = fileURLToPath(new URL('../desktop-service.js', import.meta.url));
  const env = {...process.env, HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory, APPDATA: directory,
    XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, XDG_STATE_HOME: directory, LUMEN_GUIDE_ROOT: directory,
    LUMEN_UPDATE_SOURCE: join(directory, 'missing-feed'), DBUS_SESSION_BUS_ADDRESS: 'unix:path=/missing'};
  const check = (editor: string) => JSON.parse(execFileSync(process.execPath, [script, editor], {
    input: JSON.stringify({key: 'checkStartup', home: '', target: '', fields: {}}) + '\n', env,
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  }));
  await writeFile(join(directory, 'index.html'), 'guide');
  assert.equal(check(request.file).healthy, true);
  assert.equal(check(join(directory, 'missing-editor')).healthy, false);
  await rm(join(directory, 'index.html'));
  assert.equal(check(request.file).healthy, false);
});

test('an unreadable installation after approval keeps recovery available without overwriting unknown files', async () => {
  let attempts = 0;
  const result = await replacePackage(plan, {
    async version() {
      if (attempts) throw new Error('metadata unavailable');
      return stable;
    },
    verify: async () => {},
    install: async () => { ++attempts; return false; },
    healthy: async () => assert.fail('cannot probe unverified files'),
  });
  assert.equal(result, 'repair');
  assert.equal(attempts, 1);
});

test('the startup profile redirects user data without losing permission to display the startup window', () => {
  const profile = join(tmpdir(), 'isolated');
  const home = join(tmpdir(), 'original');
  const original = {HOME: home, DISPLAY: ':1', XDG_RUNTIME_DIR: join(home, 'runtime')};
  const probe = startupEnvironment(profile, original);
  for (const key of ['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
    'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'APPDATA', 'LOCALAPPDATA']) assert.equal(probe[key], profile);
  assert.equal(probe.XDG_RUNTIME_DIR, original.XDG_RUNTIME_DIR);
  if (process.platform === 'linux') assert.equal(probe.XAUTHORITY, join(home, '.Xauthority'));
  const authority = join(home, 'other');
  assert.equal(startupEnvironment(profile, {...original, XAUTHORITY: authority}).XAUTHORITY, authority);
  assert.equal(startupEnvironment(profile, {HOME: home}).XAUTHORITY, undefined);
});

test('only the approved pair of releases can trigger automatic recovery of a partial Studio installation', async t => {
  const {directory, request} = await fixture(t);
  const paths = {engine: directory, executable: request.file, node: request.file,
    manifest: join(directory, 'engine.json'), studioManifest: join(directory, 'studio.json')};
  const metadata = {platform: process.platform, arch: process.arch, desktopFormat: dataFormats.desktop};
  const engine = (version: string) => writeFile(paths.manifest, JSON.stringify({...metadata, name: '@lumensight/lumen', version}));
  const studio = (version: string) => writeFile(paths.studioManifest,
    JSON.stringify({...metadata, name: version === nightly ? 'lumensight-nightly' : 'lumensight', version}));
  for (const fault of ['split', 'missing', 'truncated', 'third', 'incompatible', 'unconfigured']) {
    await engine(stable);
    await studio(stable);
    const calls: string[] = [];
    const outcome = await replacePackage(plan, {
      version: () => installedVersion(paths, plan),
      verify: async () => {},
      async install(pkg) {
        calls.push(pkg.version);
        await engine(pkg.version);
        if (pkg === plan.current || fault === 'unconfigured') await studio(pkg.version);
        else if (fault === 'missing') await rm(paths.studioManifest);
        else if (fault === 'truncated') await writeFile(paths.studioManifest, '{"version":');
        else if (fault === 'third') { await rm(paths.manifest); await studio('0.10.0'); }
        else if (fault === 'incompatible') await writeFile(paths.studioManifest,
          JSON.stringify({...metadata, name: 'lumensight', platform: 'other', version: stable}));
        return false;
      },
      healthy: async version => version === stable,
    });
    const repair = fault === 'third' || fault === 'incompatible';
    assert.equal(outcome, repair ? 'repair' : 'restored', fault);
    assert.deepEqual(calls, repair ? [nightly] : [nightly, stable], fault);
    if (!repair) assert.equal(await installedVersion(paths), stable);
  }
});

test('fixed shortcuts target one installed product and use a native package manager without a shell', () => {
  for (const arch of ['x64', 'arm64'] as const) {
    assert.equal(installPaths('studio', 'win32', arch, 'C:\\Program Files').executable,
      'C:\\Program Files\\LumenSight\\LumenSight Studio ' + arch + '\\LumenSight.exe');
    assert.equal(installPaths('editor', 'win32', arch, 'C:\\Program Files').executable,
      'C:\\Program Files\\LumenSight\\Lumen\\native\\lumen_editor_native.exe');
    assert.equal(installPaths('studio', 'darwin', arch).executable, '/Applications/LumenSight.app/Contents/MacOS/Electron');
    assert.equal(installPaths('editor', 'darwin', arch).engine, '/Applications/LumenSight Editor.app/Contents/Resources');
    assert.equal(installPaths('studio', 'linux', arch).engine, '/opt/lumensight-studio/resources/engine');
    assert.equal(installPaths('editor', 'linux', arch).executable, '/opt/lumensight/native/lumen_editor_native');
  }
  const file = "/a user's folder/installer";
  for (const [kind, expected] of [['msi', 'msiexec.exe'], ['pkg', 'osascript'], ['deb', 'pkexec'], ['rpm', 'pkexec']] as const) {
    const command = installCommand({...plan.next, file, kind}, 'C:\\Windows');
    assert.ok(command.program.endsWith(expected));
    assert.equal(command.args.filter(a => a === file).length, 1);
    assert.ok(command.args.every(a => a === file || !a.includes(file)));
    if (kind === 'msi') assert.ok(command.args.includes('/norestart'));
    if (kind === 'pkg') assert.match(command.args.join(' '), /quoted form of/);
    if (kind === 'rpm') assert.ok(command.args.includes('--oldpackage'));
  }
});

test('moved, incompatible, and partially updated installations never authorize another download', async t => {
  const {directory, request} = await fixture(t);
  await assert.rejects(prepareRestart(request, new AbortController().signal, () => {}), /original shortcut/);
  const paths = {engine: directory, executable: request.file, node: request.file,
    manifest: join(directory, 'engine.json'), studioManifest: join(directory, 'studio.json')};
  const metadata = {name: '@lumensight/lumen', version: stable, platform: process.platform, arch: process.arch,
    desktopFormat: dataFormats.desktop};
  await writeFile(paths.manifest, JSON.stringify(metadata));
  await writeFile(paths.studioManifest, JSON.stringify({...metadata, name: 'lumensight'}));
  assert.equal(await installedVersion(paths), stable);
  const original = join(directory, 'original');
  const alias = join(directory, 'alias');
  await mkdir(original);
  await writeFile(join(original, 'app'), data(stable));
  await symlink(original, alias, 'junction');
  await assert.rejects(installedVersion({...paths, executable: join(alias, 'app')}), /installed file moved/);
  for (const invalid of [{name: 'other'}, {version: nightly}, {desktopFormat: 100}, {platform: 'other'}, {arch: 'other'}]) {
    await writeFile(paths.manifest, JSON.stringify({...metadata, ...invalid}));
    await assert.rejects(installedVersion(paths));
  }
});

function published(failure?: 'tag' | 'checksum' | 'redirect' | 'format' | 'missing') {
  const sha = 'a'.repeat(40);
  const urls: string[] = [];
  const http: typeof fetch = async (input, options) => {
    const url = String(input);
    urls.push(url);
    assert.equal(options?.credentials, 'omit');
    const version = url.includes('/v' + nightly) ? nightly : stable;
    const channel = version === nightly ? 'nightly' : 'stable';
    const name = 'LumenSight-Desktop-' + version + '-' + process.platform + '-' + process.arch + '.' + kind;
    const build = Buffer.from(JSON.stringify({tag: 'v' + (failure === 'tag' ? '0.9.1' : version), channel, sha,
      formats: failure === 'format' ? {...dataFormats, desktop: 99} : dataFormats}));
    const files: Record<string, Buffer> = {[name]: data(version), 'build.json': build,
      SHA256SUMS: Buffer.from(digest(build) + '  build.json\n' +
        (failure === 'checksum' ? '0'.repeat(64) : digest(data(version))) + '  ' + name + '\n')};
    if (failure === 'missing') delete files['build.json'];
    if (url.includes('/download/')) {
      assert.equal(options?.redirect, 'manual');
      if (failure === 'redirect' && url.endsWith(name)) {
        return new Response(null, {status: 302, headers: {location: 'https://other.invalid/package'}});
      }
      const bytes = files[basename(url)];
      assert.ok(bytes);
      return new Response(Uint8Array.from(bytes));
    }
    assert.ok(url.startsWith('https://api.github.com/'));
    return Response.json({draft: false, tag_name: 'v' + version, prerelease: version === nightly,
      target_commitish: sha, body: formatMarker, assets: Object.entries(files).map(([name, content]) => ({
        name, state: 'uploaded', size: content.length, digest: 'sha256:' + digest(content),
      }))});
  };
  return {http, urls};
}

test('the reviewed release and recovery package must match the published build, checksums and download host', async t => {
  for (const fault of ['tag', 'checksum', 'redirect', 'format', 'missing'] as const) {
    const {request, directory} = await fixture(t);
    const {http, urls} = published(fault);
    await assert.rejects(stageReplacement(request, directory, new AbortController().signal, () => {}, http),
      fault === 'format' ? /saved data/ : /channel|verify|verified|matching/);
    assert.equal(urls.some(url => url.includes('other.invalid')), false);
  }
});

for (const [from, to] of [[stable, nightly], [nightly, stable]] as const) {
  test('Studio prepares exact verified packages for ' + from + ' → ' + to + ' and isolates the rollback copy', async t => {
    const {request, directory} = await fixture(t, from, to);
    const {http, urls} = published();
    const progress: number[] = [];
    const staged = await stageReplacement(request, directory, new AbortController().signal, p => progress.push(p), http);
    assert.ok(urls[0]?.endsWith('/tags/v' + to));
    assert.ok(urls[3]?.endsWith('/tags/v' + from));
    assert.deepEqual(urls.filter(url => url.includes('/download/')).map(url => basename(url)),
      ['SHA256SUMS', 'build.json', 'SHA256SUMS', 'build.json', basename(staged.current.file)]);
    assert.ok(urls[6]?.endsWith('/download/v' + from + '/' + basename(staged.current.file)));
    assert.equal(urls.length, 7);
    assert.equal(progress.at(-1), 100);
    await writeFile(request.file, 'changed while shutting down');
    assert.deepEqual(await readFile(staged.next.file), data(to));
    assert.deepEqual(await readFile(staged.current.file), data(from));
    await writeFile(staged.current.file, Buffer.alloc(staged.current.size));
    await assert.rejects(verifyPackage(staged.current), /verify/);
  });
}

test('cleanup checks the old profile, installer bytes and matching editor receipt while leaving nearby files intact', async t => {
  const {directory} = await fixture(t);
  const root = join(directory, 'nightly', 'updates');
  const name = 'editor.' + kind;
  const file = join(root, stable, name);
  const marker = join(root, 'stable-pending.json');
  const unrelated = join(root, stable, 'draft');
  await mkdir(dirname(file), {recursive: true});
  await writeFile(unrelated, 'keep');
  await writeFile(file, data(stable));
  const current = pkg(nightly);
  const next = {...pkg(stable), file};
  await rememberPending(root, {version: stable, sourcePath: file, artifact: {kind, platform: supportedPlatform(),
    arch: process.arch === 'arm64' ? 'arm64' : 'x64', size: next.size, sha256: next.sha256, path: name}});
  const swap: Replacement = {...plan, product: 'editor', current, next};
  await retireInstalledDownload({...swap, next: {...next, sha256: '0'.repeat(64)}}, directory);
  assert.deepEqual(await readFile(file), data(stable));
  await writeFile(file, 'changed');
  await assert.rejects(retireInstalledDownload(swap, directory), /changed/);
  assert.equal(await readFile(file, 'utf8'), 'changed');
  assert.ok(await readFile(marker));
  await writeFile(file, data(stable));
  await retireInstalledDownload(swap, directory);
  await assert.rejects(readFile(marker), {code: 'ENOENT'});
  await assert.rejects(readFile(file), {code: 'ENOENT'});
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
});

test('recovery reports at most one notification for each percentage', async t => {
  const {directory, request} = await fixture(t);
  const source = join(directory, 'source');
  await mkdir(source);
  const releases = [];
  for (const [version, bytes] of [[stable, Buffer.alloc(12 * 1024 * 1024, 42)], [nightly, data(nightly)]] as const) {
    const path = version + '.' + kind;
    await writeFile(join(source, path), bytes);
    releases.push({version, desktopFormat: dataFormats.desktop,
      artifacts: [{path, platform: process.platform, arch: process.arch, kind, size: bytes.length, sha256: digest(bytes)}]});
  }
  await writeFile(join(source, 'manifest.json'), JSON.stringify({schemaVersion: 1, releases}));
  const progress: number[] = [];
  await stageReplacement({...request, product: 'editor', localFeed: source}, directory,
    new AbortController().signal, value => progress.push(value));
  assert.equal(progress.at(-1), 100);
  assert.ok(progress.length > 1 && progress.length <= 101, 'received ' + progress.length + ' updates');
  assert.deepEqual(progress, [...new Set(progress)]);
});

test('a private feed must have an exact recovery artifact and the same data format before replacement', async t => {
  const {request, directory} = await fixture(t);
  const source = join(directory, 'source');
  await mkdir(source);
  const manifest = join(source, 'manifest.json');
  const release = async (version: string) => {
    const path = version + '.' + kind;
    await writeFile(join(source, path), data(version));
    return {version, desktopFormat: dataFormats.desktop,
      artifacts: [{path, platform: process.platform, arch: process.arch, kind, size: pkg(version).size, sha256: pkg(version).sha256}]};
  };
  const current = await release(stable);
  const next = await release(nightly);
  const attempt = async (releases: unknown[], change: Partial<RestartRequest> = {}, signal = new AbortController().signal) => {
    await writeFile(manifest, JSON.stringify({schemaVersion: 1, releases}));
    const temp = await mkdtemp(join(directory, 'attempt-'));
    return stageReplacement({...request, product: 'editor', localFeed: source, ...change}, temp, signal,
      () => {}, async () => assert.fail('local feed must never contact GitHub'));
  };
  await assert.rejects(attempt([next]), /administrator/);
  await assert.rejects(attempt([next, {...current, desktopFormat: 99}]), /saved data/);
  await assert.rejects(attempt([current, next], {sha256: '0'.repeat(64)}), /changed/);
  await assert.rejects(attempt([current, next], {}, AbortSignal.abort()), /abort/i);
  const staged = await attempt([current, next]);
  assert.equal(staged.current.version, stable);
  assert.equal(staged.next.version, nightly);
  assert.notEqual(dirname(staged.next.file), dirname(staged.current.file));
});

for (const [scenario, expected] of [
  ['success', 'updated'], ['lost receipt', 'updated'], ['declined', 'unchanged'], ['partial', 'restored'],
  ['failed startup', 'restored'], ['failed recovery', 'repair'], ['changed before restart', 'interrupted'],
  ['status unavailable', 'restored'], ['both statuses unavailable', 'repair'],
  ['damaged download', 'interrupted'], ['damaged recovery', 'interrupted'], ['third version', 'interrupted'],
] as const) {
  test('replacement result after ' + scenario, async () => {
    let installed: string | undefined = scenario === 'changed before restart' ? '0.9.5' : stable;
    const calls: string[] = [];
    const result = await replacePackage(plan, {
      version: async () => installed,
      verify: async value => {
        if (scenario === (value === plan.next ? 'damaged download' : 'damaged recovery')) throw new Error('changed');
      },
      install: async value => {
        calls.push(value.version);
        if (scenario === 'declined') return false;
        if (scenario === 'third version') { installed = '0.9.6'; return false; }
        if (scenario === 'partial' && value === plan.next) { installed = undefined; return false; }
        installed = value.version;
        if (scenario === 'lost receipt') throw new Error('no response');
        return true;
      },
      healthy: async () => {
        if (scenario === 'both statuses unavailable' || (scenario === 'status unavailable' && installed === nightly)) {
          throw new Error('package query timed out');
        }
        return scenario !== 'failed recovery' && (scenario !== 'failed startup' || installed === stable);
      },
    });
    assert.equal(result, expected);
    if (expected === 'interrupted' && scenario !== 'third version') assert.deepEqual(calls, []);
    else if (expected === 'restored' || expected === 'repair') assert.deepEqual(calls, [nightly, stable]);
    else assert.deepEqual(calls, [nightly]);
  });
}
