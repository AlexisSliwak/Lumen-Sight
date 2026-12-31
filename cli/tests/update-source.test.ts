import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import filesystem from 'node:fs/promises';
import streams from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {dataFormats} from '../../shared/releases.js';
import {
  compareVersions,
  DirectoryUpdateSource,
  parseManifest,
  type ReleaseArtifact,
} from '../services/update-source.js';
import {preferredInstallerKinds} from '../services/platform-paths.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, {recursive: true, force: true}),
    ),
  );
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'lumen-cli-test-'));
  temporaryDirectories.push(path);
  return path;
}

function digest(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function writeFeed(
  root: string,
  releases: readonly {
    version: string;
    artifacts: readonly (
      | Omit<ReleaseArtifact, 'size' | 'sha256'>
      | ReleaseArtifact
    )[];
  }[],
  contents: Readonly<Record<string, Buffer>> = {},
): Promise<void> {
  const hydrated = [];
  for (const release of releases) {
    const artifacts = [];
    for (const artifact of release.artifacts) {
      const content = contents[artifact.path] ?? Buffer.from('installer');
      const path = join(root, ...artifact.path.split('/'));
      await mkdir(join(path, '..'), {recursive: true});
      await writeFile(path, content);
      artifacts.push({
        ...artifact,
        size: 'size' in artifact ? artifact.size : content.length,
        sha256: 'sha256' in artifact ? artifact.sha256 : digest(content),
      });
    }
    hydrated.push({version: release.version, artifacts, desktopFormat: dataFormats.desktop, notes: 'App improvements.'});
  }
  await writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({schemaVersion: 1, releases: hydrated}),
  );
}

test('an editor offer needs a compatible release format and carries its offline notes', async () => {
  const root = await temporaryDirectory();
  const artifact = {platform: 'win32', arch: 'x64', kind: 'msi', path: 'editor.msi'} as const;
  await writeFeed(root, [{version: '0.9.1', artifacts: [artifact]}]);
  const source = new DirectoryUpdateSource(root);
  const candidate = await source.check('0.9.0', 'win32', 'x64');
  assert.equal(candidate?.notes, 'App improvements.');
  const file = join(root, 'manifest.json');
  const manifest = await readFile(file, 'utf8');
  for (const replacement of ['', '"desktopFormat":2,', '"desktopFormat":"1",']) {
    await writeFile(file, manifest.replace('"desktopFormat":1,', replacement));
    await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /saved data/u);
  }
});

test('stable SemVer comparison is numeric and rejects prereleases', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '2.0.0'), -1);
  assert.throws(() => compareVersions('1.0.0-beta.1', '1.0.0'), /stable/);
});

test('staging preserves the previous installer if atomic replacement fails', async (context) => {
  const root = await temporaryDirectory();
  const cache = await temporaryDirectory();
  const artifact = {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi'} as const;
  await writeFeed(root, [{version: '0.9.1', artifacts: [artifact]}]);
  const source = new DirectoryUpdateSource(root);
  const candidate = await source.check('0.9.0', 'win32', 'x64');
  assert.ok(candidate);
  const destination = await source.stage(candidate, cache);
  const before = await readFile(destination);
  const rename = filesystem.rename;
  const mocked = context.mock.method(filesystem, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[1] === destination) throw new Error('Synthetic publication failure');
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(source.stage(candidate, cache), /publication failure/);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(destination), before);
  assert.deepEqual(await filesystem.readdir(join(destination, '..')), ['installer.msi']);
  assert.equal(await source.stage(candidate, cache), destination);
  assert.deepEqual(await readFile(destination), before);
});

test('manifest parser rejects malformed schemas and duplicate releases', () => {
  assert.throws(() => parseManifest({schemaVersion: 2, releases: []}), /schema/);
  assert.throws(
    () =>
      parseManifest({
        schemaVersion: 1,
        releases: [
          {
            version: '1.0.0',
            artifacts: [
              {
                platform: 'win32',
                arch: 'x64',
                kind: 'msi',
                path: 'a.msi',
                size: 0,
                sha256: '0'.repeat(64),
              },
            ],
          },
          {
            version: '1.0.0',
            artifacts: [
              {
                platform: 'win32',
                arch: 'x64',
                kind: 'msi',
                path: 'b.msi',
                size: 0,
                sha256: '0'.repeat(64),
              },
            ],
          },
        ],
      }),
    /Duplicate/,
  );
});

test('selects the highest newer compatible release without downgrading', async () => {
  const root = await temporaryDirectory();
  await writeFeed(root, [
    {
      version: '0.7.0',
      artifacts: [
        {platform: 'win32', arch: 'x64', kind: 'msi', path: 'old.msi'},
      ],
    },
    {
      version: '0.9.0',
      artifacts: [
        {platform: 'darwin', arch: 'x64', kind: 'pkg', path: 'mac.pkg'},
        {platform: 'win32', arch: 'arm64', kind: 'msi', path: 'arm.msi'},
      ],
    },
    {
      version: '0.8.2',
      artifacts: [
        {platform: 'win32', arch: 'x64', kind: 'msi', path: 'update.msi'},
      ],
    },
  ]);
  const source = new DirectoryUpdateSource(root, {preferredKinds: ['msi']});
  const candidate = await source.check('0.8.0', 'win32', 'x64');
  assert.equal(candidate?.version, '0.8.2');
  assert.equal(candidate?.artifact.path, 'update.msi');
  assert.equal(await source.check('0.8.2', 'win32', 'x64'), undefined);
});

test('a local feed distinguishes a missing channel or target from a current installation', async () => {
  const root = await temporaryDirectory();
  const stable = new DirectoryUpdateSource(root);
  const nightly = new DirectoryUpdateSource(root, {channel: 'nightly'});
  const version = '0.9.0-nightly.202612310824.5';
  const msi = {platform: 'win32', arch: 'x64', kind: 'msi', path: 'stable.msi'} as const;
  await writeFeed(root, [{version: '0.9.0', artifacts: [msi]}]);
  await assert.rejects(nightly.check('0.9.0', 'win32', 'x64'), /Nightly.*win32.*x64/u);
  assert.equal(await stable.check('0.9.0', 'win32', 'x64'), undefined);
  await writeFeed(root, [{version, artifacts: [msi]}]);
  await assert.rejects(stable.check(version, 'win32', 'x64'), /Stable.*win32.*x64/u);
  await writeFeed(root, [{version: '0.8.1', artifacts: [msi]}]);
  await assert.rejects(stable.check(version, 'win32', 'arm64'), /Stable.*win32.*arm64/u);
  assert.equal((await stable.check(version, 'win32', 'x64'))?.version, '0.8.1');
});

test('Linux distro family deterministically prefers DEB or RPM', async () => {
  assert.deepEqual(
    preferredInstallerKinds(
      'linux',
      'ID=fedora\nID_LIKE="rhel centos fedora"\n',
    ),
    ['rpm', 'deb'],
  );
  assert.deepEqual(
    preferredInstallerKinds('linux', 'ID=ubuntu\nID_LIKE=debian\n'),
    ['deb', 'rpm'],
  );

  const root = await temporaryDirectory();
  await writeFeed(root, [
    {
      version: '0.8.1',
      artifacts: [
        {platform: 'linux', arch: 'x64', kind: 'deb', path: 'lumen.deb'},
        {platform: 'linux', arch: 'x64', kind: 'rpm', path: 'lumen.rpm'},
      ],
    },
  ]);
  const fedora = new DirectoryUpdateSource(root, {
    preferredKinds: preferredInstallerKinds('linux', 'ID=fedora'),
  });
  const debian = new DirectoryUpdateSource(root, {
    preferredKinds: preferredInstallerKinds('linux', 'ID=debian'),
  });
  assert.equal((await fedora.check('0.8.0', 'linux', 'x64'))?.artifact.kind, 'rpm');
  assert.equal((await debian.check('0.8.0', 'linux', 'x64'))?.artifact.kind, 'deb');
});

test('rejects traversal, absolute paths, corruption, and missing artifacts', async () => {
  const traversal = {
    schemaVersion: 1,
    releases: [
      {
        version: '0.8.1',
        desktopFormat: dataFormats.desktop,
        artifacts: [
          {
            platform: 'win32',
            arch: 'x64',
            kind: 'msi',
            path: '../escape.msi',
            size: 1,
            sha256: '0'.repeat(64),
          },
        ],
      },
    ],
  };
  const root = await temporaryDirectory();
  await writeFile(join(root, 'manifest.json'), JSON.stringify(traversal));
  const source = new DirectoryUpdateSource(root);
  await assert.rejects(source.check('0.8.0', 'win32', 'x64'), /unsafe/);

  const corruptRoot = await temporaryDirectory();
  await writeFeed(corruptRoot, [
    {
      version: '0.8.1',
      artifacts: [
        {
          platform: 'win32',
          arch: 'x64',
          kind: 'msi',
          path: 'bad.msi',
          size: 9,
          sha256: '0'.repeat(64),
        },
      ],
    },
  ]);
  await assert.rejects(
    new DirectoryUpdateSource(corruptRoot).check('0.8.0', 'win32', 'x64'),
    /SHA-256/,
  );

  await rm(join(corruptRoot, 'bad.msi'));
  await assert.rejects(
    new DirectoryUpdateSource(corruptRoot).check('0.8.0', 'win32', 'x64'),
    /ENOENT/,
  );
});

test('staging reports progress and verifies the copied artifact', async () => {
  const root = await temporaryDirectory();
  const destination = await temporaryDirectory();
  const payload = Buffer.alloc(128 * 1024, 7);
  await writeFeed(
    root,
    [
      {
        version: '0.8.1',
        artifacts: [
          {
            platform: 'win32',
            arch: 'x64',
            kind: 'msi',
            path: 'artifacts/0.8.1/lumen.msi',
          },
        ],
      },
    ],
    {'artifacts/0.8.1/lumen.msi': payload},
  );
  const source = new DirectoryUpdateSource(root);
  const candidate = await source.check('0.8.0', 'win32', 'x64');
  assert.ok(candidate);
  const progress: number[] = [];
  const staged = await source.stage(candidate, destination, (state) => {
    progress.push(state.copiedBytes);
  });
  assert.deepEqual(await readFile(staged), payload);
  assert.equal(progress.at(-1), payload.length);
  assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]!));
});

test('unchanged availability polls reuse verification and staging reads source and copy once each', async (context) => {
  const root = await temporaryDirectory();
  const destination = await temporaryDirectory();
  await writeFeed(root, [{version: '0.9.1', artifacts: [
    {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi'},
  ]}]);
  const source = new DirectoryUpdateSource(root);
  const original = streams.createReadStream;
  let reads = 0;
  const mocked = context.mock.method(streams, 'createReadStream', (...args: Parameters<typeof original>) => {
    reads++;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const candidate = await source.check('0.9.0', 'win32', 'x64');
    assert.ok(candidate);
    for (let index = 0; index < 5; index++) {
      assert.deepEqual(await source.check('0.9.0', 'win32', 'x64'), candidate);
    }
    assert.equal(reads, 1, 'idle polls must not reread unchanged installer bytes');
    await source.stage(candidate, destination);
    assert.equal(reads, 3, 'stage must hash during copy and independently reread staged bytes');
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('availability invalidates same-size rewrites even when modification time is restored', async () => {
  const root = await temporaryDirectory();
  const path = join(root, 'installer.msi');
  await writeFeed(root, [{version: '0.9.1', artifacts: [
    {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi'},
  ]}]);
  // Whole-second timestamps allow exact restoration on every supported filesystem.
  await filesystem.utimes(path, 1_700_000_000, 1_700_000_000);
  const before = await filesystem.stat(path, {bigint: true});
  const source = new DirectoryUpdateSource(root);
  const candidate = await source.check('0.9.0', 'win32', 'x64');
  assert.ok(candidate);
  await writeFile(path, 'corrupted');
  await filesystem.utimes(path, 1_700_000_000, 1_700_000_000);
  const after = await filesystem.stat(path, {bigint: true});
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  // A rewrite within the same filesystem clock tick can preserve every cache key.
  if (after.ctimeNs !== before.ctimeNs) {
    await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /SHA-256/);
  }
  await assert.rejects(source.stage(candidate, await temporaryDirectory()), /SHA-256/);
  await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /SHA-256/);
  await writeFile(path, 'installer');
  assert.ok(await source.check('0.9.0', 'win32', 'x64'), 'failed verification must not be cached');
  await rm(path);
  await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /ENOENT/);
});

test('availability rereads manifest identity and rejects changed digests and unsafe paths after cache hit', async () => {
  const root = await temporaryDirectory();
  const artifact = {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi',
    size: 9, sha256: digest(Buffer.from('installer'))} as const;
  await writeFeed(root, [{version: '0.9.1', artifacts: [artifact]}]);
  const source = new DirectoryUpdateSource(root);
  assert.ok(await source.check('0.9.0', 'win32', 'x64'));
  const manifest = (changed: ReleaseArtifact) => JSON.stringify({schemaVersion: 1,
    releases: [{version: '0.9.1', desktopFormat: dataFormats.desktop, artifacts: [changed]}]});
  await writeFile(join(root, 'manifest.json'), manifest({...artifact, sha256: '0'.repeat(64)}));
  await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /SHA-256/);
  await writeFile(join(root, 'manifest.json'), manifest({...artifact, path: '../installer.msi'}));
  await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /unsafe/);
});

test('replacement after hash bytes are read cannot be cached as verified metadata', async (context) => {
  const root = await temporaryDirectory();
  const path = join(root, 'installer.msi');
  await writeFeed(root, [{version: '0.9.1', artifacts: [
    {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi'},
  ]}]);
  // The injected rewrite must change observable metadata even within one clock tick.
  await filesystem.utimes(path, 1_700_000_000, 1_700_000_000);
  const original = streams.createReadStream;
  const mocked = context.mock.method(streams, 'createReadStream', (...args: Parameters<typeof original>) => {
    const reader = original(...args);
    reader.once('end', () => streams.writeFileSync(path, 'corrupted'));
    return reader;
  });
  syncBuiltinESMExports();
  const source = new DirectoryUpdateSource(root);
  try {
    await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /changed during verification/);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /SHA-256/);
});

test('a failed streaming copy preserves the staged installer and removes its partial file', async () => {
  const root = await temporaryDirectory();
  const destination = await temporaryDirectory();
  await writeFeed(root, [{version: '0.9.1', artifacts: [
    {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi'},
  ]}]);
  const source = new DirectoryUpdateSource(root);
  const candidate = await source.check('0.9.0', 'win32', 'x64');
  assert.ok(candidate);
  const staged = await source.stage(candidate, destination);
  await writeFile(candidate.sourcePath, 'corrupted');
  await assert.rejects(source.stage(candidate, destination), /SHA-256/);
  assert.equal(await readFile(staged, 'utf8'), 'installer');
  assert.deepEqual(await filesystem.readdir(join(destination, candidate.version)), ['installer.msi']);
});

test('staging invalidates availability even when a rewrite has identical stat metadata', async (context) => {
  // macOS can expose the temporary directory through a link. Exercise that
  // layout on every platform and intercept the path the updater actually reads.
  const workspace = await temporaryDirectory();
  const storage = join(workspace, 'storage');
  const alias = join(workspace, 'alias');
  await mkdir(storage);
  await filesystem.symlink(storage, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const root = join(alias, 'feed');
  await writeFeed(root, [{version: '0.9.1', artifacts: [
    {platform: 'win32', arch: 'x64', kind: 'msi', path: 'installer.msi'},
  ]}]);
  const path = await filesystem.realpath(join(root, 'installer.msi'));
  const metadata = await filesystem.stat(path, {bigint: true});
  const original = filesystem.stat;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pausePoll = false;
  const mocked = context.mock.method(filesystem, 'stat', async (...args: Parameters<typeof original>) => {
    if (args[0] !== path || !args[1]?.bigint) return original(...args);
    if (pausePoll) {
      started.resolve();
      await release.promise;
    }
    return metadata;
  });
  syncBuiltinESMExports();
  try {
    const source = new DirectoryUpdateSource(root);
    const candidate = await source.check('0.9.0', 'win32', 'x64');
    assert.ok(candidate);
    assert.equal(candidate.sourcePath, path);
    pausePoll = true;
    const overlappingPoll = source.check('0.9.0', 'win32', 'x64');
    const first = await Promise.race([
      started.promise.then(() => 'metadata'),
      overlappingPoll.then(() => 'completion'),
    ]);
    assert.equal(first, 'metadata', 'poll completed without observing installer metadata');
    await writeFile(path, 'corrupted');
    await assert.rejects(source.stage(candidate, await temporaryDirectory()), /SHA-256/);
    pausePoll = false;
    release.resolve();
    await overlappingPoll;
    await assert.rejects(source.check('0.9.0', 'win32', 'x64'), /SHA-256/);
  } finally {
    release.resolve();
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});
