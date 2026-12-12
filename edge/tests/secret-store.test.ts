import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {SecretStore} from '../services/secret-store.js';

test('failed secret publication preserves the previous decryptable credential', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-secret-atomic-'));
  const secrets = new SecretStore(directory, Buffer.alloc(32, 3).toString('base64'));
  try {
    await secrets.set('identity', 'previous-private-credential');
    const before = await readFile(join(directory, 'identity.secret'));
    const mocked = t.mock.method(filesystem, 'rename', async () => {
      throw new Error('Synthetic publication failure');
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(secrets.set('identity', 'replacement-private-credential'), /Synthetic publication failure/u);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await readFile(join(directory, 'identity.secret')), before);
    assert.equal(await secrets.get('identity'), 'previous-private-credential');
    assert.deepEqual(await readdir(directory), ['identity.secret']);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('concurrent secret rotations publish complete envelopes to concurrent readers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-secret-readers-'));
  const secrets = new SecretStore(directory, Buffer.alloc(32, 5).toString('base64'));
  const values = Array.from({length: 12}, (_, index) => `credential-${index}-${'x'.repeat(100_000)}`);
  try {
    const initial = values[0];
    assert.ok(initial);
    await secrets.set('camera', initial);
    const writes = values.map((value) => secrets.set('camera', value));
    const reads = Array.from({length: 20}, async () => {
      assert.ok(values.includes(await secrets.get('camera')));
    });
    await Promise.all([...writes, ...reads]);
    assert.ok(values.includes(await secrets.get('camera')));
    assert.deepEqual(await readdir(directory), ['camera.secret']);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
