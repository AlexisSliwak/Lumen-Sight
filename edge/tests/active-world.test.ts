import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {materializeActiveWorld, prepareActiveWorld} from '../services/active-world.js';

test('active reconstruction world is isolated from immutable snapshot cache', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-active-world-'));
  try {
    const first = join(directory, 'cache', 'digest-a');
    const second = join(directory, 'cache', 'digest-b');
    mkdirSync(first, {recursive: true});
    mkdirSync(second, {recursive: true});
    writeFileSync(join(first, 'manifest.json'), 'snapshot-a');
    writeFileSync(join(second, 'manifest.json'), 'snapshot-b');

    const active = await materializeActiveWorld(
      join(directory, 'data'),
      'home/with:unsafe-path-characters',
      first,
    );
    writeFileSync(join(active, 'manifest.json'), 'runtime-mutated');
    assert.equal(readFileSync(join(first, 'manifest.json'), 'utf8'), 'snapshot-a');

    const replaced = await materializeActiveWorld(
      join(directory, 'data'),
      'home/with:unsafe-path-characters',
      second,
    );
    assert.equal(replaced, active);
    assert.equal(readFileSync(join(replaced, 'manifest.json'), 'utf8'), 'snapshot-b');
    assert.equal(readFileSync(join(second, 'manifest.json'), 'utf8'), 'snapshot-b');

    assert.equal(
      await materializeActiveWorld(
        join(directory, 'data'),
        'home/with:unsafe-path-characters',
        replaced,
      ),
      replaced,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('prepared world replacement restores the previous files until committed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-prepared-world-'));
  try {
    const original = join(directory, 'original');
    const candidate = join(directory, 'candidate');
    mkdirSync(original);
    mkdirSync(candidate);
    writeFileSync(join(original, 'marker'), 'original');
    writeFileSync(join(candidate, 'marker'), 'candidate');
    const active = await materializeActiveWorld(directory, 'home-1', original);
    const failed = await prepareActiveWorld(directory, 'home-1', candidate);
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'candidate');
    await failed.rollback();
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
    await failed.rollback();

    const committed = await prepareActiveWorld(directory, 'home-1', candidate);
    await committed.commit();
    await committed.rollback();
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'candidate');
    assert.equal(readdirSync(join(directory, 'active-worlds')).length, 1);

    const first = await prepareActiveWorld(directory, 'new-home', candidate);
    await first.rollback();
    assert.equal(readdirSync(join(directory, 'active-worlds')).length, 1);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a transient Windows lock on the staged world cannot lose the previous project', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-active-lock-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const source = join(directory, 'seed');
  mkdirSync(source);
  writeFileSync(join(source, 'marker'), 'prior');
  const target = await materializeActiveWorld(directory, 'home', source);
  writeFileSync(join(source, 'marker'), 'new');
  const original = filesystem.rename;
  let locked = true;
  let permanent = false;
  const rename = t.mock.method(filesystem, 'rename', async (...paths: Parameters<typeof original>) => {
    if ((locked || permanent) && String(paths[0]).includes('.next-')) {
      locked = false;
      throw Object.assign(new Error('Synthetic reader lock'), {code: 'EPERM'});
    }
    await original(...paths);
  });
  syncBuiltinESMExports();
  try {
    const replacement = prepareActiveWorld(directory, 'home', source);
    if (process.platform === 'win32') {
      const prepared = await replacement;
      assert.equal(readFileSync(join(target, 'marker'), 'utf8'), 'new');
      await prepared.rollback();
    } else {
      await assert.rejects(replacement, /Synthetic reader lock/u);
    }
    permanent = true;
    await assert.rejects(prepareActiveWorld(directory, 'home', source), /Synthetic reader lock/u);
    assert.equal(readFileSync(join(target, 'marker'), 'utf8'), 'prior');
    assert.equal(readdirSync(join(directory, 'active-worlds')).length, 1);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a partial world copy leaves the active world intact and a retry can replace it', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-active-partial-copy-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const source = join(directory, 'source');
  mkdirSync(source);
  writeFileSync(join(source, 'marker'), 'old');
  const active = await materializeActiveWorld(directory, 'home', source);
  writeFileSync(join(source, 'marker'), 'new');
  const copy = t.mock.method(filesystem, 'cp', async (_source: string, target: string) => {
    mkdirSync(target);
    writeFileSync(join(target, 'marker'), 'partial copy');
    throw new Error('Synthetic partial copy');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareActiveWorld(directory, 'home', source), /Synthetic partial copy/u);
  } finally {
    copy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(join(directory, 'active-worlds')).length, 1);
  assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'old');
  await materializeActiveWorld(directory, 'home', source);
  assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'new');
});
