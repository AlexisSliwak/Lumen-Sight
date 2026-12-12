import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {SessionStore} from '../cli/services/session-store.ts';

const [executable] = process.argv.slice(2);
if (!executable) throw new Error('Expected native session lock probe executable.');
const temporary = await mkdtemp(join(tmpdir(), 'lumen-native-session-lock-'));
const session = join(temporary, 'session.json');
const children = new Set();
function probe() {
  const child = spawn(executable, ['--session-lock-probe', session], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  let acquired = false;
  const closed = new Promise((resolve) => child.once('close', resolve));
  const ready = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.stdout.on('data', (bytes) => {
      output += bytes;
      if (!acquired && output.includes('session lock acquired')) {
        acquired = true;
        resolve();
      }
    });
    child.stderr.resume();
    child.once('close', () => {
      children.delete(child);
      if (!acquired) reject(new Error('Native session lock exited without acquiring.'));
    });
  });
  return {child, ready, closed, acquired: () => acquired};
}
try {
  const holder = probe();
  await holder.ready;
  const waiter = probe();
  await delay(150);
  if (waiter.acquired()) throw new Error('Two live processes acquired the same session lock.');
  holder.child.kill();
  await holder.closed;
  await waiter.ready;
  waiter.child.stdin.end();
  await waiter.closed;

  // Empty-directory crash cleanup is safe on Windows as well as POSIX.
  await mkdir(`${session}.lock`);
  const emptyRecovery = probe();
  await emptyRecovery.ready;
  emptyRecovery.child.kill();
  await emptyRecovery.closed;
  const racers = Array.from({length: 6}, () => probe());
  let active = 0;
  await Promise.all(racers.map(async (racer) => {
    await racer.ready;
    if (++active !== 1) throw new Error('Concurrent stale-lock reapers broke exclusion.');
    const markers = await readdir(`${session}.lock`);
    if (markers.length !== 1 || !markers[0].startsWith(`owner-${racer.child.pid}-`)) {
      throw new Error('Native owner marker did not match the exclusive holder.');
    }
    await delay(25);
    active--;
    racer.child.stdin.end();
    await racer.closed;
  }));
  let releaseProvider;
  let providerStarted;
  const providerReady = new Promise(resolve => {providerStarted = resolve;});
  const providerGate = new Promise(resolve => {releaseProvider = resolve;});
  const store = new SessionStore(session, {
    protection: 'windows-dpapi-current-user',
    async protect(_reference, plaintext) {
      providerStarted();
      await providerGate;
      return Buffer.from(plaintext).toString('base64');
    },
    async unprotect(_reference, protectedPayload) {
      return Buffer.from(protectedPayload, 'base64').toString('utf8');
    },
  });
  const saving = store.save({endpoint: 'https://synthetic.invalid'});
  await providerReady;
  const nativeWaiter = probe();
  await delay(150);
  if (nativeWaiter.acquired()) throw new Error('Native lock ignored the CLI provider transaction.');
  releaseProvider();
  await saving;
  await nativeWaiter.ready;
  let readFinished = false;
  const reading = store.load('https://synthetic.invalid').then(value => {
    readFinished = true;
    return value;
  });
  await delay(150);
  if (readFinished) throw new Error('CLI session read ignored the live native lock.');
  nativeWaiter.child.kill();
  await nativeWaiter.closed;
  if ((await reading).endpoint !== 'https://synthetic.invalid') {
    throw new Error('CLI failed to recover the crashed native lock.');
  }
  console.log('Native session lock exclusion, crash recovery, and concurrent reaping passed.');
} finally {
  for (const child of children) child.kill();
  await Promise.all([...children].map(child => new Promise(resolve => child.once('close', resolve))));
  await rm(temporary, {recursive: true, force: true});
}
