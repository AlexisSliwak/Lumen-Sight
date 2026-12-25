import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {packageRoot, lumenVersion} from '../runtime.js';
import {DirectoryUpdateSource} from '../services/update-source.js';
import {preferredInstallerKinds} from '../services/platform-paths.js';

const run = promisify(execFile);

test('release notes link to all eight native packages on each channel and the shared feed switches in both directions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-installers-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const feed = join(dir, 'feed');
  const nightly = lumenVersion + '-nightly.202612200730.1';
  const repo = 'fixtures/release-check';
  const targets = [
    ['win32', 'msi'], ['darwin', 'pkg'], ['linux', 'deb'], ['linux', 'rpm'],
  ] as const;
  for (const channel of ['stable', 'nightly'] as const) {
    const version = channel === 'stable' ? lumenVersion : nightly;
    const name = (platform: string, arch: string, kind: string) => `LumenSight-${version}-${platform}-${arch}.${kind}`;
    const cwd = join(dir, channel);
    const input = join(cwd, 'installers');
    await mkdir(input, {recursive: true});
    for (const file of ['package.json', 'CHANGELOG.md']) await writeFile(join(cwd, file), await readFile(join(packageRoot, file)));
    const env = {...process.env, LUMEN_RELEASE_VERSION: version, RELEASE_CHANNEL: channel, GITHUB_REPOSITORY: repo};
    const publish = () => run(process.execPath, [join(packageRoot, 'scripts/publish-local-feed.mjs'),
      '--input', input, '--feed', join(cwd, 'feed'), '--require-complete'], {cwd, env});
    await assert.rejects(publish());
    for (const [platform, kind] of targets) for (const arch of ['x64', 'arm64']) {
      const filename = name(platform, arch, kind);
      await writeFile(join(input, filename), 'installer fixture · ' + filename);
    }
    await publish();
    await run(process.execPath, [join(packageRoot, 'scripts/publish-local-feed.mjs'),
      '--input', input, '--feed', feed, '--require-complete'], {cwd, env});
    const android = channel === 'stable'
      ? 'https://play.google.com/store/apps/details?id=dev.lumensight.mobile'
      : 'https://play.google.com/apps/testing/dev.lumensight.mobile';
    const ios = channel === 'stable' ? 'https://apps.apple.com/app/id1000000000' : 'https://testflight.apple.com/join/ABcd1234';
    const notes = (stores: unknown) => run(process.execPath, [join(packageRoot, 'scripts/release-notes.mjs')],
      {cwd, env: {...env, MOBILE_STORES: JSON.stringify(stores)}});
    await assert.rejects(notes({version, android: android + '&redirect=untrusted'}), /official store link/);
    await assert.rejects(notes({version, ios: 'https://apps.apple.com.example.org/app/id1000000000'}), /official store link/);
    await assert.rejects(notes({version: channel === 'stable' ? nightly : lumenVersion, android}), /match the desktop/);
    const guide = join(cwd, 'guide-site/dist');
    await mkdir(guide, {recursive: true});
    const page = '<meta name="guide-version" content="' + version + '"><script type="importmap"></script><button data-settings>';
    await writeFile(join(guide, 'standalone.html'), page.replace(version, '0.0.1'));
    await assert.rejects(notes({version, android, ios}), /guide does not match/);
    await writeFile(join(guide, 'standalone.html'), page);
    await notes({version, android, ios});
    const body = await readFile(join(cwd, 'release-notes.md'), 'utf8');
    const guideName = 'LumenSight-' + version + '-guide.html';
    assert.ok(body.includes('<!-- lumensight-guide-data 1 -->') && body.includes('/download/v' + version + '/' + guideName));
    assert.equal(await readFile(join(cwd, 'publish', guideName), 'utf8'), page);
    assert.ok((await readFile(join(cwd, 'publish', 'SHA256SUMS'), 'utf8')).includes(guideName));
    assert.ok(body.includes('<!-- lumensight-desktop-data 1 -->'));
    assert.ok(body.includes('<!-- lumensight-mobile-v1 ' + JSON.stringify({version, android, ios, preferences: 1, spool: 2}) + ' -->'));
    assert.ok(body.includes('](' + android + ')') && body.includes('](' + ios + ')'));
    const links = [...body.matchAll(/\]\((https:\/\/github\.com\/fixtures\/release-check\/releases\/download\/[^)]+\.(?:msi|pkg|deb|rpm))\)/gu)];
    assert.equal(links.length, 8);
    const destinations = new Set<string>();
    for (const [, url] of links) {
      const path = new URL(url!).pathname;
      const filename = path.split('/').at(-1)!;
      assert.equal(path, '/' + repo + '/releases/download/v' + version + '/' + filename);
      assert.equal(await readFile(join(cwd, 'publish', filename), 'utf8'), 'installer fixture · ' + filename);
      destinations.add(filename);
    }
    assert.equal(destinations.size, 8);
  }
  for (const channel of ['stable', 'nightly'] as const) {
    for (const [platform, kind] of targets) for (const arch of ['x64', 'arm64'] as const) {
      const preferredKinds = preferredInstallerKinds(platform, kind === 'rpm' ? 'ID=fedora' : 'ID=ubuntu');
      const source = new DirectoryUpdateSource(feed, {channel, preferredKinds});
      const update = await source.check(channel === 'stable' ? nightly : lumenVersion, platform, arch);
      assert.equal(update?.version, channel === 'stable' ? lumenVersion : nightly);
      assert.equal(update?.artifact.kind, kind);
    }
  }
});
