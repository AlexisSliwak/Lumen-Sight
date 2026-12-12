import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';

const helper = process.argv[2];
assert.ok(helper, 'Pass the built Keychain helper executable.');
const reference = randomUUID();
const empty = Buffer.alloc(0);

function invoke(operation, {account = reference, input = empty, status = 0, output = empty} = {}) {
  const child = spawnSync(helper, [operation, account], {
    input, timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.ifError(child.error);
  assert.equal(child.status, status, `Unexpected exit from ${operation}.`);
  assert.equal(child.stderr.length, 0, 'The helper must not emit diagnostics.');
  assert.ok(child.stdout.equals(output), `Unexpected bytes from ${operation}.`);
}

invoke('unknown', {status: 2});
invoke('lookup', {account: 'invalid-reference', status: 2});
invoke('store', {status: 1});
invoke('store', {input: Buffer.alloc(8 * 1024 * 1024 + 1), status: 1});
invoke('lookup', {status: 1});
const bytes = Buffer.concat([randomBytes(2048), Buffer.from([0, 0xff, 13, 10])]);
invoke('store', {input: bytes});
try {
  invoke('lookup', {output: bytes});
  invoke('store', {input: randomBytes(256), status: 1});
  invoke('delete', {input: Buffer.from('unexpected'), status: 2});
  invoke('lookup', {output: bytes});
} finally {
  invoke('delete');
}
invoke('lookup', {status: 1});
invoke('delete');
