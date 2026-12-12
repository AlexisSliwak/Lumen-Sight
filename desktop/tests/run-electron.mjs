import {spawnSync} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Chromium still owns files during Electron's quit event on Windows. Only
// the process that launched the test can reliably clean up after it exits.
const [executable, ...args] = process.argv.slice(2);
const profile = await mkdtemp(join(tmpdir(), 'lumensight-test-'));
try {
  const result = spawnSync(
    executable ?? createRequire(import.meta.url)('electron'),
    executable ? args : ['.', '--verify-studio'],
    {
      env: {...process.env, TMPDIR: profile, TEMP: profile, TMP: profile},
      windowsHide: true,
      stdio: 'inherit',
      timeout: 90_000,
      killSignal: 'SIGKILL',
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(profile, {recursive: true, force: true, maxRetries: 8});
}
