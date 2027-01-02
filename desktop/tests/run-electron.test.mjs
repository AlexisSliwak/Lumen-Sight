import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';

for (const status of [0, 27]) {
  test(`Studio runs independent suites in clean profiles and propagates status ${status}`, () => {
    const launcher = join(import.meta.dirname, 'run-electron.mjs');
    const result = spawnSync(process.execPath, [
      launcher, process.execPath, '-e', `
        const suite = process.env.LUMEN_VERIFY_SUITE;
        const profile = require('node:os').tmpdir();
        console.log(JSON.stringify({suite, profile}));
        if (suite === 'application') {
          const fs = require('node:fs');
          const {join} = require('node:path');
          const cache = join(profile, 'lumensight-ui-stub', 'studio-update-stable');
          fs.mkdirSync(cache, {recursive: true});
          fs.writeFileSync(join(cache, 'ready.json'), '{}');
        }
        if (suite === 'navigation') process.exitCode = ${status};
      `, '--', '--verify-studio',
    ], {encoding: 'utf8', windowsHide: true, env: {...process.env, LUMEN_VERIFY_SUITE: 'room'}});
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    const runs = result.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
    assert.deepEqual(runs.map(run => run.suite), status ? ['application', 'navigation']
      : ['application', 'navigation', 'services', 'room', 'workspace']);
    assert.equal(new Set(runs.map(run => run.profile)).size, runs.length);
    for (const {profile} of runs) assert.equal(existsSync(profile), false);
  });
}

for (const status of [0, 27]) {
  test(`the desktop launcher removes its profile after child exit ${status}`, () => {
    const launcher = join(import.meta.dirname, 'run-electron.mjs');
    const result = spawnSync(process.execPath, [
      launcher, process.execPath, '-e', `
        const dir = require('node:os').tmpdir();
        const fs = require('node:fs');
        const path = require('node:path');
        const profile = fs.mkdtempSync(path.join(dir, 'lumensight-ui-'));
        fs.writeFileSync(path.join(profile, 'cache'), 'fixture');
        process.stdout.write(dir);
        process.exitCode = ${status};
      `,
    ], {encoding: 'utf8', windowsHide: true});
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.equal(dirname(result.stdout), tmpdir());
    assert.match(basename(result.stdout), /^lumensight-test-/u);
    assert.equal(existsSync(result.stdout), false);
  });
}
