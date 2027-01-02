'use strict';

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {existsSync, readFileSync, writeFileSync} = require('node:fs');
const {basename, dirname, join} = require('node:path');
const {dialog, shell} = require('electron');

// Electron changes how fork starts a child, even with a separate Node executable.
// Exercise the actual main process and IPC without authorizing an installation.
async function checkUpdateWorker(profile) {
  const {once} = require('node:events');
  const {launchUpdateWorker} = await import('../../dist/cli/services/managed-update.js');
  const script = join(profile, 'restart check.cjs');
  writeFileSync(script, `
    process.once('message', command => {
      process.send({command, nodeMode: 'ELECTRON_RUN_AS_NODE' in process.env,
        oldVersion: 'LUMEN_STUDIO_VERSION' in process.env});
      process.disconnect();
    });
  `);
  const child = launchUpdateWorker('node', script, profile);
  const closed = once(child, 'close');
  let reply;
  child.once('message', message => { reply = message; });
  child.send('check');
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(reply, {command: 'check', nodeMode: false, oldVersion: false},
    'The updater must be able to start Studio as a desktop app for both verification and relaunch');
}

function settingSearch(evaluate, visible) {
  const search = async text => {
    await evaluate(`(() => {
      const input = document.querySelector('[aria-label="Find a setting"]');
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', {bubbles:true}));
    })()`);
    await visible('#setting-results');
  };
  const key = name => evaluate(`document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', {key:${JSON.stringify(name)}, bubbles:true}))`);
  return {search, key};
}

async function preferences({evaluate, until, visible, click, screenshot, settings, read, profile, win, directory}) {
  const {exportPreferences} = await import('../../dist/shared/preferences.js');
  const {savePreferences} = await import('../../dist/cli/services/studio-settings.js');
  const initial = await read();
  const {search, key} = settingSearch(evaluate, visible);
  const focused = selector => until(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`), selector);
  await search('NOTIFICATIONS');
  assert.equal(await evaluate('document.querySelectorAll("#setting-results [role=option]").length'), 3);
  await key('ArrowUp');
  await visible('#setting-result-2[aria-selected=true]');
  await screenshot('setting-finder', 800, 560);
  await key('Enter');
  await focused('[aria-label="Automation"]');
  await search('verify offline');
  await click('#setting-results [role=option]');
  await focused('.release-notes[open] summary');
  await click('.release-notes[open] summary');
  await search('owner message');
  await key('Enter');
  await focused('.support-template[open] summary');
  await click('.support-template summary');
  await search('background');
  await key('Enter');
  await focused('[data-setting="Automatic downloads"]');
  await search('unmatched [query]');
  await visible('#setting-results [role=status]');
  await key('Escape');
  await until(() => evaluate('!document.querySelector("#setting-results") && document.activeElement.value === ""'), 'clear search');
  assert.deepEqual((await read()).value, initial.value, 'finding controls never changes a preference');

  // Exercise the renderer without handing the test machine to an installer.
  win.webContents.send('settings-change', {...initial, phase: 'verifying'});
  for (const label of ['Export preferences', 'Import preferences', 'Restore defaults']) {
    await visible(`[data-setting="${label}"]:disabled`);
  }
  for (const phase of ['installing', 'restarting']) {
    win.webContents.send('settings-change', {...initial, phase, value: {...initial.value, automaticChecks: true}});
    await visible('[aria-label="Automatic downloads"]:disabled');
    await visible('[aria-label="Automatic checks"]:disabled');
  }
  win.webContents.send('settings-change', initial);
  await visible('[data-setting="Import preferences"]:enabled');
  await visible('[aria-label="Automatic checks"]:enabled');
  savePreferences(directory, initial.value, {automaticDownloads:false, askForUpdates:true});
  win.emit('focus');
  await visible('.approval-reminder button:enabled');
  await require('./setting-review.cjs')({evaluate, until, visible, click, screenshot, settings, read, search, key, focused,
    profile, win, directory});
  await click('.approval-reminder button');
  await until(async () => !(await read()).askForUpdates, 'decline checks in Application');
  await search('automatic checks');
  await until(() => evaluate('document.querySelector("#setting-results [role=option]")?.innerText.includes("Off")'),
    'explicitly declined checks');
  await key('Escape');
  assert.deepEqual((await read()).value, initial.value);
  assert.equal((await read()).automaticDownloads, false);
  const saved = join(profile, 'preferences-preview.json');
  writeFileSync(saved, exportPreferences({...initial.value, channel:'nightly', automaticChecks:true,
    updateNotifications:false, collapsedSidebar:true, elevation:true}));
  const original = {showMessageBox: dialog.showMessageBox, showOpenDialog: dialog.showOpenDialog};
  try {
    const reviews = [];
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[saved]});
    dialog.showMessageBox = async (_win, options) => { reviews.push(options); return {response:0}; };
    await settings('import');
    await settings('reset');
    assert.equal(reviews.length, 2);
    assert.ok(reviews.every(review => review.defaultId === 0 && review.cancelId === 0));
    assert.match(reviews[0].detail, /Nightly .*keeps its automatic check and download permissions/);
    assert.match(reviews[0].detail, /Update alerts · Off/);
    assert.match(reviews[0].detail, /Compact sidebar · On/);
    assert.match(reviews[0].detail, /Room view · Elevation/);
    assert.match(reviews[1].detail, /Stable .*Turn off automatic checks and downloads/);
    assert.match(reviews[1].detail, /Compact sidebar · Off/);
    assert.match(reviews[1].detail, /Room view · Plan/);
    assert.deepEqual((await read()).value, initial.value);
  } finally { Object.assign(dialog, original); }
}

module.exports = async function updates({evaluate, until, visible, click, screenshot, findResult, settings, read, profile, installer, win}) {
  await checkUpdateWorker(profile);
  const {dataFormats, formatMarker, runningNotes} = await import('../../dist/shared/releases.js');
  const {loadPreferences, savePreferences} = await import('../../dist/cli/services/studio-settings.js');
  const {configDirectory, cacheDirectory} = await import('../../dist/cli/services/platform-paths.js');
  const directory = configDirectory(process.platform, process.env, profile);
  const original = {fetch: globalThis.fetch, open: shell.openPath, show: shell.showItemInFolder};
  const digest = content => createHash('sha256').update(content).digest('hex');
  const sha = 'b'.repeat(40);
  const build = Buffer.from(JSON.stringify({tag: 'v1.0.0', channel: 'stable', sha, formats: dataFormats}));
  const payload = Buffer.from('fixture installer, never execute');
  const sums = Buffer.from(digest(build) + '  build.json\n' + digest(payload) + '  ' + installer + '\n');
  const files = {[installer]: payload, 'build.json': build, SHA256SUMS: sums};
  const row = {
    draft: false, prerelease: false, tag_name: 'v1.0.0', target_commitish: sha,
    body: '## Changes\nSave interrupted layouts.',
    assets: Object.entries(files).map(([name, bytes]) =>
      ({name, size: bytes.length, digest: 'sha256:' + digest(bytes), state: 'uploaded'})),
  };
  let cancelDelay = 0;
  const transfers = [];
  let opened = '';
  let shown = '';
  shell.showItemInFolder = file => { shown = file; };
  shell.openPath = async file => { opened = file; return ''; };
  globalThis.fetch = async (url, options) => {
    assert.equal(options.credentials, 'omit');
    if (url === 'https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases/latest') return Response.json(row);
    assert.ok(url.startsWith('https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v1.0.0/'));
    const name = basename(url);
    assert.ok(files[name]);
    if (name === installer) {
      transfers.push(options.signal);
      if (cancelDelay !== undefined) return new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => setTimeout(reject, cancelDelay, new Error('Stopped')), {once: true}));
    }
    return new Response(Uint8Array.from(files[name]));
  };
  const idle = () => until(async () => (await read()).phase === 'idle', 'finish update operation');
  const activity = () => evaluate('Array.from(document.querySelectorAll(".update-activity li strong"), n => n.textContent)');
  // Main-process state can settle one paint before the renderer enables the button.
  const control = label => until(() => evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('.release-panel button'))
      .find(b => b.innerText.trim() === ${JSON.stringify(label)} && !b.disabled);
    if (!button) return false;
    button.click();
    return true;
  })()`), 'enabled ' + label);
  try {
    await idle();
    assert.equal((await read()).value.automaticChecks, false);
    const running = require('../package.json').version;
    const release = globalThis.fetch;
    globalThis.fetch = async () => Response.json({...row, tag_name: 'v' + running,
      assets: row.assets.map(asset => ({...asset, name: asset.name.replace('1.0.0', running)}))});
    await settings('check');
    await idle();
    const successful = await read();
    assert.equal(successful.info.state, 'current');
    let checkSignal;
    globalThis.fetch = async (_url, {signal}) => new Promise((_resolve, reject) => {
      checkSignal = signal;
      signal.addEventListener('abort', () => reject(new Error('Stopped')), {once:true});
    });
    await control('Check for updates');
    await until(() => checkSignal, 'pending check');
    await control('Cancel update');
    await idle();
    await until(() => evaluate('document.querySelector(".version-state").innerText.includes("Cancelled")'),
      'cancelled check');
    assert.equal(checkSignal.aborted, true);
    assert.equal((await read()).checkedAt, successful.checkedAt);
    const cancelled = await evaluate('document.querySelector(".version-state").innerText');
    assert.doesNotMatch(cancelled, /up to date/i);
    assert.match(cancelled, /Last known release/);
    globalThis.fetch = async () => new Response('', {status: 503});
    await settings('check');
    await idle();
    await visible('.version-state .error');
    assert.equal((await read()).checkedAt, successful.checkedAt);
    assert.equal((await read()).failure, true);
    const stale = await evaluate('document.querySelector(".version-state").innerText');
    assert.doesNotMatch(stale, /up to date/i);
    assert.match(stale, /Last known release/);
    assert.match(stale, /Could not reach GitHub/);
    globalThis.fetch = release;
    await preferences({evaluate, until, visible, click, screenshot, settings, read, profile, win, directory});
    await settings('check');
    await idle();
    assert.equal((await read()).info.state, 'blocked');
    await assert.rejects(settings('download'), /Check the selected/);
    assert.equal(transfers.length, 0);
    await screenshot('update-blocked', 800, 560);
    row.body = formatMarker + '\n' + row.body;
    await settings('check');
    await idle();
    await until(() => evaluate("document.querySelectorAll('.release-notes').length === 3"), 'offline and offered notes');
    await click('.release-notes:first-child summary');
    await click('.version-state + .release-notes summary');
    const notes = await evaluate("Array.from(document.querySelectorAll('.release-notes[open] div'), n => n.innerText)");
    assert.equal(notes[0], runningNotes);
    assert.equal(notes[1], 'Save interrupted layouts.');
    await screenshot('release-notes');
    await control('Download installer');
    await until(() => transfers.length === 1, 'manual download without auto checks');
    // Withdrawing background permission must leave an explicit transfer alone.
    await settings('change', {automaticChecks: true});
    await settings('allowDownloads');
    await settings('change', {elevation:true});
    await click('[data-setting="Compare with defaults"] summary');
    await click('[aria-label="Review Automatic downloads"]');
    await until(() => evaluate('document.activeElement.matches(\'[aria-label="Automatic downloads"]\')'),
      'review download permission without changing it');
    await click('[aria-label="Restore Room view to Plan"]:enabled');
    await until(async () => !(await read()).value.elevation, 'restore a preference during a manual transfer');
    const permissions = await read();
    assert.equal(permissions.value.automaticChecks, true);
    assert.equal(permissions.automaticDownloads, true);
    await click('[data-setting="Compare with defaults"] summary');
    await settings('stopDownloads');
    await settings('change', {automaticChecks: false});
    await click('.update-activity summary');
    assert.deepEqual(await activity(), ['Update available', 'Update blocked']);
    await click('.update-activity button.plain');
    await visible('.update-activity [role=status]');
    await click('.update-activity summary');
    assert.equal(transfers[0].aborted, false, 'a manual installer download has its own cancel control');
    assert.equal((await read()).phase, 'downloading');
    await control('Cancel update');
    await idle();
    assert.ok(transfers[0].aborted);
    assert.equal((await read()).ready, false);
    await until(async () => (await activity())[0] === 'Download stopped', 'cancelled manual download in activity');
    assert.deepEqual(await activity(), ['Download stopped'], 'clearing history keeps an in-flight transfer under observation');

    // Only a second, local decision may start a background download.
    await settings('change', {automaticChecks: true});
    await settings('allowDownloads');
    await until(() => transfers.length === 2, 'opted-in background transfer');
    await click('[aria-label="Automatic downloads"]');
    await until(() => transfers[1].aborted, 'withdraw download permission');
    await idle();
    assert.equal(loadPreferences(directory).automaticDownloads, false);
    await settings('change', {automaticChecks: false});
    await settings('change', {automaticChecks: true});
    await settings('allowDownloads');
    await until(() => transfers.length === 3, 'another transfer after re-enabling');
    savePreferences(directory, {...(await read()).value, automaticChecks: false});
    await until(() => transfers[2].aborted, 'other channel opted out while unfocused');
    await idle();
    assert.equal((await read()).value.automaticChecks, false);

    cancelDelay = undefined;
    await settings('change', {automaticChecks: true, updateNotifications: false});
    await settings('allowDownloads');
    await click('[aria-label="Workspace"]');
    await visible('.welcome');
    await findResult('room');
    await evaluate('document.activeElement.setSelectionRange(1,3)');
    await until(async () => (await read()).ready, 'download finished outside settings');
    assert.equal((await read()).notification, '');
    assert.equal(opened, '');
    assert.deepEqual(await evaluate('[document.activeElement.value, document.activeElement.selectionStart, document.activeElement.selectionEnd]'),
      ['room', 1, 3]);
    await evaluate('document.querySelector("dialog").close()');
    await settings('change', {automaticChecks: false, updateNotifications: true});
    await click('[aria-label="Application"]');
    await visible('.release-panel');
    await screenshot('installer-ready');
    const recent = await activity();
    assert.equal(recent.length, 6);
    assert.deepEqual(recent.slice(0, 2), ['Installer verified', 'Update available'],
      'a muted background download still appears in activity after navigating back');
    assert.equal(recent.filter(label => label === 'Download stopped').length, 2);
    await click('.update-activity summary');
    await click('.update-activity button.plain');
    await visible('.update-activity [role=status]');
    assert.deepEqual(await activity(), []);
    assert.equal((await read()).ready, true, 'clearing activity keeps the verified installer');
    await click('.update-activity summary');
    const {search, key} = settingSearch(evaluate, visible);
    await search('Check for updates');
    await key('Enter');
    assert.equal(await evaluate('document.activeElement.matches("button") && document.activeElement.innerText.trim()'),
      'Check for updates', 'keyboard search lands on the check button even with a verified installer');
    assert.equal(opened, '');
    assert.equal((await read()).ready, true);
    await control('Later');
    await until(async () => (await read()).status.includes('Saved for later'), 'postpone installer');
    assert.equal(opened, '');
    await settings('change', {channel: 'nightly'});
    await idle();
    assert.equal((await read()).ready, false);
    await settings('change', {channel: 'stable'});
    await idle();
    assert.equal((await read()).ready, true);
    assert.equal(transfers.length, 4, 'returning to a postponed update needs no download');
    const cached = join(cacheDirectory(process.platform, process.env, profile),
      ...(running.includes('-nightly.') ? ['nightly'] : []), 'studio-update-stable', installer);
    assert.deepEqual(readFileSync(cached), payload);
    await control('Update and Restart');
    await until(async () => (await read()).failure, 'block replacement of a source checkout');
    assert.match((await read()).status, /original shortcut/);
    assert.equal((await read()).ready, true, 'blocked restart retains the downloaded update');
    assert.equal(opened, '', 'Studio never hands a user an installer to run');
    assert.equal(shown, '');
    writeFileSync(cached, 'tampered');
    await settings('restart');
    await idle();
    assert.equal(opened, '');
    assert.equal((await read()).ready, false);
    assert.equal((await read()).failure, true);
    assert.equal((await read()).info, null, 'an invalid restored package needs a fresh check before offering another download');
    await assert.rejects(settings('restart'), /Check for updates and download an installer first/u,
      'a stale restart request must fail before it starts any background work');
    await until(() => evaluate("document.querySelector('.release-panel .primary')?.innerText.includes('Check for updates')"),
      'no unusable download actions after losing a postponed package');
    await control('Check for updates');
    await idle();
    await until(() => evaluate("document.querySelector('.release-panel .primary')?.innerText.includes('Download installer')"),
      'a new check restores the download action');
    await control('Download installer');
    await until(async () => (await read()).ready, 'replacement installation package');
    assert.equal(transfers.length, 5);
    assert.equal(loadPreferences(directory).automaticDownloads, false);
    await require('./services-panel.cjs').inspectWithInstaller({evaluate, visible, click});
    assert.equal((await read()).ready, true, 'inspecting services leaves the verified installer ready');
    // A real transfer can take time to stop after the window closes.
    if (process.env.LUMEN_VERIFY_SUITE === 'application') {
      cancelDelay = 250;
      await settings('download');
      await until(() => transfers.length === 6 && existsSync(join(dirname(cached), 'download.part')),
        'installer write in progress at shutdown');
      assert.equal(transfers[5].aborted, false);
      assert.deepEqual(readFileSync(cached), payload);
    }
    console.log('Update consent, interruption, typing, postponed package, integrity and guarded restart passed.');
  } finally {
    globalThis.fetch = original.fetch;
    shell.openPath = original.open;
    shell.showItemInFolder = original.show;
    win.emit('focus');
  }
};
