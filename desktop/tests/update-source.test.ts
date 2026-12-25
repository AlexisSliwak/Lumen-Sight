import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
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
  const path = await mkdtemp(join(tmpdir(), 'lumen-desktop-test-'));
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
    hydrated.push({version: release.version, artifacts, desktopData: 1, changes: 'Release notes'});
  }
  await writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({schemaVersion: 1, releases: hydrated}),
  );
}

test('stable SemVer comparison is numeric and rejects prereleases', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '2.0.0'), -1);
  assert.throws(() => compareVersions('1.0.0-beta.1', '1.0.0'), /stable/);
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
