import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {access, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {
  LinuxInstallerAdapter,
  MacInstallerAdapter,
  WindowsInstallerAdapter,
  type InstallerAdapter,
  type SpawnInstaller,
} from '../services/installer.js';
import {UpdatePoller} from '../services/update-poller.js';
import {UpdateLock, UpdateService} from '../services/update-service.js';
import type {
  UpdateCandidate,
  UpdateSource,
} from '../services/update-source.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, {recursive: true, force: true}),
    ),
  );
});

async function cacheDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'lumen-update-service-'));
  temporaryDirectories.push(root);
  return root;
}

const installerBytes = Buffer.from('verified installer');
const candidate: UpdateCandidate = {
  version: '0.8.1',
  artifact: {
    platform: 'win32',
    arch: 'x64',
    kind: 'msi',
    path: 'lumen.msi',
    size: installerBytes.length,
    sha256: createHash('sha256').update(installerBytes).digest('hex'),
  },
  sourcePath: 'feed/lumen.msi',
};

test('installer adapters construct exact argument-vector handoffs', () => {
  assert.deepEqual(
    new WindowsInstallerAdapter().invocation('C:\\cache\\lumen.msi', 'msi'),
    {
      command: 'msiexec.exe',
      args: ['/i', 'C:\\cache\\lumen.msi', '/passive', '/norestart'],
      options: {detached: true, stdio: 'ignore', windowsHide: false},
    },
  );
  assert.deepEqual(
    new MacInstallerAdapter().invocation('/cache/lumen.pkg', 'pkg'),
    {
      command: 'open',
      args: ['-a', 'Installer', '/cache/lumen.pkg'],
      options: {detached: true, stdio: 'ignore'},
    },
  );
  assert.deepEqual(
    new LinuxInstallerAdapter().invocation('/cache/lumen.deb', 'deb'),
    {
      command: 'xdg-open',
      args: ['/cache/lumen.deb'],
      options: {detached: false, stdio: 'ignore'},
    },
  );
  assert.deepEqual(
    new LinuxInstallerAdapter().invocation('/cache/lumen.rpm', 'rpm'),
    {
      command: 'xdg-open',
      args: ['/cache/lumen.rpm'],
      options: {detached: false, stdio: 'ignore'},
    },
  );
});

test('Linux installer waits for completion and surfaces a nonzero exit', async () => {
  let child: EventEmitter;
  const spawnInstaller: SpawnInstaller = () => {
    child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 42, null));
    return child as unknown as ReturnType<SpawnInstaller>;
  };
  await assert.rejects(
    new LinuxInstallerAdapter(spawnInstaller).handoff('/tmp/lumen.deb', 'deb'),
    /code 42/,
  );
});

test('update checks are de-duplicated while a source request is active', async () => {
  let resolveCheck!: (value: UpdateCandidate | undefined) => void;
  let calls = 0;
  const source: UpdateSource = {
    check: async () => {
      calls += 1;
      return await new Promise<UpdateCandidate | undefined>((resolve) => {
        resolveCheck = resolve;
      });
    },
    stage: async () => 'unused',
  };
  const service = new UpdateService({
    source,
    installer: {invocation: () => { throw new Error(); }, handoff: async () => undefined},
    currentVersion: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    cacheDirectory: await cacheDirectory(),
  });
  const first = service.check();
  const second = service.check();
  assert.equal(first, second);
  assert.equal(calls, 1);
  resolveCheck(undefined);
  assert.equal((await first).status, 'current');
});

test('single-update lock rejects a concurrent updater and releases cleanly', async () => {
  const cache = await cacheDirectory();
  const first = new UpdateLock(cache);
  const second = new UpdateLock(cache);
  await first.acquire();
  await assert.rejects(second.acquire(), /already active/);
  await first.release();
  await second.acquire();
  await second.release();
});

test('failed lock metadata write closes its handle and permits a later update', async () => {
  const cache = await cacheDirectory();
  let closed = false;
  const lock = new UpdateLock(cache, async (path) => {
    const handle = await open(path, 'wx');
    return {
      writeFile: async () => { throw new Error('simulated disk full'); },
      close: async () => { await handle.close(); closed = true; },
    };
  });
  await assert.rejects(lock.acquire(), /simulated disk full/);
  assert.equal(closed, true);
  await assert.rejects(access(join(cache, 'update.lock')), {code: 'ENOENT'});
  const retry = new UpdateLock(cache);
  await retry.acquire();
  await retry.release();
});

test('crash lock gives an exact recovery path without unsafe automatic deletion', async () => {
  const cache = await cacheDirectory();
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  const path = join(cache, 'update.lock');
  const content = JSON.stringify({pid: exited.pid, acquiredAt: new Date().toISOString()});
  await writeFile(path, content);
  await assert.rejects(new UpdateLock(cache).acquire(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(path));
    assert.match(error.message, /no longer present/);
    assert.match(error.message, /Stop all Lumen updaters/);
    return true;
  });
  assert.equal(await readFile(path, 'utf8'), content);
});

test('the installer cannot change between review and confirmation', async () => {
  let staged = false;
  const service = new UpdateService({
    source: {check: async () => candidate, stage: async () => { staged = true; return 'bad'; }},
    installer: new WindowsInstallerAdapter(), currentVersion: '0.8.0',
    platform: 'win32', arch: 'x64', cacheDirectory: await cacheDirectory(),
  });
  const result = await service.install({reviewed: 'different-package', confirm: () => false});
  assert.equal(result.status, 'failed');
  assert.equal(staged, false);
});

test('update installs recheck, stage, report state, stop services, and hand off', async () => {
  const cache = await cacheDirectory();
  await mkdir(cache, {recursive: true});
  const actions: string[] = [];
  const source: UpdateSource = {
    check: async () => {
      actions.push('check');
      return candidate;
    },
    stage: async (_candidate, destination, onProgress) => {
      actions.push(`stage:${destination}`);
      const path = join(destination, '0.8.1', 'lumen.msi');
      await mkdir(join(destination, '0.8.1'), {recursive: true});
      await writeFile(path, installerBytes);
      onProgress?.({copiedBytes: installerBytes.length, totalBytes: installerBytes.length});
      return realpath(path);
    },
  };
  const installer: InstallerAdapter = {
    invocation: () => {
      throw new Error('not used');
    },
    handoff: async () => {
      actions.push('handoff');
    },
  };
  const states: string[] = [];
  const service = new UpdateService({
    source,
    installer,
    currentVersion: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    cacheDirectory: cache,
  });
  const result = await service.install({
    confirm: () => {
      actions.push('confirm');
      return true;
    },
    onState: (state) => states.push(state.status),
    beforeHandoff: () => {
      actions.push('stop');
    },
  });
  assert.equal(result.status, 'installing');
  assert.deepEqual(states, ['staging', 'installing']);
  assert.equal(actions[0], 'check');
  assert.match(actions[1]!, /stage:.*updates/);
  assert.deepEqual(actions.slice(2), ['confirm', 'stop', 'handoff']);
});

test('cancelling after verification retains the staged artifact without handoff', async () => {
  const cache = await cacheDirectory();
  const actions: string[] = [];
  let stagedPath = '';
  const source: UpdateSource = {
    check: async () => {
      actions.push('check');
      return candidate;
    },
    stage: async (_candidate, destination) => {
      actions.push('stage');
      stagedPath = join(destination, '0.8.1', 'lumen.msi');
      await mkdir(join(destination, '0.8.1'), {recursive: true});
      await writeFile(stagedPath, installerBytes);
      return realpath(stagedPath);
    },
  };
  const service = new UpdateService({
    source,
    installer: {
      invocation: () => {
        throw new Error('not used');
      },
      handoff: async () => {
        actions.push('handoff');
      },
    },
    currentVersion: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    cacheDirectory: cache,
  });
  const result = await service.install({
    confirm: () => {
      actions.push('confirm');
      return false;
    },
    beforeHandoff: () => {
      actions.push('stop');
    },
  });
  assert.equal(result.status, 'available');
  assert.deepEqual(actions, ['check', 'stage', 'confirm']);
  await access(stagedPath);
});

test('poller checks immediately and each minute, pauses, and suppresses unchanged state', async () => {
  let checks = 0;
  let updateAvailable = false;
  let scheduled: (() => void) | undefined;
  let milliseconds = 0;
  const states: string[] = [];
  const poller = new UpdatePoller({
    updates: {
      check: async () => {
        checks += 1;
        return updateAvailable
          ? {
              status: 'available',
              version: '0.8.1',
              candidate,
            } as const
          : {status: 'current', version: '0.8.0'} as const;
      },
    },
    onState: (state) => states.push(state.status),
    scheduleInterval: (callback, delay) => {
      scheduled = callback;
      milliseconds = delay;
      return {fake: true} as unknown as NodeJS.Timeout;
    },
    clearInterval: () => undefined,
  });
  poller.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 1);
  assert.equal(milliseconds, 60_000);
  assert.deepEqual(states, ['current']);

  poller.setPaused(true);
  scheduled?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 1, 'polling must pause during staging/installing');

  poller.setPaused(false);
  scheduled?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 2);
  assert.deepEqual(states, ['current'], 'unchanged state must not repaint');

  updateAvailable = true;
  scheduled?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 3);
  assert.deepEqual(
    states,
    ['current', 'available'],
    'a manifest update must appear on the next minute tick',
  );
  poller.stop();
});

test('poller discards an in-flight result when staging pauses or closes it', async () => {
  for (const transition of ['pause', 'stop'] as const) {
    const pending = Promise.withResolvers<{status: 'current'; version: string}>();
    const states: string[] = [];
    const poller = new UpdatePoller({
      updates: {check: () => pending.promise},
      onState: (state) => states.push(state.status),
      scheduleInterval: () => ({fake: true}) as unknown as NodeJS.Timeout,
      clearInterval: () => undefined,
    });
    poller.start();
    if (transition === 'pause') poller.setPaused(true);
    else poller.stop();
    pending.resolve({status: 'current', version: '0.9.0'});
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(states, [], `an in-flight check must honor ${transition}`);
    poller.stop();
  }
});
