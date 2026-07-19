import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {runCli, type CliDependencies} from '../application.js';
import type {DoctorReport} from '../services/diagnostics.js';
import type {ApplicationProcesses} from '../services/processes.js';
import type {UpdateService} from '../services/update-service.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, {recursive: true, force: true})),
  );
});

function terminalStream(tty: boolean): NodeJS.ReadStream & NodeJS.WriteStream {
  const stream = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
  };
  stream.isTTY = tty;
  stream.columns = 100;
  return stream as unknown as NodeJS.ReadStream & NodeJS.WriteStream;
}

function content(stream: NodeJS.ReadableStream): string {
  return (stream as PassThrough).read()?.toString() ?? '';
}

async function dependencies(): Promise<CliDependencies> {
  const root = await mkdtemp(join(tmpdir(), 'lumen-application-'));
  roots.push(root);
  const guide = join(root, 'guide');
  const editor = join(root, 'native', 'lumen_editor_native.exe');
  await mkdir(join(root, 'native'), {recursive: true});
  await mkdir(guide, {recursive: true});
  await writeFile(editor, 'editor');
  await writeFile(join(guide, 'index.html'), '<!doctype html>');
  const stdout = terminalStream(false);
  const stderr = terminalStream(false);
  const updateState = {status: 'current', version: '0.8.0'} as const;
  const updates = {
    check: async () => updateState,
  } as unknown as UpdateService;
  const healthy: DoctorReport = {
    name: 'LumenSight',
    version: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    editor: {path: editor, ready: true},
    guide: {path: join(guide, 'index.html'), ready: true},
    update: updateState,
    healthy: true,
    node: {version: '24.0.0', executable: 'node.exe', supported: true},
    updateFeed: {path: join(root, 'feed', 'manifest.json'), ready: false},
    directories: {app: root, config: 'config', state: 'state', cache: 'cache'},
  };
  return {
    version: '0.8.0',
    platform: 'win32',
    arch: 'x64',
    paths: {
      appRoot: root,
      cache: join(root, 'cache'),
      config: join(root, 'config'),
      state: join(root, 'state'),
      updateFeed: join(root, 'feed'),
      guide,
      editor,
    },
    updates,
    processes: {
      guide: {},
      launchEditor: async () => undefined,
      stopAll: async () => undefined,
    } as unknown as ApplicationProcesses,
    stdin: terminalStream(false),
    stdout,
    stderr,
    environment: {},
    collectDoctor: async () => healthy,
  };
}

test('Commander exposes production subcommands and rejects removed build flags', async () => {
  const helpDependencies = await dependencies();
  assert.equal(await runCli(['--help'], helpDependencies), 0);
  const help = content(helpDependencies.stdout);
  for (const command of ['status', 'doctor', 'update', 'editor', 'guide']) {
    assert.match(help, new RegExp(`\\b${command}\\b`));
  }

  const removed = await dependencies();
  assert.equal(await runCli(['--build'], removed), 2);
  assert.match(content(removed.stderr), /unknown option '--build'/);
});

test('non-TTY root prints one status summary and command guidance', async () => {
  const deps = await dependencies();
  assert.equal(await runCli([], deps), 0);
  const output = content(deps.stdout);
  assert.match(output, /LumenSight v0\.8\.0/);
  assert.match(output, /Commands: status, doctor, update, editor, guide/);
  assert.doesNotMatch(output, /\u001B\[/);
});

test('status and doctor JSON are stable and machine-readable', async () => {
  const statusDependencies = await dependencies();
  assert.equal(await runCli(['status', '--json'], statusDependencies), 0);
  const status = JSON.parse(content(statusDependencies.stdout)) as {
    version: string;
    update: {status: string};
  };
  assert.equal(status.version, '0.8.0');
  assert.equal(status.update.status, 'current');

  const doctorDependencies = await dependencies();
  assert.equal(await runCli(['doctor', '--json'], doctorDependencies), 0);
  const doctor = JSON.parse(content(doctorDependencies.stdout)) as {
    healthy: boolean;
    updateFeed: {ready: boolean};
  };
  assert.equal(doctor.healthy, true);
  assert.equal(doctor.updateFeed.ready, false);
});
