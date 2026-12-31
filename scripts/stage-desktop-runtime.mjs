import {execSync} from 'node:child_process';
import {appendFile, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {dataFormats} from '../shared/releases.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = join(root, 'outputs', 'desktop-runtime');
await rm(destination, {recursive: true, force: true});

// Deploy reads the workspace lockfile and selects the host's production graph.
// A hoisted deployment gives the Windows installer regular package directories.
execSync('pnpm --filter @lumensight/desktop-runtime --config.node-linker=hoisted deploy --prod outputs/desktop-runtime', {
  cwd: root,
  stdio: 'inherit',
});

// pnpm 11 copies catalog provenance into the deploy lockfile but omits its
// configuration. Keep a standalone frozen restore equivalent to this payload.
const catalog = JSON.parse(execSync('pnpm config get catalog --json', {cwd: root, encoding: 'utf8'}));
await appendFile(join(destination, 'pnpm-workspace.yaml'),
  `\ncatalog: ${JSON.stringify(catalog)}\nnodeLinker: hoisted\n`);

const app = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const deployed = JSON.parse(await readFile(join(destination, 'package.json'), 'utf8'));
// The desktop service discovers its application root by package name and reads
// its release version here. Keep the deploy importer's identity build-only.
await writeFile(join(destination, 'package.json'), JSON.stringify({
  name: app.name, version: app.version, private: true, type: app.type,
  desktopFormat: dataFormats.desktop, platform: process.platform, arch: process.arch,
  engines: app.engines, dependencies: deployed.dependencies,
  optionalDependencies: deployed.optionalDependencies,
}, null, 2) + '\n');
