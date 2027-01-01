import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {assetUrl, dataFormats, desktopPackageName, formatMarker, latestRelease, releaseFrom, requireAsset, updateInfo} from '../../shared/releases.js';
import {setTimeout as delay} from 'node:timers/promises';
import {packageRoot} from '../runtime.js';
import {prepareRestart} from '../services/managed-update.js';
import {retireInstalledDownload} from '../services/package-runner.js';
import {cleanPortable, replacePortable, stagePortable, treeDigest} from '../services/portable-update.js';
import {checkDesktop, installDesktop, readyInstaller, stageInstaller, verifyContents, verifyLocalRelease} from '../services/studio-updates.js';

const stable = '1.0.0';
const nightly = '1.0.0-nightly.202612110412.9';
const sha = 'a'.repeat(40);
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const target = {platform: process.platform, arch: process.arch, version: '0.9.0'};
const published = (version: string, files: Record<string, Buffer> = {}) => ({
  body: formatMarker + '\n\n## Changes\n\n- Improved [recovery](https://example.invalid).',
  draft: false, prerelease: version.includes('-nightly.'), tag_name: 'v' + version, target_commitish: sha,
  assets: Object.entries(files).map(([name, data]) =>
    ({name, state: 'uploaded', size: data.length, digest: 'sha256:' + digest(data)})),
});

test('Stable uses latest even after many nightlies, Nightly filters drafts, ranks run numbers and never falls back', async () => {
  const first = published(nightly);
  const second = published(nightly.slice(0, -1) + '10');
  const latest = await latestRelease('stable', async url => {
    assert.ok(url.endsWith('/releases/latest'));
    return published(stable);
  });
  assert.equal(latest.channel, 'stable');
  const preview = await latestRelease('nightly', async url => {
    assert.ok(url.includes('?per_page=30&page='));
    if (url.endsWith('page=1')) return Array.from({length: 30}, () => published(stable));
    return [first, second, published(stable), {...second, draft: true, tag_name: second.tag_name + '1'}];
  });
  assert.equal(preview.tag, second.tag_name);
  const fixture = {bytes: 10, name: 'test', sha256: 'a'.repeat(64)};
  assert.equal(updateInfo(stable, latest, fixture).state, 'current');
  assert.equal(updateInfo('1.1.0', latest, fixture).state, 'ahead');
  assert.equal(updateInfo(nightly, latest, fixture).state, 'available');
  assert.equal(updateInfo(stable, preview, fixture).state, 'available');
  assert.equal(updateInfo(nightly, preview, fixture).state, 'available');
  assert.equal(updateInfo('2.0.0-nightly.202612110413.1', latest, fixture).state, 'available');
  await assert.rejects(latestRelease('nightly', async () => [published(stable)]), /No published Nightly/);
  await assert.rejects(latestRelease('stable', async () => first), /channel/);
  assert.throws(() => releaseFrom({...first, target_commitish: 'main'}, 'nightly'));
  assert.throws(() => releaseFrom({...first, tag_name: first.tag_name + '/x'}, 'nightly'));
  assert.throws(() => releaseFrom({...first, assets: [{name: '../../bad'}]}, 'nightly'));
  await assert.rejects(checkDesktop(target, 'stable', async () => new Response('', {status: 404})), /private/);
  await assert.rejects(checkDesktop(target, 'stable', async () => Response.json(published(stable))), /No matching/);
});

test('only a compatible, unambiguous format declaration allows a switch in either direction', () => {
  const file = {name: 'release.pkg', bytes: 20, sha256: 'e'.repeat(64)};
  const row = published(stable);
  assert.equal(releaseFrom(row, 'stable').notes, '- Improved recovery.');
  for (const body of ['', formatMarker + '\n' + formatMarker, formatMarker.replace('desktop=1', 'desktop=2')]) {
    const release = releaseFrom({...row, body}, 'stable');
    const result = updateInfo(nightly, release, file);
    assert.equal(result.state, 'blocked');
    assert.match(result.blockedReason, /saved data/u);
    assert.equal(updateInfo(stable, release, file).state, 'current');
  }
  const preview = releaseFrom({...published(nightly), body: formatMarker.replace('mobile=3', 'mobile=4')}, 'nightly');
  assert.equal(updateInfo(stable, preview, file, 'mobile').state, 'blocked');
  assert.equal(updateInfo(stable, preview, file, 'desktop').state, 'available');
});

test('manual and automatic offers require an installer for the selected system, not a different CPU or just an archive', async () => {
  for (const [platform, kind] of [['win32', 'msi'], ['darwin', 'pkg'], ['linux', 'deb'], ['linux', 'rpm']] as const) {
    for (const arch of ['x64', 'arm64']) {
      const system = {platform, arch, version: target.version, osRelease: kind === 'rpm' ? 'ID=fedora' : 'ID=debian'};
      const name = desktopPackageName(stable, platform, arch, kind);
      const bytes = Buffer.from('package');
      const archive = desktopPackageName(stable, platform, arch, platform === 'linux' ? 'tar.gz' : 'zip');
      const files = {'build.json': bytes, SHA256SUMS: bytes, [archive]: bytes};
      await assert.rejects(checkDesktop(system, 'stable', async () => Response.json(published(stable, files))), /No matching/u);
      const offer = await checkDesktop(system, 'stable', async () => Response.json(published(stable, {...files, [name]: bytes})));
      assert.equal(offer.installer.name, name);
      assert.equal(offer.info.bytes, bytes.length);
    }
  }
});

async function staged(t: TestContext, version: string) {
  const directory = await mkdtemp(join(tmpdir(), 'LumenSight channels '));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const channel = version === stable ? 'stable' : 'nightly';
  const mac = process.platform === 'darwin';
  const folder = (channel === 'stable' ? 'LumenSight' : 'LumenSight Nightly') + (mac ? '.app' : '');
  const bin = mac ? 'Contents/MacOS/Electron' : process.platform === 'win32' ? 'LumenSight.exe' : 'LumenSight';
  const app = join(directory, folder, mac ? 'Contents/Resources/app' : 'resources/app');
  await mkdir(app, {recursive: true});
  if (mac) await mkdir(join(directory, folder, 'Contents/MacOS'));
  const metadata = {platform: process.platform, arch: process.arch, version};
  const engine = join(dirname(app), 'engine');
  const runtime = join(engine, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node');
  await mkdir(dirname(runtime), {recursive: true});
  await mkdir(join(engine, 'app'));
  await writeFile(runtime, 'inert runtime fixture');
  await writeFile(join(engine, 'app/package.json'), JSON.stringify({
    ...metadata, name: '@lumensight/lumen', desktopFormat: dataFormats.desktop,
  }));
  await writeFile(join(app, 'package.json'), JSON.stringify({
    ...metadata, name: channel === 'nightly' ? 'lumensight-nightly' : 'lumensight',
  }));
  await writeFile(join(directory, folder, bin), 'fixture only');
  const name = 'LumenSight-Desktop-' + version + '-' + target.platform + '-' + target.arch +
    (target.platform === 'linux' ? '.tar.gz' : '.zip');
  execFileSync('tar', ['-acf', name, folder], {cwd: directory});
  const bytes = await readFile(join(directory, name));
  const build = Buffer.from(JSON.stringify({tag: 'v' + version, channel, sha, formats: dataFormats}));
  const installer = Buffer.from('native package ' + version);
  const files: Record<string, Buffer> = {[name]: bytes, 'build.json': build};
  for (const kind of ['msi', 'pkg', 'rpm', 'deb']) {
    files[desktopPackageName(version, target.platform, target.arch, kind)] = installer;
  }
  files.SHA256SUMS = Buffer.from(Object.entries(files).map(([file, data]) => digest(data) + '  ' + file + '\n').join(''));
  const sums = files.SHA256SUMS;
  await writeFile(join(directory, 'build.json'), build);
  await writeFile(join(directory, 'SHA256SUMS'), sums);
  const output = join(directory, 'My apps');
  await mkdir(output);
  const row = published(version, files);
  const http: typeof fetch = async (url, options) => {
    if (String(url).includes('api.github.com')) return Response.json(channel === 'nightly' ? [row] : row);
    assert.equal(options?.redirect, 'manual');
    assert.equal(options?.credentials, 'omit');
    const data = files[basename(String(url))];
    assert.ok(data);
    return new Response(Uint8Array.from(data));
  };
  const offer = await checkDesktop(target, channel, http);
  return {directory, output, name, files, row, http, offer, channel: offer.release.channel, bin};
}

test('the current changelog stays complete when Studio reopens a postponed update', async t => {
  const changelog = await readFile(join(packageRoot, 'CHANGELOG.md'), 'utf8');
  const changes = changelog.split(/^## .+$/mu)[1]?.trim();
  assert.ok(changes, 'The current release needs notes.');
  const {row, output, channel, http} = await staged(t, stable);
  row.body = formatMarker + '\n\n## Changes\n\n' + changes;
  const offer = await checkDesktop(target, channel, http);
  const ready = await stageInstaller(offer, output, new AbortController().signal, () => {}, http);
  const reopened = await readyInstaller(output, target, channel);
  assert.equal(reopened?.info.notes.length, offer.info.notes.length,
    'Shorten the current release notes so Studio can show them in full after Later.');
  assert.deepEqual(reopened, ready);
});

async function portableSwitch(t: TestContext, version: string) {
  const running = await staged(t, version === stable ? nightly : stable);
  const next = await staged(t, version);
  const device = {...target, portable: true, version: running.offer.release.version};
  const http: typeof fetch = async (input, options) => {
    const url = String(input);
    const fixture = url.includes('/v' + nightly) ?
      (version === nightly ? next : running) : (version === stable ? next : running);
    if (url.includes('api.github.com')) {
      assert.ok(url.endsWith('/tags/' + fixture.row.tag_name));
      return Response.json(fixture.row);
    }
    return fixture.http(input, options);
  };
  const root = await realpath(join(running.directory, (version === stable ? 'LumenSight Nightly' : 'LumenSight') +
    (process.platform === 'darwin' ? '.app' : '')));
  const executable = join(root, running.bin);
  const signal = new AbortController().signal;
  const offer = await checkDesktop(device, next.channel, next.http);
  assert.equal(offer.installer.name, next.name);
  const cache = version === stable ? join(next.output, 'nightly') : next.output;
  const ready = await stageInstaller(offer, cache, signal, () => {}, next.http);
  assert.deepEqual(await readyInstaller(cache, device, next.channel), ready);
  assert.equal(await readyInstaller(cache, target, next.channel), undefined);
  const stage = async () => {
    const work = await mkdtemp(join(dirname(root), '.lumensight-update-'));
    return stagePortable({executable, pid: process.pid, version: device.version, target: version,
      file: ready.file, sha256: ready.sha256}, work, signal, () => {}, http);
  };
  return {stage, root, executable, current: device.version, base: next.output, ready, http};
}

for (const version of [stable, nightly]) {
  test('portable Studio keeps its shortcut and external drafts when switching to ' + version, async t => {
    const {stage, root, executable, base, ready} = await portableSwitch(t, version);
    const draft = join(dirname(root), 'unsaved.lumenworld');
    await writeFile(draft, 'pending');
    const plan = await stage();
    assert.deepEqual(await readdir(plan.portable.work), ['incoming'], 'drop the comparison archive before staging the update');
    const outcome = await replacePortable(plan, async expected => {
      assert.equal(expected, version);
      assert.equal(await readFile(executable, 'utf8'), 'fixture only');
      return true;
    });
    assert.equal(outcome, 'updated');
    assert.equal(await treeDigest(root), plan.next.sha256);
    await retireInstalledDownload({...plan, next: {...plan.next, archiveSha256: '0'.repeat(64)}}, base);
    assert.ok(await readFile(ready.file));
    await retireInstalledDownload(plan, base);
    await assert.rejects(readFile(ready.file), {code: 'ENOENT'});
    await assert.rejects(readFile(join(dirname(ready.file), 'ready.json')), {code: 'ENOENT'});
    await cleanPortable(plan, outcome);
    await assert.rejects(readdir(plan.portable.work), {code: 'ENOENT'});
    assert.equal(await readFile(draft, 'utf8'), 'pending');
  });
}

test('a postponed restart needs no running worker and retires its staging copy', async t => {
  const {root, executable, current, base, ready, http} = await portableSwitch(t, nightly);
  const profile = process.platform === 'win32' ? 'LOCALAPPDATA' : process.platform === 'darwin' ? 'HOME' : 'XDG_CACHE_HOME';
  const old = process.env[profile];
  process.env[profile] = base;
  t.after(() => { if (old === undefined) delete process.env[profile]; else process.env[profile] = old; });
  t.mock.method(globalThis, 'fetch', http);
  const stage = () => prepareRestart({
    product: 'studio', executable, pid: process.pid, version: current, target: nightly, portable: true,
    file: ready.file, sha256: ready.sha256, bytes: ready.info.bytes,
  }, new AbortController().signal, () => {});
  const copies = async () => (await readdir(dirname(root))).filter(name => name.startsWith('.lumensight-update-'));
  const before = await treeDigest(root);
  const restart = await stage();
  assert.equal((await copies()).length, 1);
  restart.cancel();
  await assert.rejects(restart.apply(), /updater/u);
  for (let i = 0; i < 200 && (await copies()).length; ++i) await delay(10);
  assert.deepEqual(await copies(), []);
  assert.equal(await treeDigest(root), before);
  assert.ok(await readFile(ready.file));

  const changed = await stage();
  await rm(executable);
  await assert.rejects(changed.apply(), /installation changed/u);
  assert.deepEqual(await copies(), []);
  assert.ok(await readFile(ready.file));
});

test('portable packages permit internal versioned libraries and reject external or absolute links',
  {skip: process.platform === 'win32'}, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'LumenSight lib ')));
    t.after(() => rm(root, {recursive: true, force: true}));
    await writeFile(join(root, 'libvulkan.so.1.4'), 'inert library');
    const link = join(root, 'libvulkan.so.1');
    const original = await treeDigest(root);
    await symlink('libvulkan.so.1.4', link);
    assert.notEqual(await treeDigest(root), original);
    await rm(link);
    await symlink('../outside', link);
    await assert.rejects(treeDigest(root), /Unexpected link/);
    await rm(link);
    await symlink(join(root, 'libvulkan.so.1.4'), link);
    await assert.rejects(treeDigest(root), /Unexpected link/);
  });

test('extra files block portable staging and a later change blocks replacement after quit', async t => {
  const {stage, root} = await portableSwitch(t, nightly);
  const project = join(root, '.hidden.lumenworld');
  await writeFile(project, 'saved locally');
  await assert.rejects(stage(), /extra or modified files/);
  assert.equal(await readFile(project, 'utf8'), 'saved locally');
  await rm(project);
  const plan = await stage();
  await writeFile(project, 'changed while closing');
  const outcome = await replacePortable(plan, async () => assert.fail('must not launch'));
  assert.equal(outcome, 'interrupted');
  await cleanPortable(plan, outcome);
  assert.equal(await readFile(project, 'utf8'), 'changed while closing');
});

test('a failed portable start restores the original at its shortcut and retains unexpected files', async t => {
  const {stage, root, current} = await portableSwitch(t, nightly);
  const plan = await stage();
  const attempts: string[] = [];
  const outcome = await replacePortable(plan, async version => {
    attempts.push(version);
    if (version !== current) await writeFile(join(root, 'saved.lumenworld'), 'new draft');
    return version === current;
  });
  assert.equal(outcome, 'restored');
  assert.deepEqual(attempts, [nightly, current]);
  assert.equal(await treeDigest(root), plan.current.sha256);
  await cleanPortable(plan, outcome);
  assert.equal(await readFile(join(plan.portable.work, 'incoming/saved.lumenworld'), 'utf8'), 'new draft');
});

test('a changed portable archive cannot replace an app and canceled hashing stops before the swap', async t => {
  const {stage, root} = await portableSwitch(t, stable);
  const plan = await stage();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(treeDigest(root, controller.signal), {name: 'AbortError'});
  await writeFile(join(plan.portable.work, 'incoming/extra'), 'changed');
  assert.equal(await replacePortable(plan, async () => true), 'interrupted');
  assert.equal(await treeDigest(root), plan.current.sha256);
});

for (const version of [stable, nightly]) {
  test('a staged installer remains usable offline after Later and is checked again before handoff for ' + version, async t => {
    const {directory, output, offer, channel, files, http} = await staged(t, version);
    const other = channel === 'stable' ? 'nightly' : 'stable';
    const setup = files[offer.installer.name];
    assert.ok(setup);
    assert.equal(await readyInstaller(output, target, channel), undefined);
    const progress: number[] = [];
    const ready = await stageInstaller(offer, output, new AbortController().signal, n => progress.push(n), http);
    assert.deepEqual(await readFile(ready.file), setup);
    assert.equal(progress.at(-1), 100);
    assert.deepEqual(await readyInstaller(output, target, channel), ready);
    assert.equal(await readyInstaller(output, target, other), undefined);
    assert.equal(await readyInstaller(output, {...target, version}, channel), undefined);
    await assert.rejects(readyInstaller(output, {...target, arch: 'other'}, channel), /verify/u);
    await writeFile(join(directory, offer.installer.name), setup);
    assert.equal((await verifyLocalRelease(directory, target, channel)).file, join(directory, offer.installer.name));
    await writeFile(ready.file, Buffer.alloc(setup.length, 2));
    await assert.rejects(readyInstaller(output, target, channel), /verify/u);
    await writeFile(join(directory, offer.installer.name), 'invalid');
    await assert.rejects(verifyLocalRelease(directory, target, channel), /verify/u);
  });

  test('a verified archive installs beside the current app and verifies offline for ' + version, async t => {
    const {directory, output, offer, channel, bin, name, http} = await staged(t, version);
    assert.equal(offer.info.state, 'available');
    const selected = await verifyLocalRelease(directory, target, channel);
    assert.equal(selected.version, version);
    await assert.rejects(verifyLocalRelease(directory, target, channel === 'stable' ? 'nightly' : 'stable'), /channel/);
    const progress: number[] = [];
    const path = await installDesktop(offer, output, new AbortController().signal, p => progress.push(p), http);
    assert.ok(path.startsWith(output));
    assert.equal(await readFile(process.platform === 'darwin' ? join(path, bin) : path, 'utf8'), 'fixture only');
    assert.equal(progress.at(-1), 100);
    const staging = (await readdir(output))[0];
    assert.ok(staging);
    assert.equal((await verifyLocalRelease(join(output, staging), target, channel)).sha, sha);
    await writeFile(join(directory, name), 'different');
    await assert.rejects(verifyLocalRelease(directory, target, channel), /verify/);
  });
}

test('mismatches, changed metadata, redirected downloads and cancellation leave no partial app', async t => {
  const {directory, output, offer, http, files, name} = await staged(t, stable);
  const controller = new AbortController();
  const install = (fetcher: typeof fetch) => installDesktop(offer, output, controller.signal, () => {}, fetcher);
  const url = assetUrl(offer.release, requireAsset(offer.release, name));
  assert.ok(url.startsWith('https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v1.0.0/'));
  await assert.rejects(install(async () => Response.redirect('https://other.invalid/release', 302)), /verify/);
  const source = files[name];
  assert.ok(source);
  files[name] = Buffer.alloc(source.length, 1);
  await assert.rejects(install(http), /verify/);
  files[name] = Buffer.alloc(source.length + 1);
  await assert.rejects(install(http), /verify/);
  files[name] = Buffer.from([1]);
  await assert.rejects(install(http), /verify/);
  files[name] = source;
  const sums = files.SHA256SUMS;
  assert.ok(sums);
  await writeFile(join(directory, 'SHA256SUMS'), Buffer.concat([sums, sums]));
  await assert.rejects(verifyLocalRelease(directory, target, 'stable'), /verify/);
  files['build.json'] = Buffer.from('{}');
  await assert.rejects(install(http), /verify/);
  controller.abort();
  await assert.rejects(install(http), /cancelled/);
  assert.deepEqual(await readdir(output), []);
  assert.deepEqual(await readFile(join(directory, name)), source);
});

test('cancellation, corruption and incompatible builds leave no partial download or actionable installer', async t => {
  const {offer, channel, files, http, output} = await staged(t, stable);
  const controller = new AbortController();
  const setup = files[offer.installer.name];
  assert.ok(setup);
  await assert.rejects(stageInstaller(offer, output, controller.signal, () => controller.abort(), http), /cancelled/u);
  const folder = join(output, 'studio-update-' + channel);
  assert.deepEqual(await readdir(folder), []);
  const next = new AbortController();
  const stage = () => stageInstaller(offer, output, next.signal, () => {}, http);
  files[offer.installer.name] = Buffer.alloc(setup.length);
  await assert.rejects(stage(), /verify/u);
  assert.equal(await readyInstaller(output, target, channel), undefined);
  files[offer.installer.name] = setup;
  await writeFile(join(folder, 'download.part'), 'interrupted download');
  await writeFile(join(folder, 'ready.tmp'), 'interrupted save');
  const ready = await stage();
  files[offer.installer.name] = Buffer.from('broken');
  await assert.rejects(stage(), /verify/u);
  assert.deepEqual(await readyInstaller(output, target, channel), ready);
  files[offer.installer.name] = setup;
  const build = Buffer.from(JSON.stringify({tag: 'v' + stable, channel, sha, formats: {...dataFormats, desktop: 99}}));
  files['build.json'] = build;
  files.SHA256SUMS = Buffer.from(digest(build) + '  build.json\n' + digest(setup) + '  ' + offer.installer.name + '\n');
  const incompatible = await checkDesktop(target, channel, async () => Response.json(published(stable, files)));
  await assert.rejects(stageInstaller(incompatible, output, next.signal, () => {}, http), /saved data/u);
  assert.deepEqual(await readyInstaller(output, target, channel), ready);
  await writeFile(join(folder, 'ready.json'), '{"tag_name":"../../other"}');
  await assert.rejects(readyInstaller(output, target, channel), /verify/u);
});

test('an extraction cannot substitute a different top-level folder, absolute name or parent path', () => {
  verifyContents('LumenSight/\nLumenSight/resources/app/package.json\n', 'LumenSight', false);
  for (const path of ['LumenSight/../other', '/LumenSight/file', 'C:/dir', 'LumenSight/..\\file', 'Other/one']) {
    assert.throws(() => verifyContents(path, 'LumenSight', false));
  }
});
