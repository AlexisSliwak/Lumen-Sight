import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2];
let command;
let args;
let cwd = root;
if (mode === 'android' || mode === 'android-test') {
  cwd = resolve(root, 'android');
  const task = mode === 'android' ? 'assembleDebug' : 'testDebugUnitTest';
  command = 'bash';
  args = ['./gradlew', task];
} else if (mode === 'ios') {
  if (process.platform !== 'darwin') {
    throw new Error('The unsigned iOS build requires macOS and Xcode.');
  }
  command = 'xcodebuild';
  args = ['-workspace', 'ios/Runner.xcworkspace', '-scheme', 'Runner',
    '-configuration', 'Debug', '-sdk', 'iphoneos',
    '-destination', 'generic/platform=iOS',
    '-derivedDataPath', 'ios/build', 'CODE_SIGNING_ALLOWED=NO', 'build'];
} else {
  throw new Error('Usage: node scripts/build.mjs android|android-test|ios');
}
const result = spawnSync(command, args, {cwd, stdio: 'inherit', windowsHide: true});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
