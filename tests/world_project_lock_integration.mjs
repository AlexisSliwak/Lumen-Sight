import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmod, mkdtemp, readdir, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const [executable] = process.argv.slice(2);
if (!executable) throw new Error('Expected world project lock probe executable.');
const temporary = await mkdtemp(join(tmpdir(), 'lumen-world-lock-'));
const project = join(temporary, 'world.lumenworld');
const otherProject = join(temporary, 'other.lumenworld');
const children = new Set();

function probe(operation, path = project) {
  const child = spawn(executable, [operation, path], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  let errors = '';
  let closed = false;
  child.stdout.on('data', bytes => {output += bytes;});
  child.stderr.on('data', bytes => {errors += bytes;});
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      closed = true;
      children.delete(child);
      resolve({code, errors});
    });
  });
  const waitFor = async text => {
    const deadline = Date.now() + 10_000;
    while (!output.includes(text)) {
      if (closed || Date.now() >= deadline) {
        throw new Error(`Probe did not reach ${text}: ${errors}`);
      }
      await delay(10);
    }
  };
  return {child, done, waitFor, completed: () => output.includes('completed')};
}

async function successful(probeResult) {
  const {code, errors} = await probeResult.done;
  assert.equal(code, 0, errors);
}

try {
  await successful(probe('save'));
  await successful(probe('save', otherProject));
  const originalFiles = await readdir(project);
  for (const operation of ['load', 'schema', 'save']) {
    const holder = probe('hold');
    await holder.waitFor('held');
    // Alias resolves to the same directory identity.
    const waiter = probe(operation, `${project}/.`);
    await waiter.waitFor('started');
    await delay(150);
    assert.equal(waiter.completed(), false, `${operation} bypassed the active writer`);
    assert.equal((await stat(join(project, '.save-journal'))).isDirectory(), true);
    // An unrelated project's lock must not block in another process.
    await successful(probe('load', otherProject));
    holder.child.stdin.end('\n');
    await successful(holder);
    await successful(waiter);
    assert.deepEqual(await readdir(project), originalFiles);
  }

  const crashed = probe('hold');
  await crashed.waitFor('held');
  const reader = probe('load');
  await reader.waitFor('started');
  await delay(150);
  assert.equal(reader.completed(), false);
  crashed.child.kill();
  await crashed.done;
  await successful(reader);
  assert.deepEqual(await readdir(project), originalFiles);

  // Locking must not need a newly writable file inside an existing project.
  if (process.platform !== 'win32') await chmod(project, 0o555);
  try {
    await successful(probe('load'));
    await successful(probe('schema'));
    assert.deepEqual(await readdir(project), originalFiles);
  } finally {
    if (process.platform !== 'win32') await chmod(project, 0o755);
  }
  console.log('World project reader/writer exclusion, crash release and read-only loading passed.');
} finally {
  const remaining = [...children];
  const closed = remaining.map(child => new Promise(resolve => child.once('close', resolve)));
  for (const child of remaining) child.kill();
  await Promise.all(closed);
  await rm(temporary, {recursive: true, force: true});
}
