import assert from 'node:assert/strict';
import test from 'node:test';
import {isPaddedBase64} from '../services/base64.js';

// The reviewed expression that the table lookup replaced.
const reference = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const expected = (value: string) => value.length % 4 === 0 && reference.test(value);

test('Base64 validation matches the reviewed expression for structured input', () => {
  const cases: readonly (readonly [string, boolean])[] = [
    ['', true], ['TQ==', true], ['TWE=', true], ['TWFu', true], ['+/+/', true], ['TWFuTQ==', true],
    ['TQ', false], ['TQ=', false], ['T', false], ['TWE', false], ['TWFuT', false],
    ['====', false], ['T===', false], ['=TWF', false], ['TW=u', false], ['TQ==TWFu', false], ['TWE=TWE=', false],
    ['TW-_', false], ['TWF ', false], ['TWFu\n', false], ['TWFuTQ=\n', false], ['TQ=\n', false], ['\0\0\0\0', false],
    ['TWFé', false], ['ＴＷＦｕ', false], ['TW😀', false], ['\ud800\ud800\ud800\ud800', false], ['TŁ==', false],
  ];
  for (const [value, valid] of cases) {
    assert.equal(isPaddedBase64(value), valid, JSON.stringify(value));
    assert.equal(expected(value), valid, `reference ${JSON.stringify(value)}`);
  }
});

test('every UTF-16 code unit is accepted exactly where the reviewed expression accepts it', () => {
  for (let code = 0; code <= 0xffff; code += 1) {
    const symbol = String.fromCharCode(code);
    for (const value of [`${symbol}AAA`, `AAA${symbol}`]) {
      if (isPaddedBase64(value) !== expected(value)) assert.fail(`code unit ${code} differs in ${JSON.stringify(value)}`);
    }
  }
});

test('encoded bytes of every length validate and single-character damage is rejected', () => {
  for (let length = 0; length < 260; length += 1) {
    const bytes = Buffer.from(Array.from({length}, (_, index) => (index * 73 + length) % 256));
    const encoded = bytes.toString('base64');
    assert.equal(isPaddedBase64(encoded), true);
    for (const position of [0, encoded.length >> 1, encoded.length - 1]) {
      const damaged = `${encoded.slice(0, Math.max(0, position))}*${encoded.slice(position + 1)}`;
      assert.equal(isPaddedBase64(damaged), expected(damaged));
      assert.equal(isPaddedBase64(damaged), false);
    }
    assert.equal(isPaddedBase64(encoded.slice(0, -1)), length === 0);
  }
});
