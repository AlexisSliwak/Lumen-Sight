import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {mobileStores} from './mobile-stores.mjs';

const {LUMEN_RELEASE_VERSION: version, GITHUB_REPOSITORY: repo, RELEASE_CHANNEL: channel} = process.env;
const {version: base} = JSON.parse(await readFile('package.json', 'utf8'));
if (!repo || !version || !/^\d+\.\d+\.\d+(?:-nightly\.\d{12}\.[1-9]\d*)?$/.test(version) ||
    version.split('-')[0] !== base || channel !== (base === version ? 'stable' : 'nightly')) {
  throw new Error('Check the release version, repository and channel.');
}
const mobile = mobileStores(process.env.MOBILE_STORES, base, channel);
if (mobile && mobile.version !== version) throw new Error('Store and installer versions differ.');
const {releases} = JSON.parse(await readFile('feed/manifest.json', 'utf8'));
const artifacts = releases.find(row => row.version === version)?.artifacts;
if (artifacts?.length !== 8) throw new Error('Expected all eight desktop installers.');
const download = 'https://github.com/' + repo + '/releases/download/v' + version + '/';
const heading = channel === 'nightly' ? 'Nightly preview' : 'Stable release';
const lines = ['# LumenSight ' + version + ' · ' + heading, '',
  'Choose the installer for your computer, then open LumenSight Editor. Home controls opens your properties, devices, settings and guide.',
  '', '| System | Intel or AMD (x64) | ARM64 |', '| --- | --- | --- |'];
const sums = [];
const guide = await readFile('guide-site/dist/standalone.html');
const page = guide.toString('utf8');
if (!page.includes('<meta name="guide-version" content="' + version + '">') ||
    !page.includes('<script type="importmap">') || !page.includes('data-settings')) {
  throw new Error('The standalone guide does not match this release.');
}
const guideName = 'LumenSight-' + version + '-guide.html';
await mkdir('publish');
for (const [os, platform, kind] of [
  ['Windows', 'win32', 'msi'], ['macOS', 'darwin', 'pkg'],
  ['Debian and Ubuntu', 'linux', 'deb'], ['Fedora and RHEL', 'linux', 'rpm'],
]) {
  const links = [];
  for (const arch of ['x64', 'arm64']) {
    const name = `LumenSight-${version}-${platform}-${arch}.${kind}`;
    const path = 'artifacts/' + version + '/' + name;
    const asset = artifacts.find(a => a.platform === platform && a.arch === arch && a.kind === kind && a.path === path);
    if (!asset) throw new Error('Missing installer ' + name);
    const input = join('feed', path);
    const hash = createHash('sha256');
    let size = 0;
    for await (const part of createReadStream(input)) { hash.update(part); size += part.length; }
    if (size !== asset.size || hash.digest('hex') !== asset.sha256) throw new Error('Invalid package ' + name);
    await copyFile(input, join('publish', name));
    sums.push(asset.sha256 + '  ' + name);
    links.push('[' + kind.toUpperCase() + ' · ' + arch + '](' + download + name + ')');
  }
  lines.push('| ' + os + ' | ' + links.join(' | ') + ' |');
}
lines.push('', 'Linux users need a Secret Service keyring and secret-tool to sign in. Local editing works without an account.');
if (process.env.SIGNED_PACKAGES !== 'true') lines.push('', 'These installers are unsigned. Review the checksums and your device policies before installing.');
await writeFile(join('publish', guideName), guide);
sums.push(createHash('sha256').update(guide).digest('hex') + '  ' + guideName);
lines.push('', '[Open the offline operator guide](' + download + guideName +
  ') · Save the HTML file and open it in your browser. Export progress from the previous guide before switching.',
  '', '<!-- lumensight-guide-data 1 -->');
lines.push('', '[Verify the package checksums](' + download + 'SHA256SUMS)');
if (mobile) {
  lines.push('', '## Phones', '');
  if (mobile.android) lines.push('- [Google Play' + (channel === 'nightly' ? ' testing' : '') + '](' + mobile.android + ')');
  if (mobile.ios) lines.push('- [' + (channel === 'nightly' ? 'TestFlight' : 'App Store') + '](' + mobile.ios + ')');
  lines.push('', '<!-- lumensight-mobile-v1 ' + JSON.stringify(mobile) + ' -->');
}
const changes = (await readFile('CHANGELOG.md', 'utf8')).replaceAll('\r', '').split('## ' + base + '\n')[1]?.split('\n## ')[0]?.trim();
if (!changes) throw new Error('Add the current changelog before publishing.');
lines.push('', '<!-- lumensight-desktop-data 1 -->', '', '## Changes', '', changes);
await writeFile('publish/SHA256SUMS', sums.join('\n') + '\n');
await writeFile('release-notes.md', lines.join('\n') + '\n');
