import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile, lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {androidPackageName, dataFormats, desktopPackageName, storeAvailability} from '../shared/releases.ts';

export function releaseVersion(base, tag = 'v' + base) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(base)) {
    throw new Error('Expected a numeric package version.');
  }
  const suffix = tag.slice(base.length + 1);
  if (!tag.startsWith('v' + base) || (suffix && !/^-nightly\.\d{12}\.[1-9]\d*$/u.test(suffix))) {
    throw new Error('Release tag must match the package version and channel.');
  }
  if (suffix && Number(suffix.split('.').at(-1)) > 16_777_215) {
    throw new Error('Nightly revision is outside the installer range.');
  }
  return {version: tag.slice(1), nightly: Boolean(suffix), tag};
}

export function mobileStores(raw, base, channel) {
  if (!raw) return;
  const data = JSON.parse(raw);
  const version = data?.version;
  if (typeof version !== 'string' || releaseVersion(base, 'v' + version).nightly !== (channel === 'nightly')) {
    throw new Error('The store build must match the release version and channel.');
  }
  const links = storeAvailability(data, version, channel);
  if (!links) throw new Error('Provide an official store link for the selected track.');
  return {version, ...links};
}

// Direct distribution is opt-in. One publication workflow numbers both channels
// above the original Android build (10). Never substitute a CI test certificate.
export function androidRelease(runNumber, certificate) {
  if (!certificate) return;
  const versionCode = 10 + Number(runNumber);
  if (!/^[1-9]\d*$/u.test(runNumber) || versionCode > 2_100_000_000 ||
      !/^[a-fA-F0-9]{64}$/u.test(certificate)) {
    throw new Error('Expected a valid release run number and the Android certificate SHA-256.');
  }
  return {versionCode, signer:certificate.toLowerCase()};
}

export function desktopArchive(version, platform, arch) {
  return desktopPackageName(version, platform, arch, platform === 'linux' ? 'tar.gz' : 'zip');
}

async function fingerprint(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size === 0) throw new Error('Invalid release file ' + basename(file));
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return {size: stat.size, sha256: hash.digest('hex')};
}

const platforms = {linux:['deb','rpm'], darwin:['pkg'], win32:['msi']};
export function studioDownloads(repository, tag, standalone = false) {
  const version = tag.slice(1);
  const link = (platform,arch,kind) => {
    const name = standalone ? `LumenSight-${version}-${platform}-${arch}.${kind}`
      : desktopPackageName(version,platform,arch,kind);
    return `[${kind.toUpperCase()}](https://github.com/${repository}/releases/download/${tag}/${name})`;
  };
  const lines = ['| ' + (standalone ? 'Editor only' : 'Install LumenSight') + ' | x64 (Intel, AMD) | ARM64 (Apple silicon, ARM) |',
    '| --- | --- | --- |'];
  for (const [platform,label] of [['win32','Windows'],['darwin','macOS'],['linux','Linux']]) {
    const cells = ['x64','arm64'].map(arch => platforms[platform].map(kind => link(platform,arch,kind)).join(' · '));
    lines.push(`| ${label} | ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

export async function collectAssets({base, tag, input, output, sha, mobile, android}) {
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error('A full commit SHA is required.');
  const {version, nightly} = releaseVersion(base, tag);
  const desktop = join(input,'desktop');
  const feed = join(input,'feed');
  const archives = new Set(await readdir(desktop));
  const installers = new Map();
  const manifest = JSON.parse(await readFile(join(feed,'manifest.json'), 'utf8'));
  const release = manifest.releases.find(item => item.version === version);
  if (manifest.schemaVersion !== 1 || manifest.releases.length !== 1 || release?.artifacts.length !== 8 ||
      release.desktopFormat !== dataFormats.desktop || !release.notes?.trim()) {
    throw new Error('Expected a single complete installer release.');
  }
  for (const item of release.artifacts) installers.set(item.path,item);
  const guide = join(input,'guide','standalone.html');
  if (!(await lstat(guide)).isFile()) throw new Error('Expected a regular file for the guide.');
  const page = await readFile(guide,'utf8');
  if (!page.includes('<meta name="guide-version" content="' + version + '">') ||
      !page.includes('<script type="importmap">') || !page.includes('data-settings')) {
    throw new Error('The standalone guide does not match this release.');
  }
  const phone = `LumenSight-Mobile-${version}-source.tar.gz`;
  const files = [
    {name: phone, source: join(mobile, phone)},
    {name: `LumenSight-${version}-guide.html`, source: guide},
    {name:'manifest.json',source:join(feed,'manifest.json')},
  ];
  if (android) {
    const apk = androidPackageName(version);
    files.push({name:apk, source:join(input,'android',apk)});
  }
  for (const [platform, kinds] of Object.entries(platforms)) {
    for (const arch of ['x64','arm64']) {
      const name = desktopArchive(version,platform,arch);
      if (!archives.delete(name)) throw new Error('Missing archive ' + name);
      files.push({name, source:join(desktop,name)});
      for (const kind of kinds) {
        const studio = desktopPackageName(version,platform,arch,kind);
        if (!archives.delete(studio)) throw new Error('Missing studio installer ' + studio);
        files.push({name:studio, source:join(desktop,studio)});
        const pkg = `LumenSight-${version}-${platform}-${arch}.${kind}`;
        const path = `artifacts/${version}/${pkg}`;
        const item = installers.get(path);
        if (item?.platform !== platform || item.arch !== arch || item.kind !== kind) {
          throw new Error('Missing or inconsistent installer ' + pkg);
        }
        files.push({name:pkg, source:join(feed,path), expected:item});
      }
    }
  }
  if (archives.size) throw new Error('Unexpected files in desktop artifacts.');
  // A fresh destination prevents stale downloads from an earlier attempt leaking into a release.
  await mkdir(output);
  const hashes = [];
  for (const {name,source,expected} of files) {
    if (!(await lstat(source)).isFile()) throw new Error('Expected a regular file ' + name);
    const path = join(output,name);
    await copyFile(source,path);
    const {size,sha256} = await fingerprint(path);
    if (expected && (expected.size !== size || expected.sha256 !== sha256)) {
      throw new Error('Installer digest or size mismatch for ' + name);
    }
    hashes.push(sha256 + '  ' + name);
  }
  const metadata = 'build.json';
  const info = {tag,sha,channel:nightly ? 'nightly' : 'stable',formats:dataFormats,android};
  await writeFile(join(output,metadata),JSON.stringify(info,null,2)+'\n');
  hashes.push((await fingerprint(join(output,metadata))).sha256 + '  ' + metadata);
  await writeFile(join(output,'SHA256SUMS'),hashes.sort().join('\n')+'\n');
}
