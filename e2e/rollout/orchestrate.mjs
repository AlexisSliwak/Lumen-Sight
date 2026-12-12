#!/usr/bin/env node

import {randomBytes} from 'node:crypto';
import {lstat, mkdir, rm, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const composeFile = resolve(here, 'compose.yml');
const projectName = process.env.COMPOSE_PROJECT_NAME || 'lumensight-rollout-e2e';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectName))
  throw new Error('Use a lowercase Compose project name with letters, digits, hyphens or underscores.');
const runtimeRoot = resolve(here, '.runtime');
const runtimeDirectory = resolve(runtimeRoot, 'project-' + projectName);
const keepStack = process.env.LUMEN_E2E_KEEP_STACK === '1';
const composeEnvironment = {
  ...process.env,
  COMPOSE_PROJECT_NAME: projectName,
  LUMEN_E2E_UID:
    typeof process.getuid === 'function' ? String(process.getuid()) : '10002',
  LUMEN_E2E_GID:
    typeof process.getgid === 'function' ? String(process.getgid()) : '10002',
};

let cancelled = false;
let activeChild;
let cleaningUp = false;
let ownsRuntime = false;
function assertRunning() {
  if (cancelled) throw new Error('Rollout E2E was cancelled.');
}

async function command(arguments_, options = {}) {
  if (!options.cleanup) assertRunning();
  await new Promise((resolveCommand, rejectCommand) => {
    const child = spawn('docker', arguments_, {
      cwd: here,
      env: composeEnvironment,
      stdio: options.quiet ? 'ignore' : 'inherit',
      windowsHide: true,
    });
    activeChild = child;
    const clearChild = () => {
      if (activeChild === child) activeChild = undefined;
    };
    child.once('error', (error) => {
      clearChild();
      rejectCommand(error);
    });
    child.once('exit', (code, signal) => {
      clearChild();
      if (cancelled && !options.cleanup) {
        rejectCommand(new Error('Rollout E2E was cancelled.'));
        return;
      }
      if (code === 0) {
        resolveCommand();
        return;
      }
      rejectCommand(
        new Error(
          `Docker ${arguments_[0] === 'compose' ? 'compose ' + arguments_[3] : arguments_[0]} failed (${signal ?? String(code ?? 'unknown')}).`,
        ),
      );
    });
  });
}

const compose = (...arguments_) =>
  command(['compose', '--file', composeFile, ...arguments_]);

async function cleanup() {
  cleaningUp = true;
  if (ownsRuntime && !keepStack) {
    await command(['compose', '--file', composeFile,
      'down', '--volumes', '--remove-orphans'], {cleanup: true});
    await rm(runtimeDirectory, {recursive: true, force: true});
  }
}

const stop = () => {
  if (cancelled) return;
  cancelled = true;
  process.exitCode = 130;
  // Let the command settle before the single finally cleanup removes its data.
  // A second signal must not interrupt that cleanup command.
  if (!cleaningUp) activeChild?.kill();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

let phaseError;
try {
  await command(['info'], {quiet: true});
  await mkdir(runtimeRoot, {recursive: true});
  if (!(await lstat(runtimeRoot)).isDirectory())
    throw new Error('Rollout runtime root must be a directory in the checkout.');
  await compose('down', '--volumes', '--remove-orphans');
  assertRunning();
  await rm(runtimeDirectory, {recursive: true, force: true});
  await mkdir(runtimeDirectory, {recursive: true});
  ownsRuntime = true;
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

} catch (error) {
  if (!cancelled) phaseError = error;
} finally {
  try {
    await cleanup();
  } catch (error) {
    if (phaseError) throw new AggregateError([phaseError, error], 'Rollout and cleanup both failed.');
    if (!cancelled) throw error;
    console.error(error);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
if (phaseError) throw phaseError;
if (!cancelled) {
  process.stdout.write(
    'LumenSight rollout E2E passed: durable restart, edge outbox recovery, CLI, mobile, and editor agree.\n',
  );
}
