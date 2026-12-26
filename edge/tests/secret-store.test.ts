import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {SecretStore} from '../services/secret-store.js';

test('normal and activation reads agree, reject damaged files and preserve a usable credential on oversized rotation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-secret-readiness-'));
  t.after(async () => { await rm(directory, {recursive:true, force:true}); });
  const secrets = new SecretStore(directory, Buffer.alloc(32, 3).toString('base64'));
  const path = join(directory, 'source.secret');
  await secrets.set('source', 'original');
  const tooLarge = 'x'.repeat(1024 * 1024 + 1);
  await assert.rejects(secrets.set('source', tooLarge), /storage limit/u);
  assert.equal(secrets.readForActivation('source'), 'original');
  assert.equal(await secrets.get('source'), 'original');
  for (const content of [tooLarge, '{}', '{"nonce":"","tag":"","ciphertext":""}']) {
    await writeFile(path, content);
    assert.throws(() => secrets.readForActivation('source'), /storage limit|Invalid local secret/u);
    await assert.rejects(secrets.get('source'), /storage limit|Invalid local secret/u);
  }
});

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
