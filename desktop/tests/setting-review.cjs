'use strict';

const assert = require('node:assert/strict');
const {existsSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {dialog} = require('electron');

module.exports = async function review({evaluate, until, visible, click, screenshot, settings, read, search, key, focused,
  profile, win, directory}) {
  const {savePreferences} = await import('../../dist/cli/services/studio-settings.js');
  const initial = await read();
  const table = '[aria-label="Preference comparison"]';
  const rows = () => evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('${table} tbody tr'),
    row => [row.cells[0].innerText, Array.from(row.cells).slice(1).map(cell => cell.innerText.trim())]))`);
  const summary = () => evaluate('document.querySelector(".preference-comparison summary small")?.innerText');
  const result = () => evaluate('document.querySelector("#setting-results [role=option]")?.innerText');
  const restoreView = '[aria-label="Restore Room view to Plan"]';
  const template = () => evaluate('document.querySelector(".support-template textarea").value');
  const standardNote = await template();
  assert.doesNotMatch(standardNote, /Update activity/);
  await search('update history');
  await key('Enter');
  await focused('.update-activity[open] summary');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".update-activity li strong"), n => n.innerText).slice(0,3)'),
    ['Check failed', 'Check stopped', 'Up to date']);
  await screenshot('update-activity', 800, 560);
  await click('.update-activity button');
  await focused('.support-template[open] summary');
  const snapshot = await template();
  assert.match(snapshot, /Check failed · Stable\nCheck stopped · Stable\nUp to date · Stable v/);
  assert.doesNotMatch(snapshot, /Could not reach GitHub|Save interrupted layouts|https?:|\d+:\d+/);
  assert.deepEqual(await read(), initial, 'preparing an Owner note preserves the error and unanswered consent');
  await screenshot('update-support', 800, 560);
  await click('.support-template button.plain');
  await focused('.support-template summary');
  assert.equal(await template(), standardNote);
  await click('.update-activity button');
  await focused('.support-template summary');
  await click('[aria-controls="support-draft"]');
  await focused('.support-template textarea');
  assert.deepEqual(await evaluate('[document.activeElement.selectionStart, document.activeElement.selectionEnd]'),
    [0, snapshot.length], 'select the full reviewed message for manual copy');
  await settings('check');
  await until(() => evaluate('document.querySelector(".update-activity li strong").innerText === "Update blocked"'),
    'new activity during a reviewed note');
  assert.equal(await template(), snapshot);
  assert.deepEqual(await evaluate('[document.activeElement.selectionStart, document.activeElement.selectionEnd]'),
    [0, snapshot.length], 'new activity leaves the selected text alone');
  const reviewed = await read();
  assert.equal(reviewed.askForUpdates, true);
  await click('.update-activity button.plain');
  await focused('.update-activity summary');
  await visible('.update-activity [role=status]');
  assert.equal(await template(), standardNote);
  assert.deepEqual(await read(), reviewed, 'clear only the list and its draft, leaving the current result visible');
  await click('.support-template summary');
  await click('.update-activity summary');
  await search('automatic checks');
  assert.match(await result(), /Not chosen/, 'unanswered checks are distinct from a saved decline');
  await key('Escape');
  await search('compare defaults');
  await key('Enter');
  await focused('[data-setting="Compare with defaults"][open] summary');
  assert.equal(Object.keys(await rows()).length, 8);
  assert.deepEqual((await rows())['Automatic checks'], ['Not chosen', 'Off', 'Review']);
  assert.equal(await summary(), '0 changed · 1 unanswered');
  assert.equal(await evaluate(`document.querySelector('${table} [aria-label^="Restore "]')`), null);
  await click('[aria-label="Review Automatic checks"]');
  await focused('[aria-label="Automatic checks"]');
  assert.equal((await read()).askForUpdates, true);

  // A second Studio window can change the selected channel and layout during a search.
  const custom = {...initial.value, channel:'nightly', elevation:true, collapsedSidebar:true, updateNotifications:false};
  await search('room view');
  assert.match(await result(), /Plan/);
  savePreferences(directory, custom, initial);
  win.emit('focus');
  await until(async () => (await result())?.includes('Elevation'), 'live value in an open search');
  await key('Enter');
  await focused('[data-setting="Room view"] button[aria-pressed=true]');
  assert.equal(await evaluate('document.activeElement.innerText.trim()'), 'Elevation');
  await search('release channel');
  assert.match(await result(), /Nightly/);
  await key('Enter');
  await focused('.channel-choice button[aria-pressed=true]');
  assert.match(await evaluate('document.querySelector(".build-art").innerText'), /Running Stable/);
  await search('compare defaults');
  await key('Enter');
  await focused('[data-setting="Compare with defaults"][open] summary');
  await screenshot('setting-comparison', 800, 560);
  assert.equal(await summary(), '4 changed · 1 unanswered');
  assert.deepEqual((await rows())['Room view'], ['Elevation', 'Plan', 'Restore']);
  assert.deepEqual((await read()).value, custom, 'review never applies a setting');

  // The external channel change can still be rechecking a saved installer.
  await visible('[data-setting="Import preferences"]:enabled');
  // Keep a settings request pending in the main process to exercise a rejected save and retry.
  const original = dialog.showOpenDialog;
  const pending = Promise.withResolvers();
  let selecting = false;
  dialog.showOpenDialog = () => { selecting = true; return pending.promise; };
  const importing = settings('import');
  try {
    await until(() => selecting, 'file chooser open');
    await click(restoreView);
    await visible('.settings-page [role=alert]');
    assert.match(await evaluate('document.querySelector(".settings-page [role=alert]").innerText'), /Wait for the current request/);
    assert.deepEqual((await read()).value, custom);
    assert.deepEqual((await rows())['Room view'], ['Elevation', 'Plan', 'Restore']);
  } finally {
    dialog.showOpenDialog = original;
    pending.resolve({canceled:true, filePaths:[]});
    await importing;
  }
  const placement = join(profile, 'study-window.json');
  writeFileSync(placement, '{}');
  // An edit made after the review must survive the single-field retry.
  savePreferences(directory, {...custom, connectionNotifications:false}, initial);
  await click(restoreView + ':enabled');
  await until(async () => !(await read()).value.elevation, 'restore only the room view');
  await until(async () => (await rows())['Room view'][0] === 'Plan', 'saved value replaces failed attempt');
  await focused('.preference-comparison tbody tr');
  assert.deepEqual((await read()).value, {...custom, elevation:false, connectionNotifications:false});
  assert.equal((await read()).askForUpdates, true);
  assert.equal(await evaluate('document.querySelector(".settings-page [role=alert]")'), null);
  assert.ok(existsSync(placement), 'restoring one preference leaves window positions intact');
  await click('[aria-label="Restore Release channel to Stable"]:enabled');
  await until(async () => (await read()).phase === 'idle' && (await read()).value.channel === 'stable', 'restore channel');
  await click('[aria-label="Restore Compact sidebar to Off"]:enabled');
  await until(() => evaluate('!document.querySelector(".shell.condensed")'), 'restore layout');
  await click('[aria-label="Restore Connection alerts to On"]:enabled');
  await until(async () => (await read()).value.connectionNotifications, 'restore connection alerts');
  await click('[aria-label="Restore Update alerts to On"]:enabled');
  await until(async () => await summary() === '0 changed · 1 unanswered', 'restore update alerts');
  assert.deepEqual((await read()).value, initial.value);
  assert.equal((await read()).askForUpdates, true);
  await click('[data-setting="Compare with defaults"] summary');

  // A corrupt preferences file must not be presented as a saved decision or leak into search.
  writeFileSync(join(directory, 'preferences.json'), 'private-file-data');
  win.emit('focus');
  await visible('.settings-page [role=alert]');
  assert.equal(await evaluate('!!document.querySelector(".preference-comparison")'), false);
  await search('automatic checks');
  assert.equal(await result(), 'Automatic checks');
  await search('private-file-data');
  await visible('#setting-results [role=status]');
  await key('Escape');
  savePreferences(directory, initial.value, initial);
  win.emit('focus');
  await visible('.approval-reminder button:enabled');
};
