import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {dirname, join} from 'node:path';
import test from 'node:test';
import type {ChildProcess, SpawnOptions} from 'node:child_process';
import {ApplicationProcesses, type SpawnProcess} from '../services/processes.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  unreferenced = false;

  unref(): this {
    this.unreferenced = true;
    return this;
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function guide() {
  return {
    stop: async () => undefined,
  } as unknown as ConstructorParameters<typeof ApplicationProcesses>[0]['guide'];
}

test('editor launch uses its payload directory, detaches, and survives desktop exit', async () => {
  const child = new FakeChild();
  const editorPath = join('payload', 'native', 'lumen_editor_native');
  let invocation:
    | {command: string; args: readonly string[]; options: SpawnOptions}
    | undefined;
  const spawnProcess: SpawnProcess = (command, args, options) => {
    invocation = {command, args, options};
    queueMicrotask(() => child.emit('spawn'));
    return child as unknown as ChildProcess;
  };
  const processes = new ApplicationProcesses({
    guide: guide(),
    editorPath,
    spawnProcess,
    editorStartupGraceMilliseconds: 0,
  });

  await processes.launchEditor();
  assert.deepEqual(invocation, {
    command: editorPath,
    args: [],
    options: {
      cwd: dirname(editorPath),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    },
  });
  assert.equal(child.unreferenced, true);
});

test('editor launch reports an immediate native startup failure', async () => {
  const child = new FakeChild();
  const spawnProcess: SpawnProcess = () => {
    queueMicrotask(() => {
      child.emit('spawn');
      child.exitCode = 3;
      child.emit('exit', 3, null);
    });
    return child as unknown as ChildProcess;
  };
  const processes = new ApplicationProcesses({
    guide: guide(),
    editorPath: 'C:\\Lumen\\native\\lumen_editor_native.exe',
    spawnProcess,
    editorStartupGraceMilliseconds: 25,
  });

  await assert.rejects(
    processes.launchEditor(),
    process.platform === 'win32'
      ? /closed during startup \(Windows exit 0x00000003\)/
      : /closed during startup \(exit code 3\)/,
  );
});

test(
  'editor launch explains the Windows incompatible-runtime loader failure',
  {skip: process.platform !== 'win32'},
  async () => {
    const child = new FakeChild();
    const spawnProcess: SpawnProcess = () => {
      queueMicrotask(() => {
        child.emit('spawn');
        child.exitCode = 0xc0000139;
        child.emit('exit', 0xc0000139, null);
      });
      return child as unknown as ChildProcess;
    };
    const processes = new ApplicationProcesses({
      guide: guide(),
      editorPath: 'C:\\Lumen\\native\\lumen_editor_native.exe',
      spawnProcess,
      editorStartupGraceMilliseconds: 25,
    });

    await assert.rejects(
      processes.launchEditor(),
      /incompatible runtime library \(Windows loader 0xC0000139\)/,
    );
  },
);
