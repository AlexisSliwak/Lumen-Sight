jest.mock('../specs/NativeLumenPlatform', () => ({
  invoke: jest.fn(), onCaptureEvent: jest.fn(),
}));
import {checkInterval, defaults, deviceNotice, exportPreferences, importPreferences} from '../../shared/preferences';
import {androidMarker, androidPackageName, feedbackUrl, formatMarker, incompatibleBuild} from '../../shared/releases';
import type {HttpResponse, Requester} from '../src/api';
import {mobileRelease, PhoneSettings, storeUrl} from '../src/preferences';
import {deferred, flush, memoryCredentials, response} from './helpers';

const stable = '1.0.0';
const nightly = '1.0.0-nightly.202612120600.42';
const assetName = (version: string) => 'LumenSight-Mobile-' + version + '-source.tar.gz';
const release = (version: string) => ({
  tag_name: 'v' + version, target_commitish: 'b'.repeat(40), draft: false, prerelease: version.includes('nightly'),
  body: formatMarker + '\n## Changes\nRecover interrupted phone passes.',
  assets: [{name: assetName(version), size: 1999, digest: 'sha256:' + 'd'.repeat(64), state: 'uploaded',
    browser_download_url: 'https://unknown.invalid/ignore'}],
});

test.each([undefined, '<!-- lumensight-data desktop=1 mobile=2 -->'])(
  'unverified phone compatibility (%s) blocks the update and keeps its notes readable',
  async marker => {
    const http: Requester = async () => response({...release(stable), body: (marker ?? '') + '\n## Changes\nReview saved passes.'});
    const result = await mobileRelease(nightly, 'stable', http);
    expect(result).toMatchObject({state: 'blocked', blockedReason: incompatibleBuild, notes: 'Review saved passes.'});
    expect(result.url).toBeUndefined();
  },
);

test('only the phone format controls a phone offer', async () => {
  const result = await mobileRelease(nightly, 'stable', async () => response({
    ...release(stable), body: formatMarker.replace('desktop=1', 'desktop=2') + '\n## Changes\nPhone fixes.',
  }));
  expect(result).toMatchObject({state: 'available', notes: 'Phone fixes.'});
});
const published: Requester = async url => url.endsWith('/latest')
  ? response(release(stable)) : response([release(stable), release(nightly)]);

test('both channel switches fetch the exact source release without sending property credentials', async () => {
  const http = jest.fn(published);
  const result = await mobileRelease(stable, 'nightly', http);
  expect(result).toMatchObject({channel: 'nightly', version: nightly, state: 'available', sha256: 'd'.repeat(64),
    url: 'https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v' + nightly + '/' + assetName(nightly)});
  expect(await mobileRelease(nightly, 'stable', http)).toMatchObject({version: stable, state: 'available'});
  expect(await mobileRelease(stable, 'stable', http)).toMatchObject({version: stable, state: 'current'});
  for (const [url, options] of http.mock.calls) {
    expect(url.startsWith('https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases')).toBe(true);
    expect(options).toEqual({method: 'GET', timeout: 12000, headers: {
      Accept: 'application/vnd.github+json', 'User-Agent': 'LumenSight-Updates',
    }});
  }
});

test.each([[stable, nightly], [nightly, stable]])('direct Android offers the exact package only to a matching installation of %s', async (from, to) => {
  const installed = {versionCode: 12, signer: 'a'.repeat(64)};
  const next = {...installed, versionCode: 13};
  const channel = to === stable ? 'stable' : 'nightly';
  const apk = {name: androidPackageName(to), state: 'uploaded', size: 99, digest: 'sha256:' + 'c'.repeat(64)};
  const build = release(to);
  const read = (marker: string, assets = [...build.assets, apk]): Requester => async () => {
    const row = {...build, assets, body: marker + '\n' + build.body};
    return response(channel === 'nightly' ? [row] : row);
  };
  const ok = read(androidMarker(next));
  expect(await mobileRelease(from, channel, ok, installed)).toMatchObject({
    state: 'available', apk: true, sha256: 'c'.repeat(64), bytes: 99,
    url: 'https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v' + to + '/' + apk.name,
  });
  expect((await mobileRelease(from, channel, ok)).url).toContain('-source.tar.gz');
  for (const http of [read(''), read(androidMarker(next), build.assets), read(androidMarker(installed)),
    read(androidMarker({...next, signer: 'b'.repeat(64)})), read(androidMarker(next) + '\n' + androidMarker(next))]) {
    const update = await mobileRelease(from, channel, http, installed);
    expect(update.state).toBe('blocked');
    expect(update.url).toBeUndefined();
    expect(update.blockedReason).toContain('Keep this installation');
  }
});

test('missing source, wrong channels, unverifiable data and private failures stay actionable', async () => {
  const load = (item: unknown) => mobileRelease(stable, 'stable', async () => response(item));
  await expect(load(release(nightly))).rejects.toThrow(/selected channel/);
  await expect(load({...release(stable), assets: []})).rejects.toThrow(/matching package/);
  await expect(load({...release(stable), assets: [{name: assetName(stable)}]})).rejects.toThrow(/verification/);
  await expect(mobileRelease(stable, 'stable', async () => response('private body', 404))).rejects.toThrow(/Sign in to GitHub/);
  await expect(mobileRelease(stable, 'nightly', async () => response([], 403))).rejects.toThrow(/limited/);
  await expect(mobileRelease(stable, 'stable', async () => ({
    ok: true, status: 200, text: async () => 'private body',
  }))).rejects.toThrow(/try again/);
  await expect(mobileRelease(stable, 'stable', async () => {
    throw new Error('private transport text');
  })).rejects.toThrow(/connection and retry/);
});

test('only correct store destinations can be selected by platform and channel', () => {
  const links = {
    android: {stable: 'https://play.google.com/store/apps/details?id=dev.lumensight.mobile',
      nightly: 'https://play.google.com/apps/testing/dev.lumensight.mobile'},
    ios: {stable: 'https://apps.apple.com/app/id193816781', nightly: 'https://testflight.apple.com/join/5jaJ6B19'},
  };
  for (const platform of ['ios', 'android'] as const) for (const channel of ['stable', 'nightly'] as const) {
    expect(storeUrl(platform, channel, links)).toBe(links[platform][channel]);
    const wrong = {...links, [platform]: {stable: links[platform].nightly, nightly: links[platform].stable}};
    expect(storeUrl(platform, channel, wrong)).toBeUndefined();
  }
  expect(storeUrl('ios', 'nightly', {...links, ios: {...links.ios, nightly: 'https://testflight.apple.com.example/join/ABC'}}))
    .toBeUndefined();
  expect(decodeURIComponent(feedbackUrl('idea', stable, 'android'))).toContain('Suggestion');
  expect(decodeURIComponent(feedbackUrl('bug', stable, 'ios'))).toContain('What happened?');
});

test('preferences survive restart, can be reimported and reset without deleting user data', async () => {
  const key = 'lumen_preferences_v1';
  const retained = {lumen_session_endpoint: 'https://home.test', lumen_access_token: 'private',
    lumen_original_coordinator: 'https://home.test', savedPass: 'survey', pairing: 'private'};
  const store = memoryCredentials(retained);
  const instance = new PhoneSettings(store);
  await instance.initialize();
  expect(instance.getSnapshot().value).toEqual(defaults);
  const next = {...defaults, channel: 'nightly' as const, updateNotifications: false, elevation: true};
  expect(await instance.save(next)).toBe(true);
  const snapshot = store.values.get(key) ?? '';
  expect(snapshot).not.toContain('private');
  expect(importPreferences(snapshot)).toEqual(next);
  instance.dispose();
  const other = new PhoneSettings(store);
  await other.initialize();
  expect(other.getSnapshot().value).toEqual(next);
  await other.save(defaults);
  expect(store.values).toEqual(new Map(Object.entries({...retained, [key]: exportPreferences(defaults)})));
  await other.save(importPreferences(snapshot));
  expect(other.getSnapshot().value).toEqual(next);
  other.dispose();
});

test('device storage failures do not replace persisted choices or report a successful save', async () => {
  const store = memoryCredentials({lumen_preferences_v1: 'not json'});
  const settings = new PhoneSettings(store);
  await settings.initialize();
  expect(settings.getSnapshot().warning).toMatch(/Restore defaults/);
  expect(settings.getSnapshot().askForUpdates).toBe(false);
  expect(await settings.save({...defaults, channel: 'nightly'})).toBe(false);
  expect(store.write).not.toHaveBeenCalled();
  expect(store.values.get('lumen_preferences_v1')).toBe('not json');
  jest.spyOn(store, 'write').mockRejectedValueOnce(new Error('private storage paths'));
  expect(await settings.restoreDefaults()).toBe(false);
  expect(settings.getSnapshot().error).toMatch(/Unlock this phone/);
  expect(settings.getSnapshot().value).toEqual(defaults);
  expect(await settings.restoreDefaults()).toBe(true);
  expect(settings.getSnapshot().warning).toBe('');
  settings.dispose();
});

test.each([true, false])('the launch choice (%s) survives restart without another prompt', async enabled => {
  jest.useFakeTimers();
  const store = memoryCredentials();
  const http = jest.fn(published);
  const first = new PhoneSettings(store, http);
  const restart = new PhoneSettings(store, http);
  try {
    await first.initialize();
    expect(first.getSnapshot().askForUpdates).toBe(true);
    await jest.advanceTimersByTimeAsync(checkInterval);
    expect(http).not.toHaveBeenCalled();
    jest.spyOn(store, 'write').mockRejectedValueOnce(new Error('locked'));
    expect(await first.save({...defaults, automaticChecks: enabled})).toBe(false);
    expect(first.getSnapshot().askForUpdates).toBe(true);
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).not.toHaveBeenCalled();
    expect(await first.save({...defaults, automaticChecks: enabled})).toBe(true);
    expect(first.getSnapshot().askForUpdates).toBe(false);
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (enabled) first.dismiss();
    first.dispose();
    await restart.initialize();
    expect(restart.getSnapshot().askForUpdates).toBe(false);
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).toHaveBeenCalledTimes(enabled ? 2 : 0);
    if (enabled) expect(restart.getSnapshot().notification).toContain(stable);
    else expect(restart.getSnapshot().notification).toBe('');
  } finally {
    first.dispose();
    restart.dispose();
    jest.useRealTimers();
  }
});

test('unrelated changes survive restart with the update question still unanswered', async () => {
  jest.useFakeTimers();
  const store = memoryCredentials();
  const http = jest.fn(published);
  const first = new PhoneSettings(store, http);
  const restart = new PhoneSettings(store, http);
  const answered = new PhoneSettings(store, http);
  try {
    await first.initialize();
    const changed = {...defaults, channel: 'nightly' as const, updateNotifications: false};
    expect(await first.save(changed, false)).toBe(true);
    expect(first.getSnapshot().askForUpdates).toBe(true);
    first.dispose();
    await restart.initialize();
    expect(restart.getSnapshot()).toMatchObject({value: changed, askForUpdates: true});
    await jest.advanceTimersByTimeAsync(checkInterval);
    expect(http).not.toHaveBeenCalled();
    expect(await restart.save(changed)).toBe(true);
    restart.dispose();
    await answered.initialize();
    expect(answered.getSnapshot()).toMatchObject({value: changed, askForUpdates: false});
    await jest.advanceTimersByTimeAsync(checkInterval);
    expect(http).not.toHaveBeenCalled();
  } finally {
    first.dispose();
    restart.dispose();
    answered.dispose();
    jest.useRealTimers();
  }
});

test('an interrupted answer leaves automatic checks off on restart', async () => {
  const store = memoryCredentials();
  const first = new PhoneSettings(store);
  await first.initialize();
  jest.spyOn(store, 'delete').mockRejectedValueOnce(new Error('locked'));
  expect(await first.save({...defaults, automaticChecks: true})).toBe(false);
  first.dispose();
  const restart = new PhoneSettings(store);
  await restart.initialize();
  expect(restart.getSnapshot()).toMatchObject({askForUpdates: true, value: {automaticChecks: false}});
  expect(await restart.save({...defaults, automaticChecks: true})).toBe(true);
  expect(restart.getSnapshot()).toMatchObject({askForUpdates: false, value: {automaticChecks: true}});
  restart.dispose();
});

test('enabling checks after a manual check starts now and retries a failed lookup the next day', async () => {
  jest.useFakeTimers();
  const http = jest.fn(published);
  const settings = new PhoneSettings(memoryCredentials(), http);
  try {
    await settings.initialize();
    await settings.check();
    expect(http).toHaveBeenCalledTimes(1);
    http.mockResolvedValueOnce(response('private', 404));
    await settings.save({...defaults, automaticChecks: true});
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).toHaveBeenCalledTimes(2);
    expect(settings.getSnapshot().error).toMatch(/Sign in to GitHub/);
    expect(settings.getSnapshot().notification).toBe('');
    await jest.advanceTimersByTimeAsync(checkInterval);
    expect(http).toHaveBeenCalledTimes(3);
    expect(settings.getSnapshot().notification).toContain(stable);
    expect(settings.getSnapshot().error).toBe('');
  } finally {
    settings.dispose();
    jest.useRealTimers();
  }
});

test('returning to the foreground retries an interrupted launch check and ignores the old response', async () => {
  jest.useFakeTimers();
  const pending = deferred<HttpResponse>();
  const http = jest.fn(published).mockReturnValueOnce(pending.promise);
  const settings = new PhoneSettings(memoryCredentials({
    lumen_preferences_v1: exportPreferences({...defaults, automaticChecks: true}),
  }), http);
  try {
    await settings.initialize();
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).toHaveBeenCalledTimes(1);
    settings.foreground(false);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(http).toHaveBeenCalledTimes(1);
    settings.foreground(true);
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).toHaveBeenCalledTimes(2);
    expect(settings.getSnapshot().notification).toContain(stable);
    pending.resolve(response(release('9.0.0')));
    await flush();
    expect(settings.getSnapshot().update?.version).toBe(stable);
    settings.foreground(false);
    settings.foreground(true);
    await jest.advanceTimersByTimeAsync(checkInterval - 1);
    expect(http).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(3);
  } finally {
    settings.dispose();
    jest.useRealTimers();
  }
});

test('automatic checks require opt-in, respect foreground and notification preference, and retry manually', async () => {
  jest.useFakeTimers();
  const http = jest.fn(published);
  const settings = new PhoneSettings(memoryCredentials(), http);
  try {
    await settings.initialize();
    await jest.advanceTimersByTimeAsync(2 * checkInterval);
    expect(http).not.toHaveBeenCalled();
    http.mockRejectedValueOnce(new Error('private transport text'));
    await settings.check();
    expect(settings.getSnapshot().error).toMatch(/retry/);
    await settings.check();
    expect(settings.getSnapshot().error).toBe('');
    expect(settings.getSnapshot().notification).toBe('');
    await settings.save({...defaults, channel: 'nightly', automaticChecks: true, updateNotifications: false});
    settings.foreground(false);
    await jest.advanceTimersByTimeAsync(2 * checkInterval);
    expect(http).toHaveBeenCalledTimes(2);
    settings.foreground(true);
    await jest.advanceTimersByTimeAsync(2500);
    expect(http).toHaveBeenCalledTimes(3);
    expect(settings.getSnapshot().update?.version).toBe(nightly);
    expect(settings.getSnapshot().notification).toBe('');
    await settings.save({...defaults, channel: 'nightly', automaticChecks: true});
    await jest.advanceTimersByTimeAsync(checkInterval);
    expect(http).toHaveBeenCalledTimes(4);
    expect(settings.getSnapshot().notification).toContain(nightly);
    settings.dismiss();
    expect(settings.getSnapshot().notification).toBe('');
    await settings.save(defaults);
    expect(settings.getSnapshot().update).toBeNull();
    await jest.advanceTimersByTimeAsync(checkInterval);
    expect(http).toHaveBeenCalledTimes(4);
    await settings.check();
    expect(settings.getSnapshot().update?.version).toBe(stable);
  } finally {
    settings.dispose();
    jest.useRealTimers();
  }
});

test.each(['channel', 'background', 'off', 'dispose'])('late checks cannot replace state after %s', async action => {
  const slow = deferred<HttpResponse>();
  const request = jest.fn(published).mockReturnValueOnce(slow.promise);
  const settings = new PhoneSettings(memoryCredentials(), request);
  await settings.initialize();
  await settings.save({...defaults, automaticChecks: true});
  const done = settings.check(true);
  await settings.check();
  expect(request).toHaveBeenCalledTimes(1);
  if (action === 'channel') await settings.save({...defaults, channel: 'nightly'});
  else if (action === 'background') settings.foreground(false);
  else if (action === 'off') await settings.save(defaults);
  else settings.dispose();
  expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  slow.resolve(response(release(stable)));
  await done;
  await flush();
  expect(settings.getSnapshot().update).toBeNull();
  expect(settings.getSnapshot().notification).toBe('');
  settings.dispose();
});

test('controller notices are scoped to one property and each category can be muted', () => {
  const from = {home: 'a', applied: 'shadow', online: true, rejected: false};
  const lost = {...from, online: false};
  expect(deviceNotice(from, {...lost, home: 'b'}, defaults)).toBe('');
  expect(deviceNotice(from, lost, defaults)).toMatch(/lost/);
  expect(deviceNotice(from, lost, {...defaults, connectionNotifications: false})).toBe('');
  expect(deviceNotice(lost, from, defaults)).toMatch(/connected/);
  expect(deviceNotice(from, {...from, applied: 'active'}, defaults)).toMatch(/active/);
  expect(deviceNotice(from, {...from, rejected: true}, defaults)).toMatch(/declined/);
  expect(deviceNotice(from, {...from, rejected: true}, {...defaults, automationNotifications: false})).toBe('');
});

const storeLinks = {
  android: {stable:'https://play.google.com/store/apps/details?id=dev.lumensight.mobile',
    nightly:'https://play.google.com/apps/testing/dev.lumensight.mobile'},
  ios: {stable:'https://apps.apple.com/app/id123456782', nightly:'https://testflight.apple.com/join/AbcD1234'},
};
test.each(['ios','android'] as const)('a %s store installation requires the published version, platform and exact track', async platform => {
  for (const channel of ['stable','nightly'] as const) {
    const version = channel === 'stable' ? stable : nightly;
    const other = channel === 'stable' ? 'nightly' : 'stable';
    const listed = storeLinks[platform][channel];
    const build = release(version);
    const check = (data: unknown, links = storeLinks) => mobileRelease('0.9.0',channel, async () => {
      const item = {...build,body:build.body + (data ? '\n<!-- lumensight-stores ' + JSON.stringify(data) + ' -->' : '')};
      return response(channel === 'stable' ? item : [item]);
    }, undefined, {platform,links});
    const available = await check({version,[platform]:listed});
    expect(available).toMatchObject({state:'available',store:listed,version});
    expect(available.url).toBeUndefined();
    expect(available.sha256).toBeUndefined();
    for (const data of [undefined,{version:'0.8.0',[platform]:listed},
        {version,[platform]:storeLinks[platform][other]},
        {version,ios:channel === 'stable' ? 'https://apps.apple.com/app/id9999999' : 'https://testflight.apple.com/join/99999999'},
        {version,[platform]:'https://untrusted.invalid'}]) {
      const result = await check(data);
      expect(result.state).toBe('blocked');
      expect(result.blockedReason).toMatch(/store|track/i);
      expect(result.url).toBeUndefined();
      expect(result.store).toBeUndefined();
    }
    for (const local of ['', 'https://untrusted.invalid']) {
      const result = await check({version,[platform]:listed},
        {...storeLinks,[platform]:{...storeLinks[platform],[channel]:local}});
      expect(result.state).toBe('blocked');
      expect(result.url).toBeUndefined();
    }
  }
});

test('withdrawing checks takes effect before storage, survives a failed write for the session and can retry', async () => {
  jest.useFakeTimers();
  const stored = {...defaults,automaticChecks:true};
  const credentials = memoryCredentials({lumen_preferences_v1:exportPreferences(stored)});
  const slow = deferred<HttpResponse>(), write = deferred<void>();
  const http = jest.fn(published).mockReturnValueOnce(slow.promise);
  const settings = new PhoneSettings(credentials,http);
  try {
    await settings.initialize();
    const active = settings.check(true);
    jest.spyOn(credentials,'write').mockReturnValueOnce(write.promise);
    const saving = settings.save(defaults);
    expect(http.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    slow.resolve(response(release(stable)));
    await active;
    write.reject(new Error('private filesystem error'));
    expect(await saving).toBe(false);
    expect(settings.getSnapshot().value.automaticChecks).toBe(false);
    expect(settings.getSnapshot().error).toMatch(/stopped for this session/);
    expect(settings.getSnapshot().notification).toBe('');
    expect(credentials.values.get('lumen_preferences_v1')).toBe(exportPreferences(stored));
    await jest.advanceTimersByTimeAsync(checkInterval * 2);
    expect(http).toHaveBeenCalledTimes(1);
    expect(await settings.retrySave()).toBe(true);
    expect(credentials.values.get('lumen_preferences_v1')).toBe(exportPreferences(defaults));
  } finally { settings.dispose(); jest.useRealTimers(); }
});

test('retrying a failed load opens the original preferences without replacing them', async () => {
  const original = {...defaults,channel:'nightly' as const,updateNotifications:false};
  const credentials = memoryCredentials({lumen_preferences_v1:exportPreferences(original)});
  jest.spyOn(credentials,'read').mockRejectedValueOnce(new Error('locked'));
  const settings = new PhoneSettings(credentials);
  await settings.initialize();
  expect(settings.getSnapshot().warning).not.toBe('');
  await settings.initialize();
  expect(settings.getSnapshot()).toMatchObject({warning:'',value:original});
  expect(credentials.write).not.toHaveBeenCalled();
  settings.dispose();
});

test.each([true,false])('imported automatic checks cannot change this phone’s explicit consent %s', async allowed => {
  const stored = memoryCredentials({lumen_preferences_v1: exportPreferences({...defaults,automaticChecks:allowed})});
  const settings = new PhoneSettings(stored);
  await settings.initialize();
  const imported = {...defaults,channel:'nightly' as const,automaticChecks:!allowed,automationNotifications:false};
  expect(await settings.save(imported,false)).toBe(true);
  expect(settings.getSnapshot().value).toEqual({...imported,automaticChecks:allowed});
  expect(settings.getSnapshot().askForUpdates).toBe(false);
  settings.dispose();
  const next = new PhoneSettings(stored);
  await next.initialize();
  expect(next.getSnapshot().value.automaticChecks).toBe(allowed);
  next.dispose();
});

function signedPhone() {
  const credentials = memoryCredentials();
  const installed = {versionCode: 12, signer: 'c'.repeat(64)};
  const candidate = {...installed, versionCode: 13};
  const digest = 'a'.repeat(64);
  const build = release(stable);
  const read = jest.fn(async () => response({...build, body: androidMarker(candidate) + '\n' + build.body,
    assets: [...build.assets, {name: androidPackageName(stable), size: 809, state: 'uploaded', digest: 'sha256:' + digest}]}));
  const invoke = jest.fn(async (operation: string, _args?: Record<string, unknown>): Promise<unknown> => {
    if (operation === 'update.download' || operation === 'update.cached') return 'ready';
    if (operation === 'update.install') return 'pending';
    if (operation === 'update.status') return 'idle';
    return null;
  });
  const launch = async () => {
    const settings = new PhoneSettings(credentials, read, {installed, native: {invoke}});
    await settings.initialize();
    return settings;
  };
  return {launch, invoke, credentials, read, digest};
}

test('a direct download survives Later without consent, blocks during mapping and leaves final approval to Android', async () => {
  const {launch, invoke, read, digest} = signedPhone();
  const first = await launch();
  await first.save(defaults);
  await first.check();
  expect(invoke.mock.calls.map(([op]) => op)).toEqual(['update.status']);
  await first.updateAndroid('install', false);
  await first.updateAndroid('download', true);
  expect(invoke).toHaveBeenCalledTimes(1);
  await first.updateAndroid('download', false);
  expect(invoke).toHaveBeenLastCalledWith('update.download', {version: stable, versionCode: 13, bytes: 809, sha256: digest});
  first.postpone();
  expect(first.getSnapshot().delivery).toMatch(/later/);
  first.dispose();
  const resumed = await launch();
  expect(read).toHaveBeenCalledTimes(1);
  expect(resumed.getSnapshot()).toMatchObject({apkPhase: 'ready', update: {version: stable, notes: 'Recover interrupted phone passes.'}});
  expect(invoke.mock.calls.map(([op]) => op)).toEqual(['update.status', 'update.download', 'update.cached', 'update.status']);
  const restoredCalls = invoke.mock.calls.length;
  await resumed.updateAndroid('install', true);
  expect(invoke).toHaveBeenCalledTimes(restoredCalls);
  invoke.mockResolvedValueOnce('permission');
  await resumed.updateAndroid('install', false);
  expect(resumed.getSnapshot().apkPhase).toBe('permission');
  await resumed.updateAndroid('permission', false);
  expect(invoke).toHaveBeenLastCalledWith('update.permission');
  await resumed.updateAndroid('install', false);
  expect(resumed.getSnapshot().apkPhase).toBe('pending');
  const calls = invoke.mock.calls.length;
  await resumed.updateAndroid('install', false);
  expect(invoke).toHaveBeenCalledTimes(calls);
  invoke.mockResolvedValueOnce('cancelled');
  await resumed.checkInstallation();
  expect(resumed.getSnapshot()).toMatchObject({apkPhase: 'ready', delivery: expect.stringMatching(/before retrying/)});
  invoke.mockRejectedValueOnce(new Error('changed file'));
  await resumed.updateAndroid('install', false);
  expect(resumed.getSnapshot()).toMatchObject({apkPhase: 'idle', error: expect.stringMatching(/download it again/)});
  resumed.dispose();
  const afterFailure = await launch();
  expect(afterFailure.getSnapshot()).toMatchObject({apkPhase: 'idle', update: null});
  afterFailure.dispose();
});

test('a busy response during install cannot evict a verified Android download', async () => {
  const {launch, invoke, credentials} = signedPhone();
  const phone = await launch();
  await phone.check();
  await phone.updateAndroid('download', false);
  invoke.mockRejectedValueOnce({code: 'update_busy'});
  await phone.updateAndroid('install', false);
  expect(credentials.values.has('lumen_update_stable')).toBe(true);
  phone.dispose();
  const resumed = await launch();
  expect(resumed.getSnapshot().apkPhase).toBe('ready');
  resumed.dispose();
});

test('closing the phone UI cancels pending preparation without discarding the Android download', async () => {
  const {launch, invoke, credentials} = signedPhone();
  const phone = await launch();
  await phone.check();
  await phone.updateAndroid('download', false);
  const handoff = deferred<string>();
  invoke.mockReturnValueOnce(handoff.promise);
  const installing = phone.updateAndroid('install', false);
  phone.dispose();
  expect(invoke).toHaveBeenLastCalledWith('update.cancel');
  handoff.resolve('postponed');
  await installing;
  expect(credentials.values.has('lumen_update_stable')).toBe(true);
});

test.each(['ready', 'permission'])('a busy Android installer keeps the %s receipt available for a safe retry', async phase => {
  const {launch, invoke, credentials} = signedPhone();
  const phone = await launch();
  await phone.check();
  await phone.updateAndroid('download', false);
  if (phase === 'permission') {
    invoke.mockResolvedValueOnce('permission');
    await phone.updateAndroid('install', false);
  }
  const receipt = credentials.values.get('lumen_update_stable');
  expect(receipt).toBeTruthy();
  const calls = invoke.mock.calls.length;
  phone.foreground(false);
  phone.foreground(true);
  expect(invoke).toHaveBeenCalledTimes(calls);
  invoke.mockRejectedValueOnce(Object.assign(new Error('busy'), {code: 'update_busy'}));
  await phone.updateAndroid('install', false);
  expect(phone.getSnapshot()).toMatchObject({apkPhase: phase, error: expect.stringMatching(/try again/i)});
  expect(credentials.values.get('lumen_update_stable')).toBe(receipt);
  await phone.updateAndroid('install', false);
  expect(phone.getSnapshot().apkPhase).toBe('pending');
  phone.foreground(false);
  invoke.mockResolvedValueOnce('cancelled');
  phone.foreground(true);
  await flush();
  expect(invoke).toHaveBeenLastCalledWith('update.status');
  expect(phone.getSnapshot().apkPhase).toBe('ready');
  phone.dispose();
});

test.each(['postponed', 'pending'])('backgrounding installation respects the final Android session result %s', async outcome => {
  const {launch, invoke, credentials} = signedPhone();
  const phone = await launch();
  await phone.check();
  await phone.updateAndroid('download', false);
  const handoff = deferred<string>();
  invoke.mockReturnValueOnce(handoff.promise);
  const attempt = phone.updateAndroid('install', false);
  expect(phone.getSnapshot().apkPhase).toBe('installing');
  phone.foreground(false);
  expect(invoke).toHaveBeenLastCalledWith('update.cancel');
  handoff.resolve(outcome);
  await attempt;
  expect(phone.getSnapshot().apkPhase).toBe(outcome === 'pending' ? 'pending' : 'ready');
  expect(credentials.values.has('lumen_update_stable')).toBe(true);
  expect(phone.getSnapshot().error).toBe('');
  phone.dispose();
});

test('an evicted Android transfer cannot restore a phantom install button or trigger a network request', async () => {
  const {launch, invoke, credentials, read} = signedPhone();
  const phone = await launch();
  await phone.check();
  await phone.updateAndroid('download', false);
  phone.dispose();
  invoke.mockResolvedValueOnce('missing');
  const next = await launch();
  expect(next.getSnapshot()).toMatchObject({apkPhase: 'idle', update: null, error: expect.stringMatching(/download/i)});
  expect(credentials.values.has('lumen_update_stable')).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  next.dispose();
});

test.each(['cancel', 'background', 'dispose'])('direct downloads stop on %s and ignore late success', async how => {
  const {launch, invoke, credentials} = signedPhone();
  const settings = await launch();
  await settings.check();
  const transfer = deferred<string>();
  invoke.mockReturnValueOnce(transfer.promise);
  const pending = settings.updateAndroid('download', false);
  expect(settings.getSnapshot().apkPhase).toBe('downloading');
  if (how === 'background') settings.foreground(false);
  else if (how === 'dispose') settings.dispose();
  else settings.cancelDownload();
  expect(invoke).toHaveBeenLastCalledWith('update.cancel');
  transfer.resolve('ready');
  await pending;
  expect(credentials.values.has('lumen_update_stable')).toBe(false);
  if (how !== 'dispose') expect(settings.getSnapshot().apkPhase).toBe('idle');
  settings.dispose();
});

test('a postponed Android update belongs to the selected channel and requires compatible data after restart', async () => {
  const {launch, credentials} = signedPhone();
  const settings = await launch();
  await settings.check();
  await settings.updateAndroid('download', false);
  await settings.save({...defaults, channel: 'nightly'});
  expect(settings.getSnapshot()).toMatchObject({update: null, apkPhase: 'idle'});
  await settings.save(defaults);
  expect(settings.getSnapshot().apkPhase).toBe('ready');
  const saved = credentials.values.get('lumen_update_stable');
  if (!saved) throw new Error('Missing receipt');
  credentials.values.set('lumen_update_stable', saved.replace('"format":3', '"format":999'));
  settings.dispose();
  const next = await launch();
  expect(next.getSnapshot()).toMatchObject({update: null, apkPhase: 'idle'});
  next.dispose();
});
