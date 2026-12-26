import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {test} from 'node:test';

test('rebuilding server assets removes obsolete migrations and preserves other output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-build-assets-'));
  try {
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, 'server/migrations'), {recursive: true});
    const script = join(root, 'scripts/copy-server-assets.mjs');
    await cp('scripts/copy-server-assets.mjs', script);
    await writeFile(join(root, 'server/migrations/001.sql'), 'SELECT 1;');
    await writeFile(join(root, 'server/migrations/002.sql'), 'SELECT 2;');
    const run = () => promisify(execFile)(process.execPath, [script], {timeout: 10_000});
    await run();
    await writeFile(join(root, 'dist/server/app.js'), 'preserved');
    await rm(join(root, 'server/migrations/002.sql'));
    await writeFile(join(root, 'server/migrations/001.sql'), 'SELECT 3;');
    await run();
    assert.deepEqual(await readdir(join(root, 'dist/server/migrations')), ['001.sql']);
    assert.equal(await readFile(join(root, 'dist/server/migrations/001.sql'), 'utf8'), 'SELECT 3;');
    assert.equal(await readFile(join(root, 'dist/server/app.js'), 'utf8'), 'preserved');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
