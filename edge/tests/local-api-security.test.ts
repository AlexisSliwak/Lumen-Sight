import assert from 'node:assert/strict';
import test from 'node:test';
import {assertSecureLocalApiBinding} from '../services/local-api-security.js';

test('plaintext edge API is loopback-only while TLS may bind to the LAN', () => {
  assert.doesNotThrow(() => assertSecureLocalApiBinding('127.0.0.1', false));
  assert.doesNotThrow(() => assertSecureLocalApiBinding('::1', false));
  assert.throws(
    () => assertSecureLocalApiBinding('0.0.0.0', false),
    /only when TLS/iu,
  );
  assert.doesNotThrow(() => assertSecureLocalApiBinding('0.0.0.0', true));
});
