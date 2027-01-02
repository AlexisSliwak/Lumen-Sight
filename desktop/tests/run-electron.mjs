import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {globSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Chromium still owns files during Electron's quit event on Windows. Only
// the process that launched the test can reliably clean up after it exits.
const [executable, ...args] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const command = executable ?? require('electron');
const launch = executable ? args : ['.', '--verify-studio'];
// Isolate settings, keyring sign-in and simulated rooms. Installed smoke tests
// still run once, without loading any of the source-only verification code.
const suites = launch.includes('--verify-studio') ? require('./verify.cjs').suites : [''];
for (const suite of suites) {
  const profile = await mkdtemp(join(tmpdir(), 'lumensight-test-'));
  try {
    const env = {...process.env, TMPDIR: profile, TEMP: profile, TMP: profile};
    if (suite) env.LUMEN_VERIFY_SUITE = suite;
    const result = spawnSync(command, launch, {
      env, windowsHide: true, stdio: 'inherit', timeout: 90_000, killSignal: 'SIGKILL',
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    if (process.exitCode) break;
    if (suite === 'application') {
      const cache = 'lumensight-ui-*/**/studio-update-stable/';
      assert.equal(globSync(cache + 'ready.json', {cwd: profile}).length, 1,
        'Studio must keep the verified update when its replacement is interrupted');
      assert.deepEqual(globSync(cache + 'download.part', {cwd: profile}), [],
        'Studio must remove the interrupted download before quitting');
    }
  } finally {
    await rm(profile, {recursive: true, force: true, maxRetries: 8});
  }
}
