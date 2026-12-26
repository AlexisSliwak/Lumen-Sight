import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {access, cp, mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {desktopArchive, releaseVersion} from './release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(root, 'desktop');
const {version: base} = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const {version,nightly} = releaseVersion(base, process.env.LUMEN_RELEASE_TAG || undefined);
const run = Number(version.split('.').at(-1));
const bundleVersion = nightly ? `1.${Math.floor(run / 65536)}.${run % 65536}` : base;
const title = nightly ? 'LumenSight Nightly' : 'LumenSight';
const identifier = nightly ? 'io.lumensight.studio.nightly' : 'io.lumensight.studio';
const require = createRequire(join(desktop, 'package.json'));
const dist = join(dirname(require.resolve('electron/package.json')), 'dist');
const {arch, platform} = process;
if (!['win32','linux','darwin'].includes(platform) || !['arm64','x64'].includes(arch)) {
  throw new Error('Unsupported desktop package host.');
}
const mac = platform === 'darwin';
const windows = platform === 'win32';
const suffix = windows ? '.exe' : '';
const install = join(root, 'outputs/package');
const native = mac ? join(install, 'Applications/LumenSight Editor.app/Contents/Resources') :
  windows ? install : join(install, 'opt/lumensight');
const outputs = join(root, 'outputs/desktop');
const name = title + (mac ? '.app' : '');
const destination = join(outputs, name);
const resources = join(destination, mac ? 'Contents/Resources' : 'resources');
const entry = join(resources, 'app');
const engine = join(resources, 'engine');
const binary = mac ? join(destination, 'Contents/MacOS/Electron') : join(destination, 'LumenSight' + suffix);

// Reuse the payload that passed CTest and the native installation gate. Never
// take node_modules, live sessions or native DLLs from a system installation.
await rm(install, {recursive: true, force: true});
execFileSync('cmake', ['--install', 'build-package', '--config', 'Release', '--prefix', install],
  {cwd: root, stdio: 'inherit'});
const executables = mac ? join(native, '..', 'MacOS') : join(native, 'native');
await access(join(executables, 'lumen_editor_native' + suffix));
for (const path of ['app/dist/cli/desktop-service.js',
    'app/dist/shared/occupancy.js', 'app/dist/edge/generated/lumen_v2.js', 'guide/index.html',
    'app/dist/node_modules/ws/package.json', 'app/dist/node_modules/@bufbuild/protobuf/package.json', windows ? 'runtime/node.exe' : 'runtime/bin/node']) {
  await access(join(native, path));
}
if (windows) await access(join(native, 'native/lumen_session_dpapi.exe'));
if (mac) await access(join(executables, 'lumen_session_keychain'));
if (JSON.parse(await readFile(join(native,'app/package.json'),'utf8')).version !== version) {
  throw new Error('The packaged editor does not match this Studio release. Reconfigure the native build.');
}
await rm(outputs, {recursive: true, force: true});
await mkdir(outputs, {recursive:true});
await cp(mac ? join(dist, 'Electron.app') : dist, destination,
  {recursive:true, verbatimSymlinks:true});
await rm(join(resources, 'default_app.asar'), {force:true});
await mkdir(entry, {recursive:true});
await cp(native, engine, {recursive:true, verbatimSymlinks:true});
if (mac) await cp(executables, join(engine, 'native'), {recursive:true, verbatimSymlinks:true});
await cp(join(desktop,'dist'), join(engine,'app/desktop/dist'), {recursive:true});
await writeFile(join(entry,'package.json'), JSON.stringify({
  name: nightly ? 'lumensight-nightly' : 'lumensight', productName: title, version, platform, arch, main: 'launch.cjs',
},null,2)+'\n');
await writeFile(join(entry,'launch.cjs'), "require('../engine/app/desktop/dist/main.cjs');\n");
if (mac) {
  for (const file of ['LICENSE','LICENSES.chromium.html']) {
    await cp(join(dist,file), join(resources,file));
  }
  const bundle = (folder, display, identifier) => {
    const plist = join(folder,'Contents/Info.plist');
    for (const [key, value] of Object.entries({CFBundleName:display, CFBundleDisplayName:display,
      CFBundleIdentifier:identifier, CFBundleShortVersionString:base, CFBundleVersion:bundleVersion})) {
      execFileSync('plutil', ['-replace',key,'-string',value,plist]);
    }
  };
  bundle(destination,title,identifier);
  const iconset = join(install, 'Studio.iconset');
  const icon = join(desktop, 'dist', nightly ? 'icon-nightly.png' : 'icon-stable.png');
  await mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const file = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
      execFileSync('sips', ['-z', pixels, pixels, icon, '--out', join(iconset, file)]);
    }
  }
  const bundleIcon = join(resources, 'electron.icns');
  await rm(bundleIcon);
  execFileSync('iconutil', ['-c', 'icns', '-o', bundleIcon, iconset]);
  const frameworks = join(destination,'Contents/Frameworks');
  for (const [i,file] of (await readdir(frameworks)).filter(f=>f.startsWith('Electron Helper') && f.endsWith('.app')).entries()) {
    // Helpers are found by the Electron framework under their original names.
    execFileSync('plutil', ['-replace','CFBundleIdentifier','-string',identifier+'.helper'+i,
      join(frameworks,file,'Contents/Info.plist')]);
  }
  // Local distribution uses an ad hoc signature. No Developer ID or notarization is implied.
  execFileSync('codesign',['--force','--deep','--sign','-',destination],{stdio:'inherit'});
  execFileSync('codesign',['--verify','--deep','--strict',destination],{stdio:'inherit'});
} else {
  await rename(join(destination, 'electron'+suffix), binary);
  if (windows && (await readdir(destination)).includes('electron_wer.dll')) {
    await rename(join(destination,'electron_wer.dll'),join(destination,'LumenSight_wer.dll'));
  }
}
await access(binary);
const archive = desktopArchive(version,platform,arch);
const options = {cwd:outputs, stdio:'inherit'};
if (mac) execFileSync('ditto',['-c','-k','--sequesterRsrc','--keepParent',name,archive],options);
else if (windows) execFileSync('7z.exe',['a','-tzip','-mx=7','-mmt=2',archive,name],options);
else execFileSync('tar',['-czf',archive,name],options);
console.log('Packaged',join(outputs,archive));
