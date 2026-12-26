import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, readdir, writeFile, mkdir, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {dataFormats} from '../../shared/releases.ts';
import {androidRelease, collectAssets, desktopArchive, releaseVersion} from '../release.mjs';

const base = '1.2.3';
const sha = 'a'.repeat(40);
const preview = 'v1.2.3-nightly.202612120915.301';
const targets = ['win32','darwin','linux'];
const cpus = ['x64','arm64'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function artifacts(t,tag) {
  const dir = await mkdtemp(join(tmpdir(),'LumenSight publish '));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const input = join(dir,'downloads');
  const output = join(dir,'release');
  const desktop = join(input,'desktop');
  const feed = join(input,'feed');
  const {version,nightly} = releaseVersion(base,tag);
  await mkdir(desktop,{recursive:true});
  const phone = `LumenSight-Mobile-${version}-source.tar.gz`;
  await writeFile(join(input,phone),phone);
  for (const platform of targets) {
    for (const arch of cpus) {
      const name = desktopArchive(version,platform,arch);
      await writeFile(join(desktop,name),name);
      for (const kind of {win32:['msi'],darwin:['pkg'],linux:['deb','rpm']}[platform]) {
        const installer = `LumenSight-Desktop-${version}-${platform}-${arch}.${kind}`;
        await writeFile(join(desktop,installer),installer);
      }
    }
  }
  if (!nightly) {
    const files = join(input,'packages');
    await mkdir(files);
    for (const [platform,kinds] of Object.entries({win32:['msi'],darwin:['pkg'],linux:['deb','rpm']})) {
      for (const arch of cpus) for (const kind of kinds) {
        const name = `LumenSight-${base}-${platform}-${arch}.${kind}`;
        await writeFile(join(files,name),name);
      }
    }
    // Exercise the real feed publisher and its exact manifest schema.
    const publish = new URL('../publish-local-feed.mjs',import.meta.url);
    const source = await readFile(publish);
    await mkdir(join(dir,'scripts'));
    await mkdir(join(dir,'shared'));
    await writeFile(join(dir,'shared','releases.ts'),await readFile(new URL('../../shared/releases.ts',import.meta.url)));
    await writeFile(join(dir,'scripts','publish.mjs'),source);
    await writeFile(join(dir,'package.json'),JSON.stringify({version:base,type:'module'}));
    await writeFile(join(dir,'CHANGELOG.md'),'## ' + base + '\n\n- Fixture\n');
    execFileSync(process.execPath,[join(dir,'scripts','publish.mjs'),'--input',files,'--feed',feed,'--require-complete']);
  }
  return {input,output,desktop,feed,run:() => collectAssets({base,tag,sha,input,output,mobile:input})};
}

test('channel derives only from the exact package version and a valid immutable tag', () => {
  assert.deepEqual(releaseVersion(base),{version:base,tag:'v'+base,nightly:false});
  assert.equal(releaseVersion(base,preview).nightly,true);
  assert.equal(desktopArchive(base,'linux','x64'),'LumenSight-Desktop-1.2.3-linux-x64.tar.gz');
  for (const invalid of ['1.2.3','v1.2.4','v1.2.30',preview+'/../secret',preview+'\n',preview+'-latest','v1.2.3-nightly']) {
    assert.throws(()=>releaseVersion(base,invalid));
  }
  assert.throws(()=>releaseVersion('../1.2.3'));
});

for (const tag of ['v'+base,preview]) {
  test('signed Android delivery is conditional, versioned and covered by checksums for '+tag, async t => {
    const {input,output} = await artifacts(t,tag);
    const signer = 'b'.repeat(64);
    const android = androidRelease('42',signer);
    assert.deepEqual(android,{signer,versionCode:52});
    assert.equal(androidRelease('42',''),undefined);
    for (const bad of ['wrong',0,2_100_000_001]) assert.throws(() => androidRelease(bad,signer));
    assert.throws(() => androidRelease('42','unknown'));
    const apk = 'LumenSight-Mobile-' + tag.slice(1) + '-android.apk';
    const publish = () => collectAssets({base,tag,sha,input,output,mobile:input,android});
    await assert.rejects(publish(), /ENOENT/u);
    await rm(output,{recursive:true,force:true});
    await mkdir(join(input,'android'));
    const bytes = Buffer.from('test signed input');
    await writeFile(join(input,'android',apk),bytes);
    await publish();
    const info = JSON.parse(await readFile(join(output,'build.json'),'utf8'));
    assert.deepEqual(info.android,android);
    assert.ok((await readFile(join(output,'SHA256SUMS'),'utf8')).includes(digest(bytes) + '  ' + apk));
  });

  test('publication requires a full studio installer for every platform on '+tag, async t => {
    const {run,desktop} = await artifacts(t,tag);
    for (const file of await readdir(desktop)) {
      if (!/\.(msi|pkg|deb|rpm)$/u.test(file)) continue;
      await rm(join(desktop,file));
      await assert.rejects(run(),/Missing studio installer/u);
      await writeFile(join(desktop,file),file);
    }
  });
  test('checksums cover every published asset for '+tag, async t => {
    const {run,output} = await artifacts(t,tag);
    await run();
    const list = (await readFile(join(output,'SHA256SUMS'),'utf8')).trim().split('\n');
    assert.equal(list.length,tag === preview ? 16 : 25);
    for (const line of list) {
      const [expected,name] = line.split('  ');
      assert.equal(digest(await readFile(join(output,name))), expected);
    }
    const files = await readdir(output);
    assert.equal(files.length,list.length+1);
    assert.ok(files.includes('LumenSight-Mobile-' + tag.slice(1) + '-source.tar.gz'));
    assert.equal(files.includes('manifest.json'),tag !== preview);
    assert.equal(files.filter(file => file.startsWith('LumenSight-Desktop-')).length,14);
    const info = JSON.parse(await readFile(join(output,'build.json'),'utf8'));
    assert.deepEqual(info,{tag,sha,channel:tag === preview ? 'nightly' : 'stable',formats:dataFormats});
    await assert.rejects(run(), /EEXIST/u);
  });
}

test('missing or unexpected archives, indirect files and corrupt native payloads stop publication',async t=>{
  const {run,desktop,feed,output} = await artifacts(t,'v'+base);
  const archive = join(desktop,desktopArchive(base,'linux','arm64'));
  const extra = join(desktop,'unreviewed.txt');
  await writeFile(extra,'test');
  await assert.rejects(run(),/Unexpected files/u);
  await rm(extra);
  await rm(archive);
  await assert.rejects(run(),/Missing archive/u);
  if (process.platform !== 'win32') {
    await symlink(join(feed,'manifest.json'),archive);
    await assert.rejects(run(),/regular file/u);
    await rm(archive);
    await rm(output,{recursive:true});
  }
  await writeFile(archive,'test');
  await writeFile(join(feed,'artifacts',base,'LumenSight-1.2.3-linux-x64.deb'),'modified');
  await assert.rejects(run(),/digest or size mismatch/u);
});
