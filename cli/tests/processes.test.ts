import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {dirname, join} from 'node:path';
import test from 'node:test';
import fs from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {PassThrough} from 'node:stream';
import type {ChildProcess, SpawnOptions} from 'node:child_process';
import {ApplicationProcesses, GuideServer, type SpawnProcess} from '../services/processes.js';

test('guide read failures return an error and leave the server available', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-guide-read-'));
  await writeFile(join(directory, 'index.html'), 'Healthy guide');
  const server = new GuideServer(directory, {preferredPort: 0});
  try {
    const url = await server.start(false);
    const original = fs.createReadStream;
    const failed = new PassThrough();
    const mocked = context.mock.method(fs, 'createReadStream', () => {
      queueMicrotask(() => failed.destroy(new Error('Read failed')));
      return failed;
    });
    const response = await fetch(url);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'Unable to read guide');
    mocked.mock.restore();
    assert.equal(fs.createReadStream, original);
    assert.equal(await (await fetch(url)).text(), 'Healthy guide');
  } finally {
    await server.stop();
    await rm(directory, {recursive: true, force: true});
  }
});

test('a pending start finishes before stop and failed starts can be retried', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-guide-lifecycle-'));
  const server = new GuideServer(directory, {preferredPort: 0});
  try {
    await assert.rejects(server.start(false));
    await writeFile(join(directory, 'index.html'), 'Guide');
    const starting = server.start(false);
    const stopping = server.stop();
    const url = await starting;
    await stopping;
    assert.equal(server.running, false);
    await assert.rejects(fetch(url));
    const [first, second] = await Promise.all([server.start(false), server.start(false)]);
    assert.equal(first, second);
    assert.equal(await (await fetch(first)).text(), 'Guide');
  } finally {
    await server.stop();
    await rm(directory, {recursive: true, force: true});
  }
});

test('guide HEAD requests return asset headers without opening a body stream', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-guide-head-'));
  await writeFile(join(directory, 'index.html'), 'Guide');
  await writeFile(join(directory, 'image.png'), 'sample');
  const server = new GuideServer(directory, {preferredPort: 0});
  try {
    const url = await server.start(false);
    const reader = context.mock.method(fs, 'createReadStream');
    const head = await fetch(url + '/image.png', {method: 'HEAD'});
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), 'image/png');
    assert.equal(await head.text(), '');
    assert.equal(reader.mock.callCount(), 0);
    const get = await fetch(url + '/image.png');
    assert.equal(get.headers.get('content-type'), head.headers.get('content-type'));
    assert.equal(await get.text(), 'sample');
    assert.equal(reader.mock.callCount(), 1);
    assert.equal((await fetch(url + '/missing', {method: 'HEAD'})).status, 404);
  } finally {
    await server.stop();
    await rm(directory, {recursive: true, force: true});
  }
});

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

test('editor launch uses its payload directory, detaches, and survives CLI exit', async () => {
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
  assert.equal(processes.editorOpen, true);
  child.emit('exit', 0, null);
  assert.equal(processes.editorOpen, false);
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
