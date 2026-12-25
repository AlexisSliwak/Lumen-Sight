#!/usr/bin/env node

import {randomBytes} from 'node:crypto';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const composeFile = resolve(here, 'compose.yml');
const runtimeDirectory = resolve(here, '.runtime');
const keepStack = process.env.LUMEN_E2E_KEEP_STACK === '1';
const composeEnvironment = {
  ...process.env,
  LUMEN_E2E_UID:
    typeof process.getuid === 'function' ? String(process.getuid()) : '10002',
  LUMEN_E2E_GID:
    typeof process.getgid === 'function' ? String(process.getgid()) : '10002',
};

async function command(arguments_, options = {}) {
  await new Promise((resolveCommand, rejectCommand) => {
    const child = spawn('docker', arguments_, {
      cwd: here,
      env: composeEnvironment,
      stdio: options.quiet ? 'ignore' : 'inherit',
      windowsHide: true,
    });
    child.once('error', rejectCommand);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveCommand();
        return;
      }
      rejectCommand(
        new Error(
          `Docker command failed (${signal ?? String(code ?? 'unknown')}).`,
        ),
      );
    });
  });
}

const compose = (...arguments_) =>
  command(['compose', '--file', composeFile, ...arguments_]);

async function cleanup() {
  if (!keepStack) {
    await compose('down', '--volumes', '--remove-orphans').catch(() => {});
    await rm(runtimeDirectory, {recursive: true, force: true});
  }
}

let completed = false;
const stop = async () => {
  await cleanup();
  if (!completed) process.exitCode = 130;
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());

try {
  await command(['info'], {quiet: true});
  await compose('down', '--volumes', '--remove-orphans').catch(() => {});
  await rm(runtimeDirectory, {recursive: true, force: true});
  await mkdir(runtimeDirectory, {recursive: true});
  await writeFile(resolve(runtimeDirectory, 'state.key'), randomBytes(32), {
    mode: 0o600,
  });

  await compose('build', 'control-plane', 'rollout-test');
  await compose(
    'up',
    '--detach',
    '--wait',
    'control-plane',
  );
  await compose('run', '--rm', '--no-deps', 'rollout-test', 'bootstrap');

  await compose('stop', 'control-plane');
  await compose('run', '--rm', '--no-deps', 'rollout-test', 'offline');

  await compose('up', '--detach', '--wait', 'control-plane');
  await compose('run', '--rm', '--no-deps', 'rollout-test', 'recover');

  completed = true;
  process.stdout.write(
    'LumenSight rollout E2E passed: durable restart, edge outbox recovery, desktop, mobile, and editor agree.\n',
  );
} finally {
  await cleanup();
}
