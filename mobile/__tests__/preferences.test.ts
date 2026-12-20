jest.mock('../specs/NativeLumenPlatform', () => ({
  invoke: jest.fn(), onCaptureEvent: jest.fn(),
}));
import {checkInterval, defaults, deviceNotice, exportPreferences, importPreferences} from '../../shared/preferences';
import {feedbackUrl} from '../../shared/releases';
import type {HttpResponse, Requester} from '../src/api';
import {mobileRelease, PhoneSettings, storeUrl} from '../src/preferences';
import {deferred, flush, memoryCredentials, response} from './helpers';

const stable = '1.0.0';
const nightly = '1.0.0-nightly.202612120600.42';
const assetName = (version: string) => 'LumenSight-Mobile-' + version + '-source.tar.gz';
const release = (version: string) => ({
  tag_name: 'v' + version, target_commitish: 'b'.repeat(40), draft: false, prerelease: version.includes('nightly'),
  assets: [{name: assetName(version), size: 1999, digest: 'sha256:' + 'd'.repeat(64), state: 'uploaded',
    browser_download_url: 'https://unknown.invalid/ignore'}],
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
    ios: {stable: 'https://apps.apple.com/app/id19381', nightly: 'https://testflight.apple.com/join/5jaJ6B'},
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
  jest.spyOn(store, 'write').mockRejectedValueOnce(new Error('private storage paths'));
  expect(await settings.save({...defaults, channel: 'nightly'})).toBe(false);
  expect(settings.getSnapshot().error).toMatch(/Unlock this phone/);
  expect(settings.getSnapshot().value).toEqual(defaults);
  expect(await settings.save(defaults)).toBe(true);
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
