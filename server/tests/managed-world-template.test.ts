import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {managedHomeTemplateBundle} from '../managed-world-template.js';
import {inspectWorldConfiguration} from '../world-configuration.js';

test('managed home seed is deterministic schema v3 without sample devices or people', () => {
  const first = managedHomeTemplateBundle();
  const second = managedHomeTemplateBundle();
  assert.deepEqual(first, second);
  assert.equal(first.length % 512, 0);
  assert.match(createHash('sha256').update(first).digest('hex'), /^[a-f0-9]{64}$/u);

  const files = unpackUstar(first);
  assert.deepEqual([...files.keys()].sort(), [
    'captures/manifest.json',
    'chunks/voxels.lvx',
    'entities.lve',
    'history/revision_0.txn',
    'labels.lvl',
    'managed.lmc',
    'manifest.json',
    'paths.lvp',
    'surfaces.lvs',
  ]);
  assert.match(
    files.get('manifest.json')!.toString('utf8'),
    /"schema_version": 3/u,
  );
  assert.equal(files.get('entities.lve')!.length, 0);
  assert.equal(files.get('managed.lmc')!.length, 0);
  assert.equal(
    [...files.values()].some((value) =>
      /\b(?:camera|fixture|person)\b/iu.test(value.toString('utf8')),
    ),
    false,
  );
  assert.deepEqual(inspectWorldConfiguration(first), {
    schemaVersion: 3,
    propertyBoundaryConfirmed: false,
    sections: [],
    portals: [],
    cameras: [],
    zones: [],
    fixtures: [],
  });
});

function unpackUstar(content: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  let zeroBlocks = 0;
  while (offset + 512 <= content.length) {
    const header = content.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) {
      zeroBlocks += 1;
      offset += 512;
      if (zeroBlocks === 2) break;
      continue;
    }
    assert.equal(zeroBlocks, 0);
    assert.equal(textField(header, 257, 6), 'ustar');
    const storedChecksum = Number.parseInt(textField(header, 148, 8), 8);
    let actualChecksum = 0;
    for (let index = 0; index < header.length; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : header[index]!;
    }
    assert.equal(storedChecksum, actualChecksum);
    const name = textField(header, 0, 100);
    const size = Number.parseInt(textField(header, 124, 12), 8);
    assert.ok(name.length > 0);
    assert.ok(Number.isSafeInteger(size) && size >= 0);
    const start = offset + 512;
    const end = start + size;
    assert.ok(end <= content.length);
    assert.equal(files.has(name), false);
    files.set(name, Buffer.from(content.subarray(start, end)));
    offset = start + Math.ceil(size / 512) * 512;
  }
  assert.equal(zeroBlocks, 2);
  return files;
}

function textField(
  value: Buffer,
  offset: number,
  length: number,
): string {
  const field = value.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('ascii').trim();
}
