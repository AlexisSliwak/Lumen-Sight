import assert from 'node:assert/strict';
import {argon2Sync} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {hashPassword, verifyPassword, type PasswordHash} from '../security.js';

test('asynchronous password derivation preserves legacy hashes and exact password bytes', async () => {
  const password = '  audit-only password  ';
  const nonce = Buffer.alloc(16, 7);
  const legacy: PasswordHash = {algorithm: 'argon2id', salt: nonce.toString('base64url'),
    memory: 19_456, passes: 3, parallelism: 2,
    digest: argon2Sync('argon2id', {message: password, nonce, memory: 19_456,
      passes: 3, parallelism: 2, tagLength: 32}).toString('base64url')};
  assert.equal(await verifyPassword(password, legacy), true);
  assert.equal(await verifyPassword(password.trim(), legacy), false);
  assert.equal(await verifyPassword('incorrect password', legacy), false);
  const created = await hashPassword(password);
  assert.equal(argon2Sync('argon2id', {message: password,
    nonce: Buffer.from(created.salt, 'base64url'), memory: created.memory,
    passes: created.passes, parallelism: created.parallelism, tagLength: 32})
    .toString('base64url'), created.digest);
  assert.equal(await verifyPassword(password, created), true);
  assert.notEqual(created.salt, (await hashPassword(password)).salt);
});

test('password work permits timer progress and invalid inputs reject', async () => {
  let progressed = false;
  const tick = delay(0).then(() => {progressed = true;});
  await hashPassword('audit-only password');
  assert.equal(progressed, true, 'Password work must yield the server event loop');
  await tick;
  await assert.rejects(hashPassword('short'), /at least 12/);
  await assert.rejects(verifyPassword('audit-only password', {algorithm: 'argon2id',
    salt: '', digest: '', memory: 19_456, passes: 3, parallelism: 2}));
});
