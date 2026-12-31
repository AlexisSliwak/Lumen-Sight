import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {create as createTar} from 'tar';
import {
  validateExtractedWorldTree,
  WorldCache,
} from '../services/world-cache.js';

test('world cache verifies and installs a content-addressed bundle', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-cache-'));
  try {
    const project = join(directory, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'manifest.json'), '{"schema_version":3}');
    const archive = join(directory, 'world.lumenworld');
    // GNU tar treats a Windows drive prefix in the archive name as a remote host.
    const packed = spawnSync(
      'tar',
      ['-cf', 'world.lumenworld', '-C', 'project', 'manifest.json'],
      {cwd: directory, encoding: 'utf8', windowsHide: true},
    );
    assert.equal(packed.status, 0, packed.stderr);
    const content = readFileSync(archive);
    const digest = createHash('sha256').update(content).digest('hex');
    const cache = new WorldCache(join(directory, 'cache'), {
      fetchWorld: async (homeId) => {
        assert.equal(homeId, 'home-1');
        return content;
      },
    });
    const installed = await cache.install('home-1', digest);
    assert.equal(
      readFileSync(join(installed, 'manifest.json'), 'utf8'),
      '{"schema_version":3}',
    );
    assert.deepEqual(Buffer.from((await cache.bundle(digest))!), content);
    assert.equal(await cache.install('home-1', digest), installed);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('world cache installs a gzip tar and preserves a long PAX filename', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-tgz-'));
  try {
    const name = 'x'.repeat(110) + '.bin';
    writeFileSync(join(directory, 'manifest.json'), '{}');
    writeFileSync(join(directory, name), 'world record');
    const archive = join(directory, 'bundle.tgz');
    await createTar({cwd: directory, file: archive, gzip: true}, ['manifest.json', name]);
    const content = readFileSync(archive);
    const digest = createHash('sha256').update(content).digest('hex');
    const cache = new WorldCache(join(directory, 'cache'), {fetchWorld: async () => content},
      {maxEntries: 2, maxExpandedBytes: 14});
    const installed = await cache.install('home', digest);
    assert.equal(readFileSync(join(installed, name), 'utf8'), 'world record');
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('world cache installs a bounded ZIP bundle', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-cache-'));
  try {
    const content = zipArchive('manifest.json', Buffer.from('{"schema_version":3}'));
    const digest = createHash('sha256').update(content).digest('hex');
    const cache = new WorldCache(join(directory, 'cache'), {
      fetchWorld: async () => content,
    });
    const installed = await cache.install('home-zip', digest);
    assert.equal(
      readFileSync(join(installed, 'manifest.json'), 'utf8'),
      '{"schema_version":3}',
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('world cache rejects archive entry-count and expanded-byte excess preflight', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-cache-'));
  try {
    const entries = tarArchive([
      {name: 'manifest.json', content: Buffer.from('12345')},
      {name: 'world/geometry.bin', content: Buffer.from('67890')},
    ]);
    const digest = createHash('sha256').update(entries).digest('hex');
    const entryBound = new WorldCache(
      join(directory, 'entry-cache'),
      {fetchWorld: async () => entries},
      {maxEntries: 1, maxExpandedBytes: 100},
    );
    await assert.rejects(
      entryBound.install('home-entry-bound', digest),
      /entry limit/iu,
    );

    const byteBound = new WorldCache(
      join(directory, 'byte-cache'),
      {fetchWorld: async () => entries},
      {maxEntries: 10, maxExpandedBytes: 9},
    );
    await assert.rejects(
      byteBound.install('home-byte-bound', digest),
      /byte expansion limit/iu,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('world cache rejects tar symbolic and hard links before extraction', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-cache-'));
  try {
    for (const [type, diagnostic] of [
      ['2', /symbolic links/iu],
      ['1', /hard links/iu],
    ] as const) {
      const content = tarArchive([
        {name: 'manifest.json', content: Buffer.from('{"schema_version":3}')},
        {
          name: `world/${type === '2' ? 'symbolic' : 'hard'}-link`,
          type,
          linkName: 'manifest.json',
        },
      ]);
      const digest = createHash('sha256').update(content).digest('hex');
      const cache = new WorldCache(join(directory, `cache-${type}`), {
        fetchWorld: async () => content,
      });
      await assert.rejects(cache.install(`home-${type}`, digest), diagnostic);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('extracted world validation independently enforces count, bytes, and hard links', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-cache-'));
  try {
    writeFileSync(join(directory, 'manifest.json'), '12345');
    writeFileSync(join(directory, 'geometry.bin'), '67890');
    await assert.rejects(
      validateExtractedWorldTree(directory, {
        maxEntries: 1,
        maxExpandedBytes: 100,
      }),
      /entry limit after extraction/iu,
    );
    await assert.rejects(
      validateExtractedWorldTree(directory, {
        maxEntries: 10,
        maxExpandedBytes: 9,
      }),
      /byte expansion limit/iu,
    );

    linkSync(join(directory, 'manifest.json'), join(directory, 'manifest-copy.json'));
    await assert.rejects(
      validateExtractedWorldTree(directory, {
        maxEntries: 10,
        maxExpandedBytes: 100,
      }),
      /hard links/iu,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('extracted world validation rejects symbolic links independently', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-cache-'));
  try {
    const world = join(directory, 'world');
    const target = join(directory, 'target');
    mkdirSync(world);
    mkdirSync(target);
    writeFileSync(join(world, 'manifest.json'), '{"schema_version":3}');
    try {
      symlinkSync(target, join(world, 'linked-directory'), 'junction');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') {
        context.skip('Creating a test symbolic link requires OS permission.');
        return;
      }
      throw error;
    }
    await assert.rejects(
      validateExtractedWorldTree(world),
      /symbolic links/iu,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

interface TestTarEntry {
  readonly name: string;
  readonly content?: Buffer;
  readonly type?: '0' | '1' | '2' | '5';
  readonly linkName?: string;
}

function tarArchive(entries: readonly TestTarEntry[]): Buffer {
  const output: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? '0';
    const content = type === '0' ? entry.content ?? Buffer.alloc(0) : Buffer.alloc(0);
    const header = Buffer.alloc(512);
    writeTarText(header, 0, 100, entry.name);
    writeTarOctal(header, 100, 8, type === '5' ? 0o755 : 0o600);
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, content.length);
    writeTarOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header.write(type, 156, 1, 'ascii');
    if (entry.linkName) writeTarText(header, 157, 100, entry.linkName);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    const checksum = [...header].reduce((total, byte) => total + byte, 0);
    const checksumText = checksum.toString(8).padStart(6, '0');
    header.write(checksumText, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;
    output.push(header, content);
    const padding = (512 - (content.length % 512)) % 512;
    if (padding > 0) output.push(Buffer.alloc(padding));
  }
  output.push(Buffer.alloc(1024));
  return Buffer.concat(output);
}

function writeTarText(
  target: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  const encoded = Buffer.from(value, 'utf8');
  if (encoded.length >= length) throw new Error('Test tar path is too long.');
  encoded.copy(target, offset);
}

function writeTarOctal(
  target: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  target.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
  target[offset + length - 1] = 0;
}

function zipArchive(name: string, content: Buffer): Buffer {
  const nameBytes = Buffer.from(name, 'utf8');
  const checksum = crc32(content);
  const flags = 0x0800;
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(local, 30);

  const centralOffset = local.length + content.length;
  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(flags, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE((0o100600 << 16) >>> 0, 38);
  central.writeUInt32LE(0, 42);
  nameBytes.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, content, central, end]);
}

function crc32(value: Buffer): number {
  let checksum = 0xffffffff;
  for (const byte of value) {
    checksum ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum = (checksum >>> 1) ^ ((checksum & 1) === 1 ? 0xedb88320 : 0);
    }
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

for (const stage of ['install', 'bundle', 'promote'] as const) {
  test(`world cache clears incomplete ${stage} staging and reopens for retry`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-cache-staging-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const content = tarArchive([{name: 'nested/manifest.json', content: Buffer.from('{}')}]);
    const digest = createHash('sha256').update(content).digest('hex');
    const cache = () => new WorldCache(directory, {fetchWorld: async () => content});
    const writeFile = filesystem.writeFile;
    const rename = filesystem.rename;
    const injected = stage === 'promote'
      ? t.mock.method(filesystem, 'rename', async (...args: Parameters<typeof rename>) => {
          // Allow detaching a nested root to staging, then fail its publication.
          if (String(args[1]).endsWith('.root')) return await rename(...args);
          throw new Error('Synthetic failed promotion');
        })
      : t.mock.method(filesystem, 'writeFile', async (...args: Parameters<typeof writeFile>) => {
          const path = args[0];
          if (typeof path === 'string' && path.includes(`.${stage}-`)) {
            writeFileSync(path, 'partial archive');
            throw new Error('Synthetic partial write');
          }
          await writeFile(...args);
        });
    syncBuiltinESMExports();
    try {
      await assert.rejects(cache().installContent(digest, content),
        stage === 'promote' ? /Synthetic failed promotion/u : /Synthetic partial write/u);
    } finally {
      injected.mock.restore();
      syncBuiltinESMExports();
    }
    // Successful extraction may precede publication of the matching source bundle.
    assert.deepEqual(readdirSync(directory), stage === 'bundle' ? [digest] : []);
    const reopened = cache();
    const installed = await reopened.install('home-1', digest);
    assert.equal(readFileSync(join(installed, 'manifest.json'), 'utf8'), '{}');
    assert.deepEqual(await reopened.bundle(digest), content);
  });
}

for (const target of ['world', 'bundle']) {
  test(`world cache handles a short Windows reader lock and a persistent lock on the ${target}`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-cache-reader-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const content = tarArchive([{name: 'manifest.json', content: Buffer.from('{}')}]);
    const digest = createHash('sha256').update(content).digest('hex');
    const cache = new WorldCache(directory, {fetchWorld: async () => content});
    const destination = join(directory, target === 'world' ? digest : digest + '.bundle');
    const original = filesystem.rename;
    let persistent = true;
    let released = false;
    const rename = t.mock.method(filesystem, 'rename', async (...paths: Parameters<typeof original>) => {
      if (String(paths[1]) === destination && !released) {
        if (!persistent) released = true;
        throw Object.assign(new Error('Synthetic cache reader lock'), {code: persistent ? 'EPERM' : 'EBUSY'});
      }
      await original(...paths);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(cache.installContent(digest, content), /Synthetic cache reader lock/u);
      assert.deepEqual(readdirSync(directory), target === 'world' ? [] : [digest]);
      assert.equal(await cache.bundle(digest), undefined);
      persistent = false;
      let attempt = cache.install('home', digest);
      if (process.platform !== 'win32') {
        await assert.rejects(attempt, /Synthetic cache reader lock/u);
        attempt = cache.install('home', digest);
      }
      const installed = await attempt;
      assert.equal(readFileSync(join(installed, 'manifest.json'), 'utf8'), '{}');
      assert.deepEqual(await cache.bundle(digest), content);
      assert.deepEqual(readdirSync(directory).sort(), [digest, digest + '.bundle']);
    } finally {
      rename.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
