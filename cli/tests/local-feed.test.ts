import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {dataFormats, runningNotes} from '../../shared/releases.js';
import {DirectoryUpdateSource, parseManifest, updateSourceLimits} from '../services/update-source.js';

const metadata: unknown = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
assert.ok(metadata && typeof metadata === 'object' && 'version' in metadata);
assert.equal(typeof metadata.version, 'string');
const stable = String(metadata.version);

function runPublisher(version: string, ...args: string[]) {
  // CI sets the real release identity. Each synthetic feed must use its own.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['PROGRAMDATA', 'LUMEN_UPDATE_SOURCE', 'LUMEN_RELEASE_VERSION'].includes(key.toUpperCase())));
  return spawnSync(process.execPath, [resolve('scripts/publish-local-feed.mjs'), ...args], {
    encoding: 'utf8', env: {...env, LUMEN_RELEASE_VERSION: version}, timeout: 10_000,
  });
}

for (const version of [stable, stable + '-nightly.202612310824.5']) {
  test('local feed resumes ' + version + ' and rejects changed installed bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumen-feed-recovery-'));
    try {
      const filename = `LumenSight-${version}-win32-x64.msi`;
      const input = join(root, 'input');
      const feed = join(root, 'feed');
      const installed = join(feed, 'artifacts', version);
      await mkdir(input, {recursive: true});
      await mkdir(installed, {recursive: true});
      await writeFile(join(input, filename), 'synthetic installer');
      await writeFile(join(installed, filename), 'synthetic installer');
      // A service account can have no system feed directory, especially under WSL interop.
      const run = (...args: string[]) => runPublisher(version, ...args);
      const help = run('--help');
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--feed/u);
      if (process.platform === 'win32') {
        const missing = run('--input', input);
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /pass --feed explicitly/u);
      }
      const publish = () => run('--input', input, '--feed', feed);
      const resumed = publish();
      assert.equal(resumed.status, 0, resumed.stderr);
      const manifest = await readFile(join(feed, 'manifest.json'), 'utf8');
      assert.ok(manifest.includes(filename));
      assert.ok(manifest.includes('"desktopFormat": ' + dataFormats.desktop));
      assert.ok(manifest.includes(JSON.stringify(runningNotes)));
      assert.equal(publish().status, 0);
      await writeFile(join(installed, filename), 'tampered installer!');
      const changed = publish();
      assert.equal(changed.status, 1);
      assert.match(changed.stderr, /verification failed/);
      assert.equal(await readFile(join(feed, 'manifest.json'), 'utf8'), manifest);
      await rm(join(installed, filename));
      await mkdir(join(installed, filename));
      const nonFile = publish();
      assert.equal(nonFile.status, 1);
      assert.match(nonFile.stderr, /verification failed/);
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
}

test('local feed checks the client byte limit before changing a working manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-feed-size-'));
  try {
    const feed = join(root, 'feed');
    const file = join(feed, 'manifest.json');
    const installer = 'LumenSight-' + stable + '-win32-x64.msi';
    await writeFile(join(root, installer), 'fixture');
    const publish = () => runPublisher(stable, '--input', root, '--feed', feed);
    assert.equal(publish().status, 0);
    const [release] = parseManifest(JSON.parse(await readFile(file, 'utf8'))).releases;
    assert.ok(release);
    const older = join(feed, 'artifacts', '0.0.1');
    await mkdir(older);
    await writeFile(join(older, 'old.msi'), 'fixture');
    const existing = {...release, version: '0.0.1', notes: 'é',
      artifacts: release.artifacts.map(file => ({...file, path: 'artifacts/0.0.1/old.msi'}))};
    const serialize = (releases: readonly unknown[]) =>
      JSON.stringify({schemaVersion: 1, releases}, null, 2) + '\n';
    const limit = updateSourceLimits.maximumManifestBytes;
    existing.notes += 'x'.repeat(limit - Buffer.byteLength(serialize([release, existing])));
    await rm(join(feed, 'artifacts', stable), {recursive: true});
    const original = serialize([{...existing, notes: existing.notes + 'x'}]);
    await writeFile(file, original);
    const tooLarge = publish();
    assert.equal(tooLarge.status, 1);
    assert.match(tooLarge.stderr, /1 MiB.*fresh feed/u);
    assert.equal(await readFile(file, 'utf8'), original);
    const source = new DirectoryUpdateSource(feed);
    assert.equal((await source.check('0.0.0', 'win32', 'x64'))?.version, '0.0.1');
    await assert.rejects(readFile(join(feed, 'artifacts', stable, installer)), {code: 'ENOENT'});
    await writeFile(file, serialize([existing]));
    const exact = publish();
    assert.equal(exact.status, 0, exact.stderr);
    assert.equal((await readFile(file)).byteLength, limit);
    assert.equal(publish().status, 0);
    assert.equal((await source.check('0.0.1', 'win32', 'x64'))?.version, stable);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
