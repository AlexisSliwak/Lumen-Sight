import assert from 'node:assert/strict';
import {isBuiltin} from 'node:module';
import {readdirSync, readFileSync} from 'node:fs';
import {join, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('desktop runtime dependencies match the imports shipped by CPack', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const dist = join(root, 'dist');
  const files = [join(dist, 'edge', 'generated', 'lumen_v2.js')];
  for (const tree of ['cli', 'shared']) {
    const base = join(dist, tree);
    for (const file of readdirSync(base, {recursive: true, encoding: 'utf8'})) {
      if (tree === 'cli' && ['main.js', 'application.js', 'dashboard.js'].includes(file)) continue;
      if (file.endsWith('.js') && !file.split(sep).includes('tests')) files.push(join(base, file));
    }
  }
  const imports = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const {fileName} of ts.preProcessFile(source, true, true).importedFiles) {
      if (fileName.startsWith('.') || isBuiltin(fileName)) continue;
      const parts = fileName.split('/');
      imports.add(parts.slice(0, fileName.startsWith('@') ? 2 : 1).join('/'));
    }
  }
  const manifest = JSON.parse(readFileSync(join(root, 'packaging', 'desktop', 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const declared = {...manifest.dependencies, ...manifest.optionalDependencies};
  assert.deepEqual(Object.keys(declared).sort(), [...imports].sort());
});
