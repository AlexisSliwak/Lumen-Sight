// Exercise the production packager on an ephemeral runner under a separate
// product identity. Only the MSI version and private runtime vary between runs.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import app from '../package.json' with {type: 'json'};

assert.equal(process.platform, 'win32');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const older = process.env.LUMEN_OLDER_NODE;
const current = process.execPath;
const version = executable => execFileSync(executable, ['--version'], {encoding: 'utf8'}).trim();
assert.equal(version(older), 'v24.17.0');
assert.equal(version(current), 'v24.18.0');

const run = (command, args) => execFileSync(command, args, {stdio: 'inherit'});
const upgrade = randomUUID().toUpperCase();
const name = 'LumenSight-test-' + upgrade.slice(0, 8);
const root = join(process.env.ProgramFiles, name);
const installed = join(root, 'runtime', 'node.exe');
assert.ok(!existsSync(root));
const work = mkdtempSync(join(tmpdir(), 'lumen-msi-'));
const runtime = join(work, 'node.exe');

function stage(node) {
  copyFileSync(node, runtime);
  copyFileSync(join(dirname(node), 'LICENSE'), join(work, 'LICENSE'));
}

function pack(label, number, node) {
  stage(node);
  run('cpack', [
    '--config', 'build/CPackConfig.cmake', '-C', 'Debug', '-G', 'WIX', '-B', work,
    '-D', 'CPACK_PACKAGE_NAME=' + name, '-D', 'CPACK_PACKAGE_INSTALL_DIRECTORY=' + name,
    '-D', 'CPACK_WIX_PROGRAM_MENU_FOLDER=' + name, '-D', 'CPACK_WIX_UPGRADE_GUID=' + upgrade,
    '-D', 'CPACK_PACKAGE_FILE_NAME=' + label, '-D', 'CPACK_PACKAGE_VERSION=' + number,
  ]);
  return {file: join(work, label + '.msi'), node};
}

let active;
try {
  stage(current);
  run('cmake', ['-S', '.', '-B', 'build', '-DLUMEN_ENABLE_PACKAGING=ON',
    '-DLUMEN_NODE_RUNTIME_DIR=' + work]);
  run('cmake', ['--build', 'build', '--config', 'Debug', '--target', 'lumen_editor_native', '--parallel', '4']);
  const newer = pack('newer', '0.9.1', current);
  const previous = pack('previous', '0.9.0', older);
  const sameVersion = pack('same-version', '0.9.0', current);
  for (const candidate of [newer, previous, sameVersion, newer]) {
    run('msiexec.exe', ['/i', candidate.file, '/qn', '/norestart']);
    active = candidate;
    assert.equal(version(installed), version(candidate.node));
    assert.ok(readFileSync(installed).equals(readFileSync(candidate.node)));
    run(installed, ['scripts/check-installation.mjs', root, app.version]);
  }
} finally {
  if (active) run('msiexec.exe', ['/x', active.file, '/qn', '/norestart']);
  rmSync(work, {recursive: true, force: true});
}
assert.ok(!existsSync(installed));
assert.ok(!existsSync(join(root, 'native', 'lumen_editor_native.exe')));
