import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {defaults, exportPreferences, importPreferences} from '../../shared/preferences.js';
import {clearPlacements, loadPlacement, loadPreferences, restorePlacement, savePlacement, savePreferences} from '../services/studio-settings.js';

test('preferences round-trip across builds, reject malformed files and reset without touching property data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'LumenSight settings '));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const session = join(directory, 'session.json');
  await writeFile(session, 'protected');
  const copy = join(directory, 'saved.lumenworld');
  await writeFile(copy, 'preserve');
  assert.deepEqual(loadPreferences(directory), {value: defaults, warning: '', askForUpdates: true, automaticDownloads: false});
  assert.equal(defaults.channel, 'stable');
  assert.equal(defaults.automaticChecks, false);
  const selected = {...defaults, channel: 'nightly', automaticChecks: true, updateNotifications: false,
    connectionNotifications: false, elevation: true} satisfies typeof defaults;
  savePreferences(directory, selected);
  assert.deepEqual(loadPreferences(directory), {value: selected, warning: '', askForUpdates: false, automaticDownloads: false});
  const portable = exportPreferences(selected);
  assert.deepEqual(importPreferences(portable), selected);
  assert.doesNotMatch(portable, /protected|preserve|token|homeId/iu);
  for (const malformed of ['{', 'null', 'x'.repeat(8193), portable.replace('nightly', 'beta'),
    portable.replace('true', '"true"'), portable.replace('channel', 'other'), portable.replace('{', '{"credential":"bad",')]) {
    assert.throws(() => importPreferences(malformed), /unedited/u);
  }
  assert.deepEqual(loadPreferences(directory).value, selected);
  await writeFile(join(directory, 'preferences.json'), '{broken');
  assert.match(loadPreferences(directory).warning, /Defaults/);
  assert.equal(loadPreferences(directory).askForUpdates, false);
  assert.deepEqual(loadPreferences(directory).value, defaults);
  savePreferences(directory, defaults);
  assert.deepEqual(loadPreferences(directory), {value: defaults, warning: '', askForUpdates: false, automaticDownloads: false});
  assert.equal(await readFile(session, 'utf8'), 'protected');
  assert.equal(await readFile(copy, 'utf8'), 'preserve');
  await mkdir(join(directory, 'empty'));
  assert.throws(() => savePreferences(session, selected), /save preferences/u);
});

test('unanswered checks and local download permission survive restart without being granted by a portable file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'LumenSight consent '));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const value = {...defaults, elevation: true};
  savePreferences(directory, value, {askForUpdates: true, automaticDownloads: false});
  assert.deepEqual(loadPreferences(directory), {value, warning: '', askForUpdates: true, automaticDownloads: false});
  const optedIn = {...value, automaticChecks: true};
  savePreferences(directory, optedIn, {askForUpdates: false, automaticDownloads: true});
  assert.equal(loadPreferences(directory).automaticDownloads, true);
  const file = await readFile(join(directory, 'preferences.json'), 'utf8');
  assert.throws(() => importPreferences(file));
  assert.doesNotMatch(exportPreferences(optedIn), /automaticDownloads/u);
  await writeFile(join(directory, 'preferences.json'), file.replace('"automaticDownloads":true', '"automaticDownloads":"yes"'));
  assert.equal(loadPreferences(directory).automaticDownloads, false);
  assert.equal(loadPreferences(directory).value.automaticChecks, false);
  assert.ok(loadPreferences(directory).warning);
  savePreferences(directory, optedIn);
  assert.equal(loadPreferences(directory).automaticDownloads, false);
});

test('window state survives restart and clamps to primary or the best remaining work area', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'LumenSight windows '));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const primary = {x: 0, y: 25, width: 1500, height: 900};
  const left = {x: -1100, y: -20, width: 1100, height: 750};
  const saved = {x: -990, y: 210, width: 950, height: 700, maximized: true};
  savePlacement(directory, 'studio', saved);
  assert.deepEqual(loadPlacement(directory, 'studio'), saved);
  assert.equal(loadPlacement(directory, 'study'), undefined);
  assert.deepEqual(restorePlacement(saved, primary, [primary, left]),
    {x: -990, y: 30, width: 950, height: 700, minWidth: 800, minHeight: 560});
  assert.deepEqual(restorePlacement(saved, primary, [primary]),
    {x: 275, y: 125, width: 950, height: 700, minWidth: 800, minHeight: 560});
  const small = {x: 100, y: 20, width: 735, height: 520};
  assert.deepEqual(restorePlacement(undefined, small, [small]), {...small, minWidth: 735, minHeight: 520});
  savePlacement(directory, 'study', saved);
  savePreferences(directory, defaults);
  clearPlacements(directory);
  clearPlacements(directory);
  assert.equal(loadPlacement(directory, 'studio'), undefined);
  assert.equal(loadPlacement(directory, 'study'), undefined);
  assert.deepEqual(await readFile(join(directory, 'preferences.json'), 'utf8'), exportPreferences(defaults));
  await writeFile(join(directory, 'studio-window.json'), JSON.stringify({...saved, height: -30}));
  assert.equal(loadPlacement(directory, 'studio'), undefined);
});
