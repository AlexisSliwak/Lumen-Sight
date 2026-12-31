import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const arguments_ = process.argv.slice(2);
if (arguments_.some((argument) => argument !== '--check')) {
  throw new Error('Usage: node scripts/generate-protocol.mjs [--check]');
}
const check = arguments_.includes('--check');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(join(tmpdir(), 'lumen-protocol-'));
try {
  const compiler = join(root, 'node_modules', '@bufbuild', 'buf', 'bin', 'buf');
  const plugin = join(root, 'node_modules', 'ts-proto', 'protoc-gen-ts_proto');
  // Only the plugin needs x64 Node on Windows ARM64. Buf runs natively.
  const pluginNode = process.env.LUMEN_TS_PROTO_NODE || process.execPath;
  const options = ['oneof=unions-value', 'useExactTypes=false'];
  const targets = [
    {out: 'edge/generated', opt: options},
    // Mobile uses only the binary codec and has no browser Base64 globals.
    {out: 'mobile/src/generated', opt: [...options, 'outputJsonMethods=false']},
  ];
  const template = {
    version: 'v2',
    plugins: targets.map(target => ({local: [pluginNode, plugin], ...target})),
  };
  const generated = spawnSync(process.execPath, [
    compiler, 'generate', 'lumen_v2.proto', '--timeout', '55s',
    '--template', JSON.stringify(template), '--output', temporary,
  ], {
    cwd: join(root, 'protocol'),
    env: {...process.env, BUF_CACHE_DIR: join(temporary, 'cache')},
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  if (generated.error) throw generated.error;
  if (generated.status !== 0) {
    throw new Error(`Protocol generation failed: ${generated.stderr.trim()}`);
  }

  const outputs = await Promise.all(targets.map(async ({out}) => {
    const target = `${out}/lumen_v2.ts`;
    return {target, output: await readFile(join(temporary, target), 'utf8')};
  }));
  // The standalone edge image builds only its own TypeScript root.
  for (const name of ['wire', 'camera-health', 'light-overrides']) {
    outputs.push({
      target: `edge/generated/${name}.ts`,
      output: `// Generated from shared/${name}.ts by pnpm run protocol:generate.\n` +
        await readFile(join(root, 'shared', name + '.ts'), 'utf8'),
    });
  }
  const stale = [];
  for (const {target, output} of outputs) {
    const path = join(root, target);
    if (check) {
      // Git may check text files out as CRLF on Windows.
      const existing = await readFile(path, 'utf8');
      if (existing.replaceAll('\r\n', '\n') !== output.replaceAll('\r\n', '\n')) stale.push(target);
    } else {
      await writeFile(path, output);
    }
  }
  if (stale.length) {
    throw new Error(`Generated protocol bindings are stale: ${stale.join(', ')}. Run pnpm run protocol:generate.`);
  }
  console.log(check ? 'Protocol bindings match the schema.' : 'Updated Node and mobile protocol bindings.');
} finally {
  await rm(temporary, {recursive: true, force: true});
}
