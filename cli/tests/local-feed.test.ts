import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';

test('local feed resumes promoted artifacts and rejects changed installed bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-feed-recovery-'));
  try {
    const metadata: unknown = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
    assert.ok(metadata && typeof metadata === 'object' && 'version' in metadata);
    assert.equal(typeof metadata.version, 'string');
    const version = String(metadata.version);
    const filename = `LumenSight-${version}-win32-x64.msi`;
    const input = join(root, 'input');
    const feed = join(root, 'feed');
    const installed = join(feed, 'artifacts', version);
    await mkdir(input, {recursive: true});
    await mkdir(installed, {recursive: true});
    await writeFile(join(input, filename), 'synthetic installer');
    await writeFile(join(installed, filename), 'synthetic installer');
    const publish = () => spawnSync(process.execPath,
      [resolve('scripts/publish-local-feed.mjs'), '--input', input, '--feed', feed],
      {encoding: 'utf8'});
    const resumed = publish();
    assert.equal(resumed.status, 0, resumed.stderr);
    const manifest = await readFile(join(feed, 'manifest.json'), 'utf8');
    assert.ok(manifest.includes(filename));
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
