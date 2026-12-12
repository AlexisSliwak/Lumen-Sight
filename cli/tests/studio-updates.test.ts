import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {assetUrl, latestRelease, releaseFrom, requireAsset, updateInfo} from '../../shared/releases.js';
import {checkDesktop, installDesktop, verifyContents, verifyLocalRelease} from '../services/studio-updates.js';

const stable = '1.0.0';
const nightly = '1.0.0-nightly.202612110412.9';
const sha = 'a'.repeat(40);
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const target = {platform: process.platform, arch: process.arch, version: '0.9.0'};
const published = (version: string, files: Record<string, Buffer> = {}) => ({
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
  await writeFile(join(app, 'package.json'), JSON.stringify({version}));
  await writeFile(join(directory, folder, bin), 'fixture only');
  const name = 'LumenSight-Desktop-' + version + '-' + target.platform + '-' + target.arch +
    (target.platform === 'linux' ? '.tar.gz' : '.zip');
  execFileSync('tar', ['-acf', name, folder], {cwd: directory});
  const bytes = await readFile(join(directory, name));
  const build = Buffer.from(JSON.stringify({tag: 'v' + version, channel, sha}));
  const sums = Buffer.from(digest(bytes) + '  ' + name + '\n' + digest(build) + '  build.json\n');
  const files: Record<string, Buffer> = {[name]: bytes, 'build.json': build, SHA256SUMS: sums};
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

for (const version of [stable, nightly]) {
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

test('an extraction cannot substitute a different top-level folder, absolute name or parent path', () => {
  verifyContents('LumenSight/\nLumenSight/resources/app/package.json\n', 'LumenSight', false);
  for (const path of ['LumenSight/../other', '/LumenSight/file', 'C:/dir', 'LumenSight/..\\file', 'Other/one']) {
    assert.throws(() => verifyContents(path, 'LumenSight', false));
  }
});
