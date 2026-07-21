const EMPTY_FNV1A_64 = 'cbf29ce484222325';
const TAR_BLOCK_BYTES = 512;

const EMPTY_PROJECT_FILES = new Map<string, Buffer>([
  [
    'manifest.json',
    Buffer.from(
      [
        '{',
        '  "schema_version": 3,',
        '  "world_id": "managed-home-template",',
        '  "coordinate_system": "right-handed-y-up-meters",',
        '  "revision": 0,',
        '  "base_voxel_size_m": 0.05,',
        '  "checksums": {',
        `    "chunks/voxels.lvx": "${EMPTY_FNV1A_64}",`,
        `    "surfaces.lvs": "${EMPTY_FNV1A_64}",`,
        `    "entities.lve": "${EMPTY_FNV1A_64}",`,
        `    "labels.lvl": "${EMPTY_FNV1A_64}",`,
        `    "paths.lvp": "${EMPTY_FNV1A_64}",`,
        `    "managed.lmc": "${EMPTY_FNV1A_64}"`,
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    ),
  ],
  ['chunks/voxels.lvx', Buffer.alloc(0)],
  ['surfaces.lvs', Buffer.alloc(0)],
  ['entities.lve', Buffer.alloc(0)],
  ['labels.lvl', Buffer.alloc(0)],
  ['paths.lvp', Buffer.alloc(0)],
  ['managed.lmc', Buffer.alloc(0)],
  [
    'captures/manifest.json',
    Buffer.from(
      '{\n  "schema_version": 1,\n  "captures": []\n}\n',
      'utf8',
    ),
  ],
  ['history/revision_0.txn', Buffer.from('revision 0\n', 'utf8')],
]);

let cachedTemplate: Buffer | undefined;

/**
 * Returns the deterministic, camera-free and light-free schema-v3 seed used
 * for a newly created managed home.
 */
export function managedHomeTemplateBundle(): Buffer {
  cachedTemplate ??= packUstar(EMPTY_PROJECT_FILES);
  return Buffer.from(cachedTemplate);
}

function packUstar(files: ReadonlyMap<string, Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of [...files].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    blocks.push(tarHeader(name, content.byteLength), content);
    const remainder = content.byteLength % TAR_BLOCK_BYTES;
    if (remainder !== 0) {
      blocks.push(Buffer.alloc(TAR_BLOCK_BYTES - remainder));
    }
  }
  blocks.push(Buffer.alloc(TAR_BLOCK_BYTES * 2));
  return Buffer.concat(blocks);
}

function tarHeader(name: string, size: number): Buffer {
  if (
    Buffer.byteLength(name, 'utf8') === 0 ||
    Buffer.byteLength(name, 'utf8') > 100 ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    throw new Error('Managed home template entry is invalid.');
  }
  const header = Buffer.alloc(TAR_BLOCK_BYTES);
  writeText(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o600);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  writeText(header, 257, 6, 'ustar');
  writeText(header, 263, 2, '00');
  writeText(header, 265, 32, 'lumen');
  writeText(header, 297, 32, 'lumen');
  const checksum = header.reduce((sum, value) => sum + value, 0);
  const checksumText = checksum.toString(8).padStart(6, '0');
  header.write(checksumText, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function writeText(
  target: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength > length) {
    throw new Error('Managed home template tar field is too long.');
  }
  bytes.copy(target, offset);
}

function writeOctal(
  target: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length !== length - 1) {
    throw new Error('Managed home template tar numeric field overflowed.');
  }
  target.write(text, offset, length - 1, 'ascii');
  target[offset + length - 1] = 0;
}
