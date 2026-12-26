'use strict';

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync, writeFileSync} = require('node:fs');
const {basename} = require('node:path');
const {shell} = require('electron');

module.exports = async function updates({evaluate, until, visible, click, screenshot, findResult, settings, read, profile, installer, win}) {
  const {dataFormats, formatMarker} = await import('../../dist/shared/releases.js');
  const {loadPreferences, savePreferences} = await import('../../dist/cli/services/studio-settings.js');
  const {configDirectory} = await import('../../dist/cli/services/platform-paths.js');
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
  let defer = true;
  const transfers = [];
  let opened = '';
  let shown = '';
  let failed = true;
  shell.showItemInFolder = file => { shown = file; };
  shell.openPath = async file => { opened = file; return failed ? 'OS denied' : ''; };
  globalThis.fetch = async (url, options) => {
    assert.equal(options.credentials, 'omit');
    if (url === 'https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases/latest') return Response.json(row);
    assert.ok(url.startsWith('https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v1.0.0/'));
    const name = basename(url);
    assert.ok(files[name]);
    if (name === installer) {
      transfers.push(options.signal);
      if (defer) return new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(new Error('Stopped')), {once: true}));
    }
    return new Response(Uint8Array.from(files[name]));
  };
  const idle = () => until(async () => (await read()).phase === 'idle', 'finish update operation');
  const control = label => evaluate(`Array.from(document.querySelectorAll('.release-panel button'))
    .find(b => b.innerText.trim() === ${JSON.stringify(label)} && !b.disabled)?.click()`);
  try {
    await idle();
    assert.equal((await read()).value.automaticChecks, false);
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
    assert.match(notes[0], /room/i);
    assert.equal(notes[1], 'Save interrupted layouts.');
    await screenshot('release-notes');
    await control('Download installer');
    await until(() => transfers.length === 1, 'manual download without auto checks');
    // Withdrawing background permission must leave an explicit transfer alone.
    await settings('change', {automaticChecks: true});
    await settings('allowDownloads');
    await settings('stopDownloads');
    await settings('change', {automaticChecks: false});
    assert.equal(transfers[0].aborted, false, 'a manual installer download has its own cancel control');
    assert.equal((await read()).phase, 'downloading');
    await control('Cancel update');
    await idle();
    assert.ok(transfers[0].aborted);
    assert.equal((await read()).ready, false);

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

    defer = false;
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
    await control('Open installer');
    await until(async () => (await read()).failure, 'OS handoff failure');
    assert.equal(basename(opened), installer);
    assert.deepEqual(readFileSync(opened), payload);
    await control('Show file');
    await until(() => shown === opened, 'reveal failed handoff');
    failed = false;
    await control('Open installer');
    await until(async () => (await read()).status.includes('Installer opened'), 'explicit OS handoff');
    writeFileSync(opened, 'tampered');
    opened = '';
    await settings('openInstaller');
    await idle();
    assert.equal(opened, '');
    assert.equal((await read()).ready, false);
    assert.equal((await read()).failure, true);
    assert.equal((await read()).info, null, 'an invalid restored package needs a fresh check before offering another download');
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
    console.log('Update consent, interruption, typing, postponed package, integrity and OS handoff passed.');
  } finally {
    globalThis.fetch = original.fetch;
    shell.openPath = original.open;
    shell.showItemInFolder = original.show;
    win.emit('focus');
  }
};
