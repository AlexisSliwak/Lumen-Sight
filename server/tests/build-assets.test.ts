import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {test} from 'node:test';

test('Railway and the rollout runner install the same locked offline production dependencies', async () => {
  const config: unknown = JSON.parse(await readFile('server/railway.json', 'utf8'));
  assert.ok(config && typeof config === 'object' && 'build' in config);
  const {build} = config;
  assert.ok(build && typeof build === 'object' && 'dockerfilePath' in build);
  assert.ok(typeof build.dockerfilePath === 'string');
  const production = async (path: string) => {
    const file = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
    assert.doesNotMatch(file, /^\s*RUN\s+(?:--\S+\s+)*--network(?:=|\s)/im, path);
    const stage = file.match(/^FROM dependencies AS production\n([\s\S]*?)^FROM /m)?.[1];
    assert.ok(stage, path);
    assert.match(stage, /^RUN pnpm install --prod --offline --frozen-lockfile$/m);
    return stage;
  };
  assert.equal(await production(build.dockerfilePath), await production('e2e/rollout/Dockerfile'));
});

test('desktop-only Compose sends browser approval back to the configured loopback origin', async () => {
  const file = await readFile('server/docker-compose.yml', 'utf8');
  assert.match(file, /^\s*PUBLIC_URL: http:\/\/127\.0\.0\.1:8787\s*$/m);
});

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
