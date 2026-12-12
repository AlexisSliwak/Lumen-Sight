import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {managedHomeTemplateBundle} from '../managed-world-template.js';
import {inspectWorldConfiguration} from '../world-configuration.js';

test('world archives with an interrupted save journal cannot be activated', () => {
  const bundle = Buffer.from(managedHomeTemplateBundle());
  // Rename one existing entry and recompute its ustar checksum: the archive is
  // structurally valid, but contains a native recovery journal.
  bundle.fill(0, 0, 100);
  bundle.write('.save-journal/manifest.json', 0, 'utf8');
  bundle.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of bundle.subarray(0, 512)) checksum += byte;
  bundle.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  assert.throws(() => inspectWorldConfiguration(bundle), /interrupted save/u);
});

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


test('world checksum agrees with the original 64-bit format for UTF8 and large records', () => {
  for (const length of [0, 1, 31, 255, 4096, 1024 * 1024]) {
    const label = Array.from({length}, (_, index) => String.fromCharCode(0x400 + (index * 17 % 256))).join('');
    const bytes = Buffer.from('section "section" "' + label + '" 0 3 indoor covered direct_visibility_only "floor" 1 600000 0\n');
    const manifest = Buffer.from(JSON.stringify({schema_version: 3, checksums: {'managed.lmc': originalChecksum(bytes)}}));
    const bundle = checksumBundle(manifest, bytes);
    const configuration = inspectWorldConfiguration(bundle);
    assert.equal(configuration.sections[0]?.id, 'section');
    assert.throws(() => inspectWorldConfiguration(checksumBundle(manifest, Buffer.concat([bytes, Buffer.from(' ')]))), /checksum validation/iu);
  }
});

function originalChecksum(bytes: Uint8Array): string {
  let value = 0xcbf29ce484222325n;
  for (const byte of bytes) value = BigInt.asUintN(64, (value ^ BigInt(byte)) * 0x100000001b3n);
  return value.toString(16).padStart(16, '0');
}

function checksumBundle(manifest: Buffer, records: Buffer): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, bytes] of [['manifest.json', manifest], ['managed.lmc', records]] as const) {
    const header = Buffer.alloc(512);
    header.write(name);
    header.write(bytes.length.toString(8).padStart(11, '0'), 124, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    const sum = header.reduce((value, byte) => value + byte, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

test('world inspection respects a view boundary and returns detached configuration', () => {
  const managed = Buffer.from('section "section-a" "A" 0 3 indoor covered direct_visibility_only "floor" 1 600000 0\n');
  const manifest = Buffer.from(JSON.stringify({schema_version: 3, checksums: {'managed.lmc': originalChecksum(managed)}}));
  const archive = checksumBundle(manifest, managed);
  for (const storage of [new ArrayBuffer(archive.length + 1024), new SharedArrayBuffer(archive.length + 1024)]) {
    const slice = new Uint8Array(storage, 512, archive.length);
    slice.set(archive);
    // The backing allocation is large enough even when the supplied view is truncated.
    assert.throws(() => inspectWorldConfiguration(slice.subarray(0, 1537)), /truncated/u);
    const parsed = inspectWorldConfiguration(slice);
    slice.fill(0);
    assert.deepEqual(parsed.sections.map((section) => section.id), ['section-a']);
  }
});
