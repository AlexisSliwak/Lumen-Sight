import {execFileSync} from 'node:child_process';
import {build} from 'esbuild';
import {copyFile, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';

const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve('electron/install.js')], {stdio: 'inherit'});
const options = {bundle: true, logLevel: 'info', legalComments: 'external', minify: true};
await rm('dist', {recursive: true, force: true});
await mkdir('dist');
await Promise.all([
  copyFile('../models/manifest.json', 'dist/manifest.json'),
  build({...options, platform: 'node', target: 'node24', format: 'cjs',
    entryPoints: ['src/main.ts', 'src/preload.ts'], outdir: 'dist', outExtension: {'.js': '.cjs'},
    external: ['electron', '../../dist/cli/*']}),
  build({...options, platform: 'browser', target: 'chrome140', format: 'iife', jsx: 'automatic',
    entryPoints: ['src/renderer.tsx'], outfile: 'dist/room.js',
    loader: {'.woff2': 'file'}, assetNames: '[name]'}),
  ...['index.html', 'study.html', 'compose.yaml', 'mark.svg', 'icon-stable.png', 'icon-nightly.png']
    .map(file => copyFile('src/' + file, 'dist/' + file)),
]);
const licenses = [];
for (const name of ['react', 'react-dom', 'lucide-react', '@fontsource-variable/manrope', '@fontsource-variable/inter']) {
  const root = dirname(require.resolve(name + '/package.json'));
  licenses.push(name + '\n' + await readFile(join(root, 'LICENSE'), 'utf8'));
}
await writeFile('dist/NOTICES.txt', licenses.join('\n\n'));
