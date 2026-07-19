import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {cleanup, render} from 'ink-testing-library';
import {Dashboard} from '../dashboard.js';
import type {DoctorReport} from '../services/diagnostics.js';
import type {ApplicationProcesses} from '../services/processes.js';
import type {
  InstallUpdateOptions,
  UpdateService,
  UpdateState,
} from '../services/update-service.js';

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => cleanup());

const healthyDoctor: DoctorReport = {
  name: 'LumenSight',
  version: '0.8.0',
  platform: 'win32',
  arch: 'x64',
  editor: {path: 'native/lumen_editor_native.exe', ready: true},
  guide: {path: 'guide/index.html', ready: true},
  update: {status: 'current', version: '0.8.0'},
  healthy: true,
  node: {version: '24.0.0', executable: 'node.exe', supported: true},
  updateFeed: {path: 'feed/manifest.json', ready: true},
  directories: {app: 'app', config: 'config', state: 'state', cache: 'cache'},
};

function processes(): ApplicationProcesses {
  return {
    guide: {
      running: false,
      start: async () => 'http://127.0.0.1:4173',
    },
    launchEditor: async () => undefined,
    stopAll: async () => undefined,
  } as unknown as ApplicationProcesses;
}

function updates(
  state: UpdateState,
  onInstall?: () => void,
): UpdateService {
  return {
    check: async () => state,
    install: async (options: InstallUpdateOptions) => {
      if (state.status !== 'available') return state;
      options.onState?.({
        status: 'staging',
        version: state.version,
        progress: {copiedBytes: 1, totalBytes: 1},
      });
      const confirmed = await options.confirm({
        candidate: state.candidate,
        installerPath: 'cache/lumen.msi',
      });
      if (!confirmed) {
        options.onState?.(state);
        return state;
      }
      onInstall?.();
      return {
        status: 'failed',
        reason: 'test stops before installer handoff',
      } as const;
    },
  } as unknown as UpdateService;
}

test('current dashboard renders a grey disabled latest-version update row', async () => {
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  const frame = instance.lastFrame() ?? '';
  assert.match(frame, /Update  Already at the latest version · v0\.8\.0/);
  assert.doesNotMatch(frame, /\u001B\[/);

  for (let index = 0; index < 3; index += 1) {
    instance.stdin.write('\u001B[B');
    await tick();
  }
  assert.match(instance.lastFrame() ?? '', /› Exit/);
  instance.unmount();
});

test('unavailable dashboard disables Update without claiming the install is current', async () => {
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({
        status: 'unavailable',
        reason: 'manifest.json is not present',
      })}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  const frame = instance.lastFrame() ?? '';
  assert.match(frame, /^\s+Update$/m);
  assert.equal(
    frame.match(/Update status unavailable · manifest\.json is not present/g)
      ?.length,
    1,
    'unavailable details belong only in the status area above the menu',
  );
  assert.doesNotMatch(frame, /Already at the latest version/);
  instance.unmount();
});

test('Open Home Model launches the editor and reports visible success', async () => {
  let launches = 0;
  const appProcesses = processes();
  appProcesses.launchEditor = async () => {
    launches += 1;
  };
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  instance.stdin.write('\r');
  await tick();
  assert.equal(launches, 1);
  assert.match(
    instance.lastFrame() ?? '',
    /Home model opened in the native editor\./,
  );
  instance.unmount();
});

test('guide status stays at the top with a green indicator and can be stopped', async () => {
  let running = true;
  let stops = 0;
  const appProcesses = {
    guide: {
      get running() {
        return running;
      },
      get url() {
        return running ? 'http://127.0.0.1:4173' : undefined;
      },
      start: async () => {
        running = true;
        return 'http://127.0.0.1:4173';
      },
      stop: async () => {
        running = false;
        stops += 1;
      },
    },
    launchEditor: async () => undefined,
    stopAll: async () => undefined,
  } as unknown as ApplicationProcesses;
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
    />,
  );
  await tick();

  const runningFrame = instance.lastFrame() ?? '';
  assert.match(
    runningFrame,
    /● Guide running · http:\/\/127\.0\.0\.1:4173/,
  );
  assert.match(runningFrame, /Stop Guide/);

  for (let index = 0; index < 2; index += 1) {
    instance.stdin.write('\u001B[B');
    await tick();
  }
  assert.match(instance.lastFrame() ?? '', /› Stop Guide/);
  instance.stdin.write('\r');
  await tick();

  assert.equal(stops, 1);
  assert.doesNotMatch(instance.lastFrame() ?? '', /● Guide running/);
  assert.match(instance.lastFrame() ?? '', /Guide stopped\./);
  instance.unmount();
});

test('Guide starts the local site and keeps its status visible after opening', async () => {
  let starts = 0;
  const appProcesses = {
    guide: {
      running: false,
      url: undefined,
      start: async () => {
        starts += 1;
        return 'http://127.0.0.1:4321';
      },
      stop: async () => undefined,
    },
    launchEditor: async () => undefined,
    stopAll: async () => undefined,
  } as unknown as ApplicationProcesses;
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates({status: 'current', version: '0.8.0'})}
      processes={appProcesses}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  instance.stdin.write('\u001B[B');
  await tick();
  instance.stdin.write('\r');
  await tick();
  await tick();

  assert.equal(starts, 1);
  assert.match(
    instance.lastFrame() ?? '',
    /● Guide running · http:\/\/127\.0\.0\.1:4321/,
  );
  instance.unmount();
});

test('available update is announced and requires dashboard confirmation', async () => {
  let installed = false;
  const state: UpdateState = {
    status: 'available',
    version: '0.8.1',
    candidate: {
      version: '0.8.1',
      sourcePath: 'feed/lumen.msi',
      artifact: {
        platform: 'win32',
        arch: 'x64',
        kind: 'msi',
        path: 'lumen.msi',
        size: 1,
        sha256: '0'.repeat(64),
      },
    },
  };
  const instance = render(
    <Dashboard
      version="0.8.0"
      updates={updates(state, () => {
        installed = true;
      })}
      processes={processes()}
      diagnostics={async () => healthyDoctor}
      noColor
    />,
  );
  await tick();
  assert.match(instance.lastFrame() ?? '', /Update available · v0\.8\.1/);

  for (let index = 0; index < 3; index += 1) {
    instance.stdin.write('\u001B[B');
    await tick();
  }
  instance.stdin.write('\r');
  await tick();
  assert.match(instance.lastFrame() ?? '', /Install v0\.8\.1\?/);
  assert.equal(installed, false);

  instance.stdin.write('n');
  await tick();
  assert.equal(installed, false);
  assert.match(instance.lastFrame() ?? '', /Update cancelled/);
  instance.unmount();
});
