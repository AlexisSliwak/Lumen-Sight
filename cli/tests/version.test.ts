import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {notesVersion} from '../../shared/releases.js';
import {packageMetadata, packageRoot} from '../runtime.js';

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

test('root package version governs guide, native, package, and changelog metadata', async () => {
  const [guidePackage, desktop, vcpkg, changelog, guide, cmake, editor] =
    await Promise.all([
      readJson(join(packageRoot, 'guide-site', 'package.json')),
      readJson(join(packageRoot, 'desktop', 'package.json')),
      readJson(join(packageRoot, 'vcpkg.json')),
      readFile(join(packageRoot, 'CHANGELOG.md'), 'utf8'),
      readFile(join(packageRoot, 'guide-site', 'index.html'), 'utf8'),
      readFile(join(packageRoot, 'CMakeLists.txt'), 'utf8'),
      readFile(join(packageRoot, 'src', 'editor_sdl.cpp'), 'utf8'),
    ]);

  assert.equal(notesVersion, packageMetadata.version, 'Update the bundled release highlights');
  assert.equal(guidePackage.version, packageMetadata.version);
  assert.equal(desktop.version, packageMetadata.version);
  assert.equal(vcpkg['version-string'], packageMetadata.version);
  assert.equal(
    /^## ([^\r\n]+)/m.exec(changelog)?.[1],
    packageMetadata.version,
    'the newest changelog heading must match package.json',
  );
  assert.match(
    guide,
    new RegExp(`v${packageMetadata.version.replaceAll('.', '\\.')}`),
  );
  assert.match(cmake, /VERSION "\$\{LUMEN_PROJECT_VERSION\}"/);
  // An empty cached override follows package.json even after an incremental upgrade.
  assert.match(cmake, /set\(LUMEN_RELEASE_VERSION "" CACHE STRING/);
  assert.match(cmake, /if\(LUMEN_RELEASE_VERSION STREQUAL ""\)\s+set\(LUMEN_RELEASE_VERSION "\$\{PROJECT_VERSION\}"\)/);
  assert.match(cmake, /NOT CMAKE_MATCH_1 STREQUAL PROJECT_VERSION\s+OR NOT LUMEN_TIMESTAMP_LENGTH EQUAL 12/);
  assert.match(cmake, /LUMEN_VERSION="\$\{LUMEN_RELEASE_VERSION\}"/);
  assert.match(editor, /"LumenSight Editor", LUMEN_VERSION/);
});
