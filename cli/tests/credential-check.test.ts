import assert from 'node:assert/strict';
import test from 'node:test';
import {credentialCheck} from '../services/diagnostics.js';
import {verifySessionProtection, type SessionProtector} from '../services/session-store.js';

test('the sign-in probe only looks up and removes its unique disposable reference', async () => {
  const entries = new Map([['session', 'keep']]);
  const probes = new Set<string>();
  const provider: SessionProtector = {
    protection: 'linux-secret-service',
    async protect(reference, plaintext) {
      assert.match(reference, /^check-/u);
      assert.equal(probes.has(reference), false);
      probes.add(reference);
      entries.set(reference, plaintext);
      return undefined;
    },
    async unprotect(reference) { return entries.get(reference) ?? ''; },
    async delete(reference) { entries.delete(reference); },
  };
  await Promise.all([verifySessionProtection(provider), verifySessionProtection(provider)]);
  assert.deepEqual(await credentialCheck(provider), {ready: true, path: 'linux-secret-service'});
  assert.equal(probes.size, 3);
  assert.deepEqual([...entries], [['session', 'keep']]);
  await assert.rejects(verifySessionProtection({...provider, async unprotect() { return 'wrong'; }}));
  assert.deepEqual([...entries], [['session', 'keep']]);
});

test('the sign-in probe detects password truncation and removes the failed probe', async () => {
  const entries = new Map<string, string>();
  const check = await credentialCheck({
    protection: 'macos-keychain',
    async protect(reference, text) {
      entries.set(reference, text.slice(0, 128));
      return undefined;
    },
    async unprotect(reference) { return entries.get(reference) ?? ''; },
    async delete(reference) { entries.delete(reference); },
  });
  assert.equal(check.ready, false);
  assert.equal(entries.size, 0);
});

test('a missing or locked credential provider blocks sign-in with a safe remedy', async () => {
  for (const fail of ['locked', 'missing', 'lookup', 'delete']) {
    const check = await credentialCheck({
      protection: 'linux-secret-service',
      async protect(_reference, text) {
        if (fail === 'missing' || fail === 'locked') throw new Error('private diagnostic');
        return text;
      },
      async unprotect(_reference, sealed) {
        if (fail === 'lookup') throw new Error('private diagnostic');
        return sealed ?? '';
      },
      async delete() { if (fail === 'delete') throw new Error('private diagnostic'); },
    });
    assert.equal(check.ready, false);
    assert.match(check.detail ?? '', /secret-tool.*unlock/u);
    assert.doesNotMatch(JSON.stringify(check), /private diagnostic/u);
  }
});
