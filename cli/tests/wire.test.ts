import assert from 'node:assert/strict';
import test from 'node:test';
import {fromWire, toWire, toWireJson} from '../../shared/wire.js';

test('wire conversion preserves repeated record fields and independent directions', () => {
  const local = {homeId: 'home', lights: Array.from({length: 1024}, (_,index) => ({
    lightId: String(index), desiredOn: index % 2 === 0, zoneIds: ['zone'],
    lastReason: {observedAt: null, relatedCameraId: 'camera'},
  }))};
  const wire = {home_id: 'home', lights: local.lights.map((light) => ({
    light_id: light.lightId, desired_on: light.desiredOn, zone_ids: ['zone'],
    last_reason: {observed_at: null, related_camera_id: 'camera'},
  }))};
  assert.deepEqual(toWire(local), wire);
  assert.deepEqual(fromWire(wire), local);
  assert.deepEqual(toWire(local), wire);
});

test('wire conversion still converts arbitrary keys beyond the bounded memo', () => {
  const local = Object.fromEntries(Array.from({length: 1000}, (_,index) => [
    `fieldName${index}`, {nestedValue: index, '': 'empty'},
  ]));
  const wire = Object.fromEntries(Array.from({length: 1000}, (_,index) => [
    `field_name${index}`, {nested_value: index, '': 'empty'},
  ]));
  assert.deepEqual(toWire([local, local]), [wire, wire]);
  assert.deepEqual(fromWire([wire, wire]), [local, local]);
});

test('wire key collisions keep insertion order and prototype-like own properties', () => {
  const value: unknown = JSON.parse('{"someKey":1,"some_key":2,"__proto__":{"nestedKey":3},"constructor":4, "":5}');
  const expected: unknown = JSON.parse('{"some_key":2,"__proto__":{"nested_key":3},"constructor":4, "":5}');
  assert.deepEqual(toWire(value), expected);
  assert.deepEqual(toWire({some_key: 1, someKey: 2}), {some_key: 2});
  assert.deepEqual(fromWire({some_key: 1, someKey: 2}), {someKey: 2});
  // Preserve the existing inverse conversion of underscore-prefixed keys.
  assert.deepEqual(fromWire(value), {
    someKey: 2, _Proto__: {nestedKey: 3}, constructor: 4, '': 5,
  });
  assert.equal(Object.getPrototypeOf(toWire(value)), Object.prototype);
});

test('wire conversion preserves scalar, Date and byte values without mutating input', () => {
  const date = new Date('2026-09-14T00:00:00Z');
  const bytes = new Uint8Array([1, 2, 3]);
  const nested = {seenAt: date, frameBytes: bytes};
  const input = [nested, nested, null, undefined, true, 42, 'someKey'];
  const output = toWire(input);
  assert.ok(Array.isArray(output));
  assert.deepEqual(output, [{seen_at: date, frame_bytes: bytes},
    {seen_at: date, frame_bytes: bytes}, null, undefined, true, 42, 'someKey']);
  assert.notEqual(output[0], output[1]);
  const first = output[0];
  assert.ok(first && typeof first === 'object');
  assert.equal(first.seen_at, date);
  assert.equal(first.frame_bytes, bytes);
  assert.deepEqual(nested, {seenAt: date, frameBytes: bytes});
});

test('field names shared across calls stay correct while arbitrary keys fill the cache', () => {
  const record = {homeId: 'home', configRevision: 1};
  const wire = {home_id: 'home', config_revision: 1};
  for (let call = 0; call < 5; ++call) {
    // Each call alone exceeds the bound, and the directions must not mix.
    const keys = Array.from({length: 300}, (_, index) => `call${call}Key${index}`);
    const converted = keys.map(key => key.replace('Key', '_key'));
    assert.deepEqual(Object.keys(toWire(Object.fromEntries(keys.map(key => [key, 1]))) ?? {}), converted);
    assert.deepEqual(Object.keys(fromWire(Object.fromEntries(converted.map(key => [key, 1]))) ?? {}), keys);
    assert.deepEqual(toWire(record), wire);
    assert.deepEqual(fromWire(wire), record);
    assert.deepEqual(fromWire(record), record);
    assert.deepEqual(toWire(wire), wire);
  }
  const long = `${'x'.repeat(5_000)}Key`;
  assert.deepEqual(toWire({[long]: 1}), {[`${'x'.repeat(5_000)}_key`]: 1});
});

test('cached prototype-like keys never reach an inherited setter', () => {
  const hostile: unknown = JSON.parse('{"__proto__":{"isOwner":true},"constructor":1,"toString":2,"hasOwnProperty":3}');
  for (let call = 0; call < 2; ++call) {
    const output = toWireJson(hostile);
    assert.ok(output && typeof output === 'object');
    assert.equal(Object.getPrototypeOf(output), Object.prototype);
    assert.equal(Reflect.get({}, 'is_owner'), undefined);
    assert.deepEqual(Object.keys(output), ['__proto__', 'constructor', 'to_string', 'has_own_property']);
    assert.deepEqual(Object.getOwnPropertyDescriptor(output, '__proto__')?.value, {is_owner: true});
  }
});
