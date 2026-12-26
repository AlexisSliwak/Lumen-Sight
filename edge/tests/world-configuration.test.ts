import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {loadActiveWorldConfiguration} from '../services/world-configuration.js';

const managed = [
  'property 1 0 3 1 3 0 0 0 5 0 0 0 0 5',
  'section "entry" "Entry" 0 3 indoor covered direct_visibility_only "floor-1" 1 600000 3 0 0 0 5 0 0 0 0 5',
  'camera "camera-1" 0 2 0 0 0 0 640 480 500 500 320 240 "camera-1" calibrated -1 0 -1 1 3 5 0 0',
  'zone "zone-entry" 0 0 0 5 3 5 general 0 5000 "entry" 1 1 "fixture-1"',
  'fixture "fixture-1" "Entry light" "light.entry" indoor 0 1 auto 1 "zone-entry"',
  '',
].join('\n');

test('active world activation metadata is read from checksummed schema-v3 records', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-config-'));
  try {
    writeFileSync(
      join(directory, 'manifest.json'),
      JSON.stringify({
        schema_version: 3,
        checksums: {'managed.lmc': fnv1a64(Buffer.from(managed))},
      }),
    );
    writeFileSync(join(directory, 'managed.lmc'), managed);
    const configuration = await loadActiveWorldConfiguration(directory);
    assert.equal(configuration.propertyBoundaryConfirmed, true);
    assert.deepEqual(configuration.sections.map((section) => section.id), [
      'entry',
    ]);
    assert.deepEqual(configuration.cameras, [{
      id: 'camera-1',
      position: [0, 2, 0],
      sourceBindingId: 'camera-1',
      calibration: 'calibrated',
    }]);
    assert.deepEqual(configuration.sections[0]?.polygon, [[0, 0, 0], [5, 0, 0], [0, 0, 5]]);
    assert.equal(configuration.sections[0]?.floorId, 'floor-1');
    assert.deepEqual(configuration.zones[0]?.max, [5, 3, 5]);
    assert.equal(configuration.zones[0]?.offDelayMs, 5000);
    assert.deepEqual(configuration.zones[0]?.fixtureIds, ['fixture-1']);
    assert.deepEqual(configuration.fixtures[0]?.zoneIds, ['zone-entry']);

    mkdirSync(join(directory, '.save-journal'));
    await assert.rejects(loadActiveWorldConfiguration(directory), /unfinished save journal/u);
    rmSync(join(directory, '.save-journal'), {recursive: true});

    writeFileSync(
      join(directory, 'manifest.json'),
      JSON.stringify({
        schema_version: 3,
        checksums: {'managed.lmc': '0000000000000000'},
      }),
    );
    await assert.rejects(
      loadActiveWorldConfiguration(directory),
      /checksum validation/iu,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

function fnv1a64(value: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of value) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}


test('world checksum agrees with the original 64-bit format for UTF8 and large records', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-checksum-'));
  try {
    for (const length of [0, 1, 31, 255, 4096, 1024 * 1024]) {
      const label = Array.from({length}, (_, index) => String.fromCharCode(0x400 + (index * 17 % 256))).join('');
      const bytes = Buffer.from('section "section" "' + label + '" 0 3 indoor covered direct_visibility_only "floor" 1 600000 0\n');
      const manifest = Buffer.from(JSON.stringify({schema_version: 3, checksums: {'managed.lmc': originalChecksum(bytes)}}));
      writeFileSync(join(directory, 'manifest.json'), manifest);
      writeFileSync(join(directory, 'managed.lmc'), bytes);
      const configuration = await loadActiveWorldConfiguration(directory);
      assert.equal(configuration.sections[0]?.id, 'section');
      writeFileSync(join(directory, 'managed.lmc'), Buffer.concat([bytes, Buffer.from(' ')]));
      await assert.rejects(loadActiveWorldConfiguration(directory), /checksum validation/iu);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

function originalChecksum(bytes: Uint8Array): string {
  let value = 0xcbf29ce484222325n;
  for (const byte of bytes) value = BigInt.asUintN(64, (value ^ BigInt(byte)) * 0x100000001b3n);
  return value.toString(16).padStart(16, '0');
}
