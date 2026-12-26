import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, readdir, writeFile, mkdir, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {dataFormats, releaseFrom} from '../../shared/releases.ts';
import {androidRelease, collectAssets, desktopArchive, releaseVersion} from '../release.mjs';

const base = '1.2.3';
const sha = 'a'.repeat(40);
const preview = 'v1.2.3-nightly.202612120915.301';
const targets = ['win32','darwin','linux'];
const cpus = ['x64','arm64'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');


for (const [tag,channel,android,ios] of [
  ['v'+base,'stable','https://play.google.com/store/apps/details?id=dev.lumensight.mobile','https://apps.apple.com/app/id1000000000'],
  [preview,'nightly','https://play.google.com/apps/testing/dev.lumensight.mobile','https://testflight.apple.com/join/ABcd1234'],
]) {
  test('store links require the exact published version, platform and track on '+tag, () => {
    const version = tag.slice(1);
    const stores = {version,android,ios};
    const marker = data => '<!-- lumensight-stores ' + JSON.stringify(data) + ' -->';
    const read = body => releaseFrom({draft:false,prerelease:channel === 'nightly',
      target_commitish:sha,tag_name:tag,assets:[],body},channel);
    assert.deepEqual(read(marker(stores)+'\r\n## Changes\r\nInstall').stores,{android,ios});
    assert.deepEqual(read(marker({version,ios})).stores,{ios});
    assert.equal(read(marker(stores)).notes.includes('lumensight-stores'),false);
    for (const bad of [null, [], {version}, {...stores,extra:true}, {...stores,ios:null},
        {...stores,version:'1.2.4'}, {...stores,android:android+'&redirect=elsewhere'},
        {...stores,ios:'https://apps.apple.com.example.com/app/id1000000000'},
        {...stores,ios:channel === 'stable' ? 'https://testflight.apple.com/join/ABcd1234' : 'https://apps.apple.com/app/id1000000000'}]) {
      assert.equal(read(marker(bad)).stores, undefined);
    }
    assert.equal(read(marker(stores)+'\n'+marker(stores)).stores,undefined);
    assert.equal(read('<!-- lumensight-stores { -->').stores,undefined);
    assert.equal(read('## Changes\nInstall').stores,undefined);
  });
}

async function artifacts(t,tag) {
  const dir = await mkdtemp(join(tmpdir(),'LumenSight publish '));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const input = join(dir,'downloads');
  const output = join(dir,'release');
  const desktop = join(input,'desktop');
  const feed = join(input,'feed');
  const {version} = releaseVersion(base,tag);
  await mkdir(desktop,{recursive:true});
  await mkdir(join(input,'guide'));
  await writeFile(join(input,'guide','standalone.html'), '<meta name="guide-version" content="'+version+
    '"><script type="importmap"></script><button data-settings>Preferences</button>');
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
  const files = join(input,'packages');
  await mkdir(files);
  for (const [platform,kinds] of Object.entries({win32:['msi'],darwin:['pkg'],linux:['deb','rpm']})) {
    for (const arch of cpus) for (const kind of kinds) {
      const name = `LumenSight-${version}-${platform}-${arch}.${kind}`;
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
  execFileSync(process.execPath,[join(dir,'scripts','publish.mjs'),'--input',files,'--feed',feed,'--require-complete'],
    {env:{...process.env,LUMEN_RELEASE_VERSION:version}});
  return {input,output,desktop,feed,run:() => collectAssets({base,tag,sha,input,output,mobile:input})};
}

test('channel derives only from the exact package version and a valid immutable tag', () => {
  assert.deepEqual(releaseVersion(base),{version:base,tag:'v'+base,nightly:false});
  assert.equal(releaseVersion(base,preview).nightly,true);
  assert.equal(desktopArchive(base,'linux','x64'),'LumenSight-Desktop-1.2.3-linux-x64.tar.gz');
  for (const invalid of ['1.2.3','v1.2.4','v1.2.30',preview+'/../secret',preview+'\n',preview+'-latest',preview+'999999','v1.2.3-nightly']) {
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
  test('publication rejects a mismatched, hosted or missing guide for '+tag, async t => {
    const {input,run} = await artifacts(t,tag);
    const guide = join(input,'guide','standalone.html');
    const valid = await readFile(guide,'utf8');
    for (const invalid of [valid.replace(tag.slice(1),'0.0.1'),valid.replace('importmap','module'),valid.replace('data-settings','')]) {
      await writeFile(guide,invalid);
      await assert.rejects(run(), /guide does not match/u);
    }
    await rm(guide);
    await assert.rejects(run(),/ENOENT/u);
  });

  test('checksums cover every published asset for '+tag, async t => {
    const {run,output} = await artifacts(t,tag);
    await run();
    const list = (await readFile(join(output,'SHA256SUMS'),'utf8')).trim().split('\n');
    assert.equal(list.length,26);
    for (const line of list) {
      const [expected,name] = line.split('  ');
      assert.equal(digest(await readFile(join(output,name))), expected);
    }
    const files = await readdir(output);
    assert.equal(files.length,list.length+1);
    assert.ok(files.includes('LumenSight-Mobile-' + tag.slice(1) + '-source.tar.gz'));
    assert.ok(files.includes('manifest.json'));
    assert.ok(files.includes('LumenSight-'+tag.slice(1)+'-guide.html'));
    assert.equal(files.filter(file => file.startsWith('LumenSight-'+tag.slice(1)+'-') && /\.(msi|pkg|deb|rpm)$/u.test(file)).length,8);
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
