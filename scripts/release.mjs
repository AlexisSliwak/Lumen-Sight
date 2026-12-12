import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile, lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';

export function releaseVersion(base, tag = 'v' + base) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(base)) {
    throw new Error('Expected a numeric package version.');
  }
  const suffix = tag.slice(base.length + 1);
  if (!tag.startsWith('v' + base) || (suffix && !/^-nightly\.\d{12}\.[1-9]\d*$/u.test(suffix))) {
    throw new Error('Release tag must match the package version and channel.');
  }
  return {version: tag.slice(1), nightly: Boolean(suffix), tag};
}

export function desktopArchive(version, platform, arch) {
  return `LumenSight-Desktop-${version}-${platform}-${arch}.${platform === 'linux' ? 'tar.gz' : 'zip'}`;
}

async function fingerprint(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size === 0) throw new Error('Invalid release file ' + basename(file));
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return {size: stat.size, sha256: hash.digest('hex')};
}

const platforms = {linux:['deb','rpm'], darwin:['pkg'], win32:['msi']};
export async function collectAssets({base, tag, input, output, sha, mobile}) {
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error('A full commit SHA is required.');
  const {version, nightly} = releaseVersion(base, tag);
  const desktop = join(input,'desktop');
  const feed = join(input,'feed');
  const archives = new Set(await readdir(desktop));
  const installers = new Map();
  if (!nightly) {
    const manifest = JSON.parse(await readFile(join(feed,'manifest.json'), 'utf8'));
    const release = manifest.releases.find(item => item.version === base);
    if (manifest.schemaVersion !== 1 || manifest.releases.length !== 1 || release?.artifacts.length !== 8) {
      throw new Error('Expected a single complete installer release.');
    }
    for (const item of release.artifacts) installers.set(item.path,item);
  }
  const phone = `LumenSight-Mobile-${version}-source.tar.gz`;
  const files = [{name: phone, source: join(mobile, phone)}];
  for (const [platform, kinds] of Object.entries(platforms)) {
    for (const arch of ['x64','arm64']) {
      const name = desktopArchive(version,platform,arch);
      if (!archives.delete(name)) throw new Error('Missing archive ' + name);
      files.push({name, source:join(desktop,name)});
      if (nightly) continue;
      for (const kind of kinds) {
        const pkg = `LumenSight-${base}-${platform}-${arch}.${kind}`;
        const path = `artifacts/${base}/${pkg}`;
        const item = installers.get(path);
        if (item?.platform !== platform || item.arch !== arch || item.kind !== kind) {
          throw new Error('Missing or inconsistent installer ' + pkg);
        }
        files.push({name:pkg, source:join(feed,path), expected:item});
      }
    }
  }
  if (archives.size) throw new Error('Unexpected files in desktop artifacts.');
  if (!nightly) files.push({name:'manifest.json',source:join(feed,'manifest.json')});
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
  const info = {tag,sha,channel:nightly ? 'nightly' : 'stable'};
  await writeFile(join(output,metadata),JSON.stringify(info,null,2)+'\n');
  hashes.push((await fingerprint(join(output,metadata))).sha256 + '  ' + metadata);
  await writeFile(join(output,'SHA256SUMS'),hashes.sort().join('\n')+'\n');
}
