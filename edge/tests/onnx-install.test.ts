import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {delimiter, dirname, join} from 'node:path';
import test from 'node:test';
import {create as createTar} from 'tar';

test('the optional ONNX installer streams only the selected GPU libraries from a release tgz', async (t) => {
  const runtime = dirname(createRequire(import.meta.url).resolve('onnxruntime-node/package.json'));
  const fixture = await mkdtemp(join(tmpdir(), 'lumen-onnx-install-'));
  t.after(() => rm(fixture, {recursive: true, force: true}));

  // Exercise the actual installed script with a private destination and a local HTTP-response stand-in.
  const install = join(fixture, 'script', 'install.js');
  const destination = join(fixture, 'bin', 'napi-v3', 'linux', 'x64');
  const release = join(fixture, 'release');
  await Promise.all([mkdir(dirname(install)), mkdir(destination, {recursive: true}), mkdir(release)]);
  await copyFile(join(runtime, 'package.json'), join(fixture, 'package.json'));
  await copyFile(join(runtime, 'script', 'install.js'), install);
  const files = ['libonnxruntime_providers_tensorrt.so', 'libonnxruntime_providers_shared.so',
    'libonnxruntime.so.1.21.1', 'libonnxruntime_providers_cuda.so'];
  for (const name of [...files, 'release-notes.txt']) {
    await writeFile(join(release, name), name.repeat(1024));
  }
  const archive = join(fixture, 'release.tgz');
  await createTar({cwd: fixture, file: archive, gzip: true}, ['release']);

  const preload = join(fixture, 'response.cjs');
  await writeFile(preload, `
    require('global-agent').bootstrap();
    require('node:https').get = (url, respond) => {
      if (process.env.ONNXRUNTIME_NODE_INSTALL_CUDA === 'skip') throw new Error('Unexpected CPU download');
      const response = require('node:fs').createReadStream(process.env.LUMEN_FIXTURE_TGZ);
      response.statusCode = 200;
      response.headers = {'content-type': 'application/octet-stream'};
      process.nextTick(() => respond(response));
      return new (require('node:events').EventEmitter)();
    };
  `);
  const run = (mode: 'skip' | 'v12') => spawnSync(process.execPath, ['--require', preload, install], {
    env: {...process.env, NODE_PATH: [join(runtime, 'node_modules'), dirname(runtime)].join(delimiter),
      ONNXRUNTIME_NODE_INSTALL_CUDA: mode, LUMEN_FIXTURE_TGZ: archive},
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  const cpu = run('skip');
  assert.equal(cpu.status, 0, cpu.stderr);
  assert.deepEqual(await readdir(destination), []);
  const gpu = run('v12');
  assert.equal(gpu.status, 0, gpu.stderr);
  assert.deepEqual((await readdir(destination)).sort(), [...files].sort());
  for (const name of files) {
    assert.equal(await readFile(join(destination, name), 'utf8'), name.repeat(1024));
  }
});
