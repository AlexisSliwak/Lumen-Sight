import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {materializeActiveWorld} from '../services/active-world.js';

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
