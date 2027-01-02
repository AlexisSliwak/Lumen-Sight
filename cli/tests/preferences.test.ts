import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {editPreferences, loadPreferences} from '../services/studio-settings.js';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {dataFormats, formatMarker} from '../../shared/releases.js';
import {defaults, exportPreferences} from '../../shared/preferences.js';
import {DesktopPreferences} from '../services/preferences.js';
import {DirectoryUpdateSource, type UpdateCandidate} from '../services/update-source.js';
import {GitHubUpdateSource} from '../services/github-updates.js';
import {updateIdentity, UpdateService, type UpdateState} from '../services/update-service.js';
import {settingsPage} from '../settings-page.js';

const stable = '0.9.1';
const nightly = '0.10.0-nightly.202612200715.1';
const bytes = Buffer.from('inert fixture, never executed');
const sha256 = createHash('sha256').update(bytes).digest('hex');

function releaseFiles(version: string, name: string) {
  const channel = version === stable ? 'stable' : 'nightly';
  const sha = 'c'.repeat(40);
  const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const build = Buffer.from(JSON.stringify({channel, tag: 'v' + version, sha, formats: dataFormats}));
  const metadata: Record<string, Buffer> = {'build.json': build,
    SHA256SUMS: Buffer.from(hash(build) + '  build.json\n' + sha256 + '  ' + name + '\n')};
  const release = {tag_name: 'v' + version, draft: false, prerelease: channel === 'nightly',
    body: formatMarker + '\n\n## Changes\n\nRelease details', target_commitish: sha,
    assets: Object.entries({...metadata, [name]: bytes}).map(([name, data]) =>
      ({name, state: 'uploaded', digest: 'sha256:' + hash(data), size: data.length}))};
  const read = (url: string) => {
    const file = metadata[url.split('/').at(-1) ?? ''];
    return file ? new Response(Uint8Array.from(file)) : undefined;
  };
  return {release, read};
}
const artifact = {kind: 'deb', platform: 'linux', arch: 'x64', size: bytes.length, sha256, path: 'test.deb'} as const;
const candidate = (version: string): UpdateCandidate => ({version, notes: 'Changes for ' + version, sourcePath: 'fixture', artifact});

async function folder(t: TestContext) {
  const config = await mkdtemp(join(tmpdir(), 'lumen-prefs-'));
  t.after(() => rm(config, {force: true, recursive: true}));
  return config;
}

for (const client of ['editor', 'studio']) {
  test(client + ' retries a blocked Windows preference rename under the same lock and keeps the prior file on failure', async t => {
    const config = await folder(t);
    const path = join(config, 'preferences.json');
    const editor = new DesktopPreferences({config, version: '0.9.0', source: 'private',
      updater: () => { throw new Error('no network'); }});
    t.after(() => editor.stop());
    let edits = 0;
    const save = (elevation: boolean) => client === 'editor'
      ? editor.save({...editor.value, elevation})
      : editPreferences(config, current => {
          ++edits;
          return {...current, value: {...current.value, elevation}};
        });
    await save(false);
    const rename = filesystem.rename;
    const attempts: string[] = [];
    let failure = 'EPERM';
    const pending = t.mock.method(filesystem, 'rename', async (...args: Parameters<typeof rename>) => {
      if (args[1] === path) {
        attempts.push(String(args[0]));
        const lock = await readdir(path + '.lock');
        assert.equal(lock.length, 1);
        if (failure) {
          const code = failure;
          if (code === 'EPERM') failure = '';
          throw Object.assign(new Error('Windows rename refused'), {code});
        }
      }
      return rename(...args);
    });
    syncBuiltinESMExports();
    try {
      await save(true);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0], attempts[1]);
      assert.equal(client === 'editor' ? editor.value.elevation : loadPreferences(config).value.elevation, true);
      assert.equal(edits, client === 'editor' ? 0 : 2, 'never replay an edit to retry file publication');
      const prior = await readFile(path, 'utf8');
      attempts.length = 0;
      failure = 'EBUSY';
      await assert.rejects(save(false), /save preferences/);
      assert.ok(attempts.length > 1 && attempts.length <= 6);
      assert.equal(await readFile(path, 'utf8'), prior);
      attempts.length = 0;
      failure = 'ENOSPC';
      await assert.rejects(save(false), /save preferences/);
      assert.equal(attempts.length, 1);
      assert.equal(await readFile(path, 'utf8'), prior);
      assert.deepEqual(await readdir(config), ['preferences.json']);
    } finally {
      pending.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

async function idle(settings: DesktopPreferences) {
  await tWait(() => !settings.summary.checking);
}

async function tWait(done: () => boolean) {
  const end = performance.now() + 3000;
  while (!done()) {
    assert.ok(performance.now() < end, 'check never completed');
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function fixture(t: TestContext, downloaded = false) {
  const config = await folder(t);
  const checks: string[] = [];
  let available = '';
  const create = async (interval = 86_400_000) => {
    const settings = new DesktopPreferences({config, interval, version: '0.9.0', source: 'test feed', updater: channel => ({
      async check(): Promise<UpdateState> {
        checks.push(channel);
        return available ? {status: 'available', version: available, candidate: candidate(available), downloaded} :
          {status: 'current', version: '0.9.0'};
      },
      async install() { throw new Error('Unexpected install'); },
    })});
    t.after(() => settings.stop());
    await settings.launch();
    await idle(settings);
    return settings;
  };
  return {config, checks, create, publish(version: string) { available = version; }};
}

test('first launch does not check, manual choice survives restart, settings reads and imports cannot grant consent', async t => {
  const {checks, create, publish} = await fixture(t);
  const first = await create();
  assert.equal(first.summary.ask, true);
  assert.deepEqual(first.value, defaults);
  await first.answer(false);
  first.stop();
  const next = await create();
  const page = settingsPage(next, '0.9.0', async () => 'test');
  assert.equal(next.summary.ask, false);
  await page('settings', '', {});
  await page('importPreferences', '', {archive: exportPreferences({...defaults, automaticChecks: true})});
  assert.equal(next.value.automaticChecks, false);
  await next.check(true);
  assert.equal(checks.length, 0);
  publish(stable);
  await page('check', '', {});
  await idle(next);
  const result = await page('settings', '', {});
  assert.deepEqual(checks, ['stable']);
  assert.ok(result.rows?.[0]?.actions?.some(action => action.key === 'install' && action.target === stable));
  assert.match((await page('whatsNew', '0.9.0', {})).description ?? '', /guide/);
  assert.equal((await page('whatsNew', stable, {})).description, 'Changes for ' + stable);
  await assert.rejects(page('whatsNew', nightly, {}), /release changed/);
  await assert.rejects(next.install(nightly), /review/);
  await assert.rejects(page('importPreferences', '', {archive: 'secret-data'}), /preferences export/);
});

test('a new release appears during use, can be dismissed, and independent alert choices survive relaunch', async t => {
  const {checks, create, publish} = await fixture(t);
  const first = await create(40);
  await first.answer(true);
  await idle(first);
  assert.ok(checks.length >= 1);
  assert.equal(first.summary.notice, '');
  publish(stable);
  await tWait(() => !!first.summary.notice);
  assert.match(first.summary.notice, /Stable v0.9.1/);
  await first.dismiss();
  first.stop();
  const count = checks.length;
  const again = await create();
  assert.equal(checks.length, count + 1);
  assert.equal(again.summary.ask, false);
  assert.equal(again.summary.notice, '');
  publish(nightly);
  await again.save({...again.value, channel: 'nightly', updateNotifications: false});
  await idle(again);
  assert.equal(checks.at(-1), 'nightly');
  assert.match(again.running, /Stable/);
  assert.match(again.channel, /pending/);
  again.stop();
  const muted = await create();
  assert.equal(checks.at(-1), 'nightly');
  assert.equal(muted.summary.notice, '');
  assert.equal(muted.state?.status, 'available');
  await muted.save({...muted.value, updateNotifications: true});
  assert.ok(muted.summary.notice.includes(nightly));
  await muted.answer(false);
  const before = checks.length;
  await muted.check(true);
  assert.equal(checks.length, before);
  await muted.check();
  assert.equal(checks.length, before + 1);
});

test('opt-out during an automatic check discards the late result and reset keeps credentials and user files', async t => {
  const config = await folder(t);
  const pending = Promise.withResolvers<UpdateState>();
  const session = join(config, 'session.json');
  await writeFile(session, 'sentinel');
  let calls = 0;
  const prefs = new DesktopPreferences({config, source: 'feed', version: stable, updater: () => ({
    check: () => { ++calls; return pending.promise; },
    install: async () => { throw new Error(); },
  })});
  t.after(() => prefs.stop());
  await prefs.launch();
  await prefs.answer(true);
  await tWait(() => calls === 1);
  await prefs.answer(false);
  pending.resolve({status: 'available', version: stable, candidate: candidate(stable)});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(prefs.state, undefined);
  await prefs.reset();
  assert.deepEqual(prefs.value, defaults);
  assert.equal(await readFile(session, 'utf8'), 'sentinel');
  assert.equal(prefs.summary.ask, false);
  await writeFile(join(config, 'preferences.json'), '{');
  await prefs.launch();
  assert.equal(calls, 1);
  assert.ok(prefs.summary.warning);
  assert.equal(prefs.value.automaticChecks, false);
});

test('directory feeds switch to Nightly and back to an older Stable installer', async t => {
  const dir = await folder(t);
  await writeFile(join(dir, artifact.path), bytes);
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({schemaVersion: 1,
    releases: [stable, nightly].map(version => ({version, artifacts: [artifact], desktopFormat: 1, notes: 'New features'}))}));
  for (const channel of ['stable', 'nightly'] as const) {
    const source = new DirectoryUpdateSource(dir, {channel});
    const offer = await source.check(channel === 'stable' ? nightly : stable, 'linux', 'x64');
    assert.ok(offer);
    assert.equal(offer.version, channel === 'stable' ? stable : nightly);
    assert.deepEqual(await readFile(await source.stage(offer, dir)), bytes);
  }
});

test('both release channels deliver a verified installer for every supported desktop and reject damaged downloads', async t => {
  const dir = await folder(t);
  for (const channel of ['stable', 'nightly'] as const) {
    const version = channel === 'stable' ? stable : nightly;
    const packages = [
      ['win32', 'msi'], ['darwin', 'pkg'], ['linux', 'deb', 'ID=debian'], ['linux', 'rpm', 'ID=fedora'],
    ] as const;
    for (const [platform, kind, osRelease] of packages) for (const arch of ['x64', 'arm64'] as const) {
      const name = `LumenSight-${version}-${platform}-${arch}.${kind}`;
      const {release, read} = releaseFiles(version, name);
      let damage = false;
      const source = new GitHubUpdateSource(channel, async (url, opts) => {
        assert.equal(opts?.credentials, 'omit');
        if (String(url).startsWith('https://api.github.com/')) {
          assert.equal(String(url).endsWith('/latest'), channel === 'stable');
          return Response.json(channel === 'stable' ? release : [release]);
        }
        assert.equal(opts?.redirect, 'manual');
        const metadata = read(String(url));
        if (metadata) return metadata;
        assert.equal(String(url), 'https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v' + version + '/' + name);
        return new Response(damage ? 'bad' : bytes);
      }, osRelease);
      const offer = await source.check(channel === 'stable' ? nightly : stable, platform, arch);
      assert.ok(offer);
      assert.equal(offer.artifact.kind, kind);
      assert.equal(offer.notes, 'Release details');
      assert.deepEqual(await readFile(await source.stage(offer, dir)), bytes);
      damage = true;
      await assert.rejects(source.stage(offer, dir), /verified/);
      release.body = release.body.replace('desktop=1', 'desktop=2');
      await assert.rejects(source.check(channel === 'stable' ? nightly : stable, platform, arch), /saved data and drafts/);
    }
  }
  assert.equal((await readdir(dir, {recursive: true})).filter(path => /\.(deb|rpm|pkg|msi)$/u.test(path)).length, 16);
});

test('a slow editor installer can make progress past four minutes but a stalled transfer still expires', async t => {
  const dir = await folder(t);
  const name = `LumenSight-${stable}-win32-x64.msi`;
  const {release, read} = releaseFiles(stable, name);
  let delay = 5 * 60_000;
  const source = new GitHubUpdateSource('stable', async (url, options) => {
    if (String(url).startsWith('https://api.github.com/')) {
      return Response.json(release);
    }
    const metadata = read(String(url));
    if (metadata) return metadata;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes.subarray(0, 3)); },
      pull(controller) {
        t.mock.timers.tick(delay);
        options?.signal?.throwIfAborted();
        controller.enqueue(bytes.subarray(3));
        controller.close();
      },
    }));
  });
  const offer = await source.check('0.9.0', 'win32', 'x64');
  assert.ok(offer);
  t.mock.timers.enable({apis: ['setTimeout']});
  const path = await source.stage(offer, dir);
  assert.deepEqual(await readFile(path), bytes);
  delay = 15 * 60_000;
  await assert.rejects(source.stage(offer, dir), /verified/);
  assert.deepEqual(await readdir(join(dir, stable)), [name]);
  assert.deepEqual(await readFile(path), bytes);
});

test('Later survives a restart without update consent, and a local receipt never authorizes installation', async t => {
  const config = await folder(t);
  const manifest = join(config, 'manifest.json');
  await writeFile(join(config, artifact.path), bytes);
  await writeFile(manifest, JSON.stringify({schemaVersion: 1, releases: [
    {version: stable, notes: 'Saved notes', desktopFormat: 1, artifacts: [artifact]},
  ]}));
  let checks = 0;
  const start = async () => {
    const updater = (channel: 'stable' | 'nightly') => {
      const source = new DirectoryUpdateSource(config, {channel, preferredKinds: ['deb']});
      const check = source.check.bind(source);
      source.check = (...args) => { ++checks; return check(...args); };
      return new UpdateService({cacheDirectory: config, currentVersion: '0.9.0', platform: 'linux', arch: 'x64', source,
        installer: {invocation: () => { throw new Error(); }, handoff: async () => assert.fail('no installer')}});
    };
    const settings = new DesktopPreferences({config, version: '0.9.0', source: 'offline', updater,
      restore: (channel, signal) => updater(channel).restore(channel, signal)});
    t.after(() => settings.stop());
    await settings.launch();
    await idle(settings);
    return settings;
  };
  const first = await start();
  await first.answer(false);
  await first.check();
  await first.install(stable);
  await idle(first);
  await first.dismiss();
  first.stop();
  const before = checks;
  await rm(manifest);
  const again = await start();
  assert.equal(checks, before);
  assert.equal(again.summary.notice, '');
  assert.match(again.status, /Verified installer ready/);
  const page = await settingsPage(again, '0.9.0', async () => '')('settings', '', {});
  assert.ok(page.rows?.[0]?.actions?.some(a => a.label === 'Update and Restart'));
  assert.ok(page.rows?.[0]?.actions?.some(a => a.label === 'Later'));
  assert.equal(again.state?.status === 'available' && again.state.candidate.notes, 'Saved notes');
  await again.install(stable, true);
  await idle(again);
  assert.ok(checks > before);
  assert.notEqual(again.state?.status, 'installing');
  again.stop();
  await writeFile(join(config, 'updates', stable, artifact.path), Buffer.alloc(bytes.length));
  const changed = await start();
  assert.notEqual(changed.state?.status, 'available');
  assert.match(changed.status, /[Cc]heck|[Dd]ownload/);
});

for (const condition of ['ready', 'unsaved', 'other window switched', 'cancel', 'worker exited']) {
  test('the standalone editor waits for an explicit clean close before replacing a build · ' + condition, async t => {
    const config = await folder(t);
    await writeFile(join(config, artifact.path), bytes);
    await writeFile(join(config, 'manifest.json'), JSON.stringify({schemaVersion: 1, releases: [
      {version: stable, desktopFormat: 1, artifacts: [artifact]},
    ]}));
    const calls: string[] = [];
    const service = new UpdateService({cacheDirectory: config, currentVersion: '0.9.0', platform: 'linux', arch: 'x64',
      source: new DirectoryUpdateSource(config, {preferredKinds: ['deb']}),
      installer: {invocation: () => { throw new Error(); }, handoff: async () => assert.fail('manual installer')}});
    const settings = new DesktopPreferences({config, version: '0.9.0', source: 'trusted', updater: () => service,
      async prepareRestart(candidate, path, signal, progress) {
        assert.equal(candidate.version, stable);
        assert.deepEqual(await readFile(path), bytes);
        assert.equal(signal.aborted, false);
        progress(100);
        calls.push('prepare');
        return {
          async apply() {
            calls.push('apply');
            if (condition === 'worker exited') throw new Error('gone');
          },
          async cancel() { calls.push('cancel'); },
        };
      }});
    t.after(() => settings.stop());
    await settings.launch();
    await settings.check();
    await settings.install(stable);
    await idle(settings);
    assert.deepEqual(calls, []);
    assert.equal(await settings.finishRestart(true), false);
    await settings.install(stable, true);
    await tWait(() => settings.summary.restartReady);
    assert.deepEqual(calls, ['prepare']);
    if (condition === 'other window switched') {
      await editPreferences(config, saved => ({...saved, value: {...saved.value, channel: 'nightly'}}));
    }
    if (condition === 'cancel') settings.cancel();
    assert.equal(await settings.finishRestart(condition !== 'unsaved'), condition === 'ready');
    assert.equal(await settings.finishRestart(true), false);
    await idle(settings);
    assert.deepEqual(calls, condition === 'ready' ? ['prepare', 'apply'] :
      condition === 'worker exited' ? ['prepare', 'apply', 'cancel'] : ['prepare', 'cancel']);
    if (condition !== 'ready') assert.equal((await service.restore('stable'))?.status, 'available');
    if (condition === 'worker exited') assert.match(settings.summary.warning, /still running/);
  });
}

test('a dismissed warning stays available in Settings and a later failed check can notify again', async t => {
  const config = await folder(t);
  const settings = new DesktopPreferences({config, version: '0.9.0', source: 'offline', updater: () => ({
    async check() { throw new Error('unavailable'); },
    async install() { throw new Error('unexpected installer'); },
  })});
  t.after(() => settings.stop());
  await settings.launch();
  await settings.answer(false);
  await settings.check();
  const detail = settings.summary.warning;
  assert.match(detail, /connection/);
  assert.equal(settings.summary.notice, '');
  await settings.dismiss();
  assert.equal(settings.summary.warning, '');
  assert.equal(settings.status, detail);
  assert.equal(settings.summary.automatic, false);
  await settings.check();
  assert.equal(settings.summary.warning, detail);
});

test('the preferences form explains why background downloads stay off without automatic checks', async t => {
  const {create} = await fixture(t);
  const settings = await create();
  await settings.answer(false);
  const page = settingsPage(settings, '0.9.0', async () => '');
  const response = await page('preferences', settings.editKey, {
    channel: 'Stable', checks: 'No', downloads: 'Yes', updates: 'Yes', automation: 'Yes', connection: 'Yes',
  });
  assert.equal(settings.downloads, false);
  assert.match(response.description ?? '', /background downloads.*automatic checks/i);
});

test('an offline launch with automatic checks retains a verified postponed editor package', async t => {
  const config = await folder(t);
  const ready: UpdateState = {status: 'available', version: stable, candidate: candidate(stable), downloaded: true};
  let lookups = 0;
  const settings = new DesktopPreferences({config, version: '0.9.0', source: 'offline',
    restore: async () => ready,
    updater: () => ({
      async check() { ++lookups; return {status: 'unavailable', reason: 'offline'}; },
      async install() { throw new Error('no automatic install'); },
    })});
  t.after(() => settings.stop());
  await settings.answer(true);
  await idle(settings);
  settings.stop();
  await settings.launch();
  await idle(settings);
  assert.equal(lookups, 2);
  assert.deepEqual(settings.state, ready);
  assert.match(settings.summary.warning, /connection/u);
  await settings.check();
  assert.equal(lookups, 3);
  assert.deepEqual(settings.state, ready);
});

test('a replaced release needs a new review before staging or handoff', async t => {
  const cacheDirectory = await folder(t);
  let staged = false;
  const service = new UpdateService({cacheDirectory, currentVersion: stable, platform: 'linux', arch: 'x64',
    source: {check: async () => candidate('0.9.3'), stage: async () => { staged = true; return 'should-not-stage'; }},
    installer: {invocation: () => { throw new Error(); }, handoff: async () => { throw new Error(); }}});
  const result = await service.install({reviewed: updateIdentity(candidate('0.9.2')), confirm: () => true});
  assert.equal(result.status, 'failed');
  assert.equal(staged, false);
});

test('background downloads need their own permission, survive restart and never open without fresh verification', async t => {
  const config = await folder(t);
  await writeFile(join(config, artifact.path), bytes);
  await writeFile(join(config, 'manifest.json'), JSON.stringify({schemaVersion: 1, releases: [
    {version: stable, notes: 'Fixture notes', desktopFormat: 1, artifacts: [artifact]},
  ]}));
  const opened: string[] = [];
  const start = async () => {
    const prefs = new DesktopPreferences({config, version: '0.9.0', source: 'test feed', updater: channel =>
      new UpdateService({cacheDirectory: config, currentVersion: '0.9.0', platform: 'linux', arch: 'x64',
        source: new DirectoryUpdateSource(config, {channel, preferredKinds: ['deb']}),
        installer: {invocation: () => { throw new Error('No native installer in this test'); },
          handoff: async path => { opened.push(path); }}})});
    t.after(() => prefs.stop());
    await prefs.launch();
    await idle(prefs);
    return prefs;
  };
  const settings = await start();
  await settings.answer(true);
  await idle(settings);
  assert.equal(settings.downloads, false);
  assert.equal(settings.state?.status, 'available');
  assert.ok(!(await readdir(config)).includes('updates'));
  await settings.save(settings.value, true);
  await idle(settings);
  const cached = join(config, 'updates', stable, artifact.path);
  assert.deepEqual(await readFile(cached), bytes);
  assert.equal(opened.length, 0);
  settings.stop();

  const again = await start();
  assert.equal(again.downloads, true);
  assert.match(again.status, /Verified installer ready/);
  assert.ok((await settingsPage(again, '0.9.0', async () => '')('settings', '', {}))
    .rows?.[0]?.actions?.some(a => a.key === 'openInstaller'));
  await again.save(again.value, false);
  await writeFile(cached, Buffer.alloc(bytes.length));
  await again.install(stable, true);
  await idle(again);
  assert.match(again.status, /saved installer changed/);
  assert.equal(opened.length, 0);
  await again.check();
  await again.install(stable);
  await idle(again);
  assert.deepEqual(await readFile(cached), bytes);
  assert.equal(opened.length, 0);
  await again.install(stable, true);
  await idle(again);
  assert.deepEqual(opened, [await realpath(cached)]);
  await again.reset();
  assert.equal(again.downloads, false);
});

for (const phase of ['postpone', 'confirm', 'stop', 'cancel']) {
  test('a changed or interrupted installer at ' + phase + ' keeps the prior postponed package', async t => {
    const config = await folder(t);
    const cache = join(config, 'updates');
    const source = new DirectoryUpdateSource(config);
    const offer = async (version: string) => {
      await writeFile(join(config, artifact.path), bytes);
      await writeFile(join(config, 'manifest.json'), JSON.stringify({schemaVersion: 1, releases: [
        {version, desktopFormat: 1, artifacts: [artifact]},
      ]}));
    };
    let opened = 0;
    let stops = 0;
    const service = new UpdateService({cacheDirectory: config, currentVersion: '0.9.0',
      platform: 'linux', arch: 'x64', source, installer: {
        invocation: () => { throw new Error('No native installer'); },
        handoff: async () => { ++opened; },
      }});
    await offer(stable);
    assert.equal((await service.install({confirm: () => false})).status, 'available');
    const pending = join(cache, 'stable-pending.json');
    const original = await readFile(pending, 'utf8');
    const next = '0.9.2';
    await offer(next);
    const controller = new AbortController();
    const result = await service.install({
      signal: controller.signal,
      confirm: async ({installerPath}) => {
        if (phase === 'cancel') controller.abort();
        if (phase === 'postpone' || phase === 'confirm') await writeFile(installerPath, Buffer.alloc(bytes.length));
        return phase === 'confirm' || phase === 'stop';
      },
      beforeHandoff: async () => {
        ++stops;
        if (phase === 'stop') await rm(join(cache, next, artifact.path));
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(stops, phase === 'stop' ? 1 : 0);
    assert.equal(opened, 0);
    assert.equal(await readFile(pending, 'utf8'), original);
    assert.deepEqual(await readFile(join(cache, stable, artifact.path)), bytes);
  });
}

test('the editor retires only superseded pending packages across restarts and windows', async t => {
  const config = await folder(t);
  const cache = join(config, 'updates');
  const packagePath = (version: string) => join(cache, version, artifact.path);
  const offer = async (version: string) => {
    await writeFile(join(config, artifact.path), bytes);
    await writeFile(join(config, 'manifest.json'), JSON.stringify({schemaVersion: 1, releases: [
      {version, desktopFormat: 1, artifacts: [artifact]},
    ]}));
  };
  const opened: string[] = [];
  const editor = () => new UpdateService({cacheDirectory: config, currentVersion: '0.9.0',
    platform: 'linux', arch: 'x64', source: new DirectoryUpdateSource(config, {channel: 'nightly'}),
    installer: {invocation: () => { throw new Error('No native installer'); },
      handoff: async file => { opened.push(file); }}});
  const version = (n: number) => '0.10.0-nightly.202612200715.' + n;
  const download = async () => {
    const result = await editor().install({confirm: () => false});
    assert.equal(result.status, 'available');
  };
  await offer(version(1));
  await download();
  await download();
  const unrelated = join(cache, version(1), 'keep.txt');
  await writeFile(unrelated, 'private');
  await offer(version(2));
  await writeFile(join(config, artifact.path), 'broken');
  assert.equal((await editor().install({confirm: () => false})).status, 'unavailable');
  assert.deepEqual(await readFile(packagePath(version(1))), bytes);

  await offer(version(2));
  await editor().install({confirm: async () => {
    const other = await editor().install({confirm: () => false});
    assert.equal(other.status, 'failed');
    return false;
  }});
  assert.deepEqual(await readFile(packagePath(version(2))), bytes);
  await assert.rejects(readFile(packagePath(version(1))), {code: 'ENOENT'});
  assert.equal(await readFile(unrelated, 'utf8'), 'private');
  await writeFile(packagePath(version(2)), Buffer.alloc(bytes.length));
  await offer(version(3));
  await download();
  assert.deepEqual(await readFile(packagePath(version(2))), Buffer.alloc(bytes.length));
  assert.deepEqual(opened, []);
  await editor().install({requireCached: true, confirm: () => true});
  assert.deepEqual(opened, [await realpath(packagePath(version(3)))]);
  await download();
  for (let n = 4; n <= 10; ++n) {
    await offer(version(n));
    await download();
    if (n > 4) await assert.rejects(readFile(packagePath(version(n - 1))), {code: 'ENOENT'});
  }
  assert.deepEqual(await readFile(packagePath(version(3))), bytes);
  assert.deepEqual(await readFile(packagePath(version(10))), bytes);
  assert.equal(opened.length, 1);
  // Opening a different offer must not discard the postponed package's receipt.
  await offer(version(11));
  assert.equal((await editor().install({confirm: () => true})).status, 'installing');
  await offer(version(12));
  await download();
  await assert.rejects(readFile(packagePath(version(10))), {code: 'ENOENT'});
  assert.deepEqual(await readFile(packagePath(version(11))), bytes);
  assert.deepEqual(await readFile(packagePath(version(12))), bytes);
  assert.equal(opened.length, 2);
});

test('turning off downloads aborts the active transfer and ignores its late result', async t => {
  const config = await folder(t);
  const started = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const offer = {status: 'available', version: stable, candidate: candidate(stable)} as const;
  const settings = new DesktopPreferences({config, version: '0.9.0', source: 'test', updater: () => ({
    check: async () => offer,
    async install(options) {
      assert.ok(options.signal);
      options.signal.addEventListener('abort', () => canceled.resolve(), {once: true});
      options.onState?.({status: 'staging', version: stable, progress: {copiedBytes: 1, totalBytes: 4}});
      started.resolve();
      await canceled.promise;
      return {...offer, downloaded: true};
    },
  })});
  t.after(() => settings.stop());
  await settings.launch();
  await settings.save({...defaults, automaticChecks: true}, true);
  await started.promise;
  assert.match(settings.status, /25%/);
  await settings.save(settings.value, false);
  await canceled.promise;
  await idle(settings);
  assert.equal(settings.value.automaticChecks, true);
  assert.match(settings.status, /Update available/);
  assert.equal(settings.downloads, false);
  settings.stop();
});

test('an older window cannot restore withdrawn update permissions by dismissing, importing or submitting an old form', async t => {
  for (const operation of ['dismiss', 'import', 'submit']) {
    const {create, checks, publish} = await fixture(t, true);
    const first = await create();
    await first.save({...defaults, automaticChecks: true}, true);
    await idle(first);
    publish(stable);
    const other = await create();
    const page = settingsPage(other, '0.9.0', async () => 'test');
    const form = (await page('settings', '', {})).rows?.flatMap(row => row.actions ?? [])
      .find(action => action.key === 'preferences');
    assert.ok(form);
    assert.ok(other.summary.notice);
    await first.save({...defaults, connectionNotifications: false}, false);
    const before = checks.length;
    if (operation === 'dismiss') {
      await other.dismiss();
    } else if (operation === 'import') {
      await page('importPreferences', '', {archive: exportPreferences({...defaults, automaticChecks: true,
        automationNotifications: false})});
    } else {
      const fields = Object.fromEntries((form.fields ?? []).map(field => [field.key, field.initial ?? '']));
      const result = await page('preferences', form.target ?? '', {...fields, updates: 'No'});
      assert.match(result.description ?? '', /another window/);
    }
    const next = await create();
    assert.equal(next.value.automaticChecks, false, operation);
    assert.equal(next.downloads, false, operation);
    assert.equal(next.value.automationNotifications, operation !== 'import');
    assert.equal(next.value.connectionNotifications, operation === 'import');
    assert.equal(other.value.automaticChecks, false);
    assert.equal(other.downloads, false);
    assert.equal(checks.length, before);
    await next.check();
    assert.equal(checks.length, before + 1);
    await idle(next);
  }
});

test('withdrawing background permission leaves a manual download in progress', async t => {
  const config = await folder(t);
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const offer = {status: 'available', version: stable, candidate: candidate(stable)} as const;
  const settings = new DesktopPreferences({config, version: '0.9.0', source: 'test', updater: () => ({
    check: async () => offer,
    async install({signal}) {
      assert.ok(signal);
      started.resolve(signal);
      await finish.promise;
      return {...offer, downloaded: true};
    },
  })});
  t.after(() => { finish.resolve(); settings.stop(); });
  await settings.launch();
  await settings.check();
  await settings.install(stable);
  const signal = await started.promise;
  await settings.save(defaults, true);
  await settings.save(defaults, false);
  assert.equal(signal.aborted, false);
  finish.resolve();
  await idle(settings);
  assert.match(settings.status, /Verified installer ready/);
});
