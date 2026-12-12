import {spawnSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {Buffer} from 'node:buffer';

// Exercise the image reader loaded by the project's Metro configuration.
const projectRequire = createRequire(resolve(__dirname, '../package.json'));
const configRequire = createRequire(projectRequire.resolve('@react-native/metro-config'));
const assetsPath = join(dirname(configRequire.resolve('metro')), 'Assets.js');
const probe = `
  try {
    const result = require(process.argv[1]).getAssetSize('png', Buffer.from(process.argv[2], 'base64'), 'renamed.png');
    console.log(JSON.stringify({accepted: true, ...result}));
  } catch (error) {
    console.log(JSON.stringify({accepted: false, error: error.message}));
  }
`;
function inspect(bytes: Uint8Array): unknown {
  // A future regression must fail the test, not hang the entire Jest worker.
  const child = spawnSync(process.execPath,
    ['--max-old-space-size=128', '-e', probe, assetsPath, Buffer.from(bytes).toString('base64')],
    {encoding: 'utf8', timeout: 2000, windowsHide: true});
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  return JSON.parse(child.stdout) as unknown;
}
function icns(size: number) {
  const bytes = Buffer.alloc(16);
  bytes.write('icns'); bytes.writeUInt32BE(16, 4);
  bytes.write('ICON', 8); bytes.writeUInt32BE(size, 12);
  return bytes;
}
function jxl(size: number) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(12); bytes.write('JXL ', 4);
  bytes.writeUInt32BE(12, 12); bytes.write('ftyp', 16); bytes.write('jxl ', 20);
  bytes.writeUInt32BE(size, 24); bytes.write('jxlp', 28);
  return bytes;
}
test.each([0, 1, 7])('Metro rejects ICNS zero/short entries renamed .png (%i)', size => {
  expect(inspect(icns(size))).toMatchObject({accepted: false, error: 'Invalid png image asset: renamed.png'});
});
test.each([0, 1, 7])('Metro rejects JXL zero/short boxes renamed .png (%i)', size => {
  expect(inspect(jxl(size))).toMatchObject({accepted: false, error: 'Invalid png image asset: renamed.png'});
});
test('Metro rejects malformed HEIF box lengths without parser loops', () => {
  const bytes = Buffer.alloc(24);
  bytes.writeUInt32BE(16); bytes.write('ftyp', 4); bytes.write('heic', 8); bytes.write('meta', 20);
  expect(inspect(bytes)).toMatchObject({accepted: false, error: 'Invalid png image asset: renamed.png'});
});
test('Metro reads PNG dimensions and rejects an ICNS container renamed as PNG', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  expect(inspect(png)).toEqual({accepted: true, width: 1, height: 1});
  expect(inspect(icns(8))).toEqual({accepted: false, error: 'Invalid png image asset: renamed.png'});
});

test('Metro selects the platform asset and reports dimensions in logical pixels', async () => {
  const {getAssetData} = projectRequire(assetsPath);
  const dir = await mkdtemp(join(tmpdir(), 'lumen-metro-assets-'));
  const fallback = join(dir, 'icon.svg');
  const android = join(dir, 'icon@2x.android.svg');
  try {
    await writeFile(fallback, '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="12"/>');
    await writeFile(android, '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"/>');
    await expect(getAssetData(fallback, 'icon.svg', [], 'android', '/assets')).resolves
      .toMatchObject({type: 'svg', width: 32, height: 16, scales: [2], files: [android]});
    await expect(getAssetData(fallback, 'icon.svg', [], 'ios', '/assets')).resolves
      .toMatchObject({type: 'svg', width: 8, height: 12, scales: [1], files: [fallback]});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
