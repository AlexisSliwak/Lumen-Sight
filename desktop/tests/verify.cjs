'use strict';
const assert = require('node:assert/strict');
const {dirname, join, sep} = require('node:path');
const {existsSync, readFileSync, renameSync, writeFileSync} = require('node:fs');
const {setTimeout: delay} = require('node:timers/promises');

const suites = {application, navigation, services, room, workspace};
const prompt = '[aria-label="Automatic update checks"]';

module.exports = async function verify(win, problems, getStudy) {
  assert.equal(win.getTitle(), 'LumenSight');
  const evaluate = code => win.webContents.executeJavaScript(code);
  async function until(check, label) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(25);
    }
    throw new Error('Timed out waiting for ' + label + '. ' + problems.join(' '));
  }
  const visible = selector => until(() => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
  const click = async selector => {
    await visible(selector);
    await visible('.scroll[aria-busy="false"]');
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  };
  async function screenshot(file, width = 1440, height = 938) {
    win.setContentSize(width,height);
    await until(() => evaluate(`innerWidth === ${width} && innerHeight === ${height}`), 'window size');
    await evaluate('document.fonts.ready.then(()=>true)');
    await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    const overflow = await evaluate(`Array.from(document.querySelectorAll('header,nav,.nav-section,.scroll,.content,.hero,.room-grid,.update-banner'))
      .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.className || el.tagName)`);
    if (process.env.LUMEN_UI_EVIDENCE) {
      await evaluate(`Promise.allSettled(document.getAnimations()
        .filter(a => a instanceof CSSTransition).map(a => a.finished)).then(() => true)`);
      // Let Chromium paint the final state after transitions have resolved.
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
      const frame = await win.webContents.capturePage(undefined, {stayHidden:true});
      assert.ok(!frame.isEmpty());
      writeFileSync(join(process.env.LUMEN_UI_EVIDENCE, file+'.png'), frame.toPNG());
    }
    assert.deepEqual(overflow, [], file + ' horizontal overflow');
    if (['zone-activity','zone-activity-long','light-overrides'].includes(file)) {
      await checkReadingDialog(file, width);
    }
  }

  async function checkReadingDialog(file, width) {
    const layout = () => evaluate(`(() => {
      const dialog = document.querySelector('dialog[open]');
      const search = dialog.querySelector('.list-filter');
      const results = dialog.querySelector('.results');
      const box = results.getBoundingClientRect();
      const title = dialog.querySelector('.dialog-title').getBoundingClientRect();
      const bottom = Math.min(box.bottom, dialog.getBoundingClientRect().bottom);
      const items = [...results.querySelectorAll('button')];
      const visible = items.filter(button => {
        const r = button.getBoundingClientRect();
        return r.top >= Math.max(title.bottom, box.top) - 1 && r.bottom <= bottom + 1;
      });
      return {extra:search.offsetHeight - search.querySelector('input').offsetHeight,
        focused:visible.includes(document.activeElement), count:items.length, visible:visible.length,
        overflow:dialog.scrollWidth - dialog.clientWidth, nested:results.scrollHeight - results.clientHeight};
    })()`);
    const original = await layout();
    assert.ok(original.extra < 6, file + ' search consumes only its own height');
    if (file.endsWith('-long')) assert.equal(original.count, 51, '50 readings and paging');
    else assert.equal(original.visible, 2, file + ' both rows fit without scrolling');
    try {
      win.webContents.setZoomFactor(2);
      await until(() => evaluate(`innerWidth === ${width / 2}`), 'high zoom');
      for (const index of new Set([0, 1, original.count - 1])) {
        await evaluate(`document.querySelectorAll('.related-readings .results button')[${index}].focus()`);
        const row = await layout();
        assert.ok(row.focused, file + ' row ' + index + ' clears the title at 200%');
        assert.ok(row.overflow <= 1 && row.nested <= 1, file + ' only one scroll surface at 200%');
      }
    } finally {
      win.webContents.setZoomFactor(1);
      await until(() => evaluate(`innerWidth === ${width}`), 'restore zoom');
      await evaluate('document.querySelector("dialog .icon").focus(); document.querySelector("dialog").scrollTo(0,0)');
    }
  }
  async function findResult(text) {
    await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",ctrlKey:true}))`);
    await until(() => evaluate('document.activeElement.matches("dialog [role=combobox]")'), 'keyboard search focus');
    await evaluate(`(() => {
      const input = document.activeElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event("input", {bubbles:true}));
    })()`);
    await until(() => evaluate('document.querySelector("dialog [role=combobox]").value === '+JSON.stringify(text)), 'search text');
  }
  const enterResult = () => evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
  await visible('.welcome');
  assert.equal(await evaluate('typeof require'), 'undefined');
  assert.equal(await evaluate('typeof process'), 'undefined');
  assert.equal(await evaluate('typeof window.lumen.invoke'), 'undefined');
  assert.equal(await evaluate('location.href'), 'lumen://studio/');
  assert.equal(await evaluate('document.fonts.check("16px Manrope") || document.fonts.status === "loading"'),true);
  const selected = process.env.LUMEN_VERIFY_SUITE;
  if (selected && selected !== 'application') {
    await click(prompt + ' .ghost');
    await until(() => evaluate('!document.querySelector(".update-banner")'), 'remember decline');
  }
  for (const name of selected ? [selected] : Object.keys(suites)) {
    assert.ok(Object.hasOwn(suites, name), 'Unknown Studio suite ' + name);
    await suites[name]({win, getStudy, evaluate, until, visible, click, screenshot, findResult, enterResult});
    assert.deepEqual(problems, []);
    console.log('Studio ' + name + ' checks passed.');
  }
};
module.exports.suites = Object.keys(suites);

async function application({win, evaluate, until, visible, click, screenshot, findResult}) {
  const {app, dialog} = require('electron');
  const profile = app.getPath('userData');
  const settings = (action, value) => evaluate(`window.lumen.settings(${JSON.stringify(action)},${JSON.stringify(value)})`);
  const read = () => settings('read');
  // Direct IPC calls bypass the disabled file buttons. A channel change can
  // still be verifying a postponed installer after the preference write.
  const channelReady = () => until(async () => (await read()).phase === 'idle', 'check saved installer for selected channel');
  const originalFetch = globalThis.fetch;
  const notice = '[aria-label="Software update"]';
  const launchRequests = [];
  const {formatMarker} = await import('../../dist/shared/releases.js');
  const {preferredInstallerKinds} = await import('../../dist/cli/services/platform-paths.js');
  const version = '1.0.0';
  const archive = 'LumenSight-Desktop-' + version + '-' + process.platform + '-' + process.arch +
    (process.platform === 'linux' ? '.tar.gz' : '.zip');
  const installer = archive.replace(/\.(tar\.gz|zip)$/u, '.' + preferredInstallerKinds(process.platform)[0]);
  globalThis.fetch = async (url, options) => {
    launchRequests.push({url, credentials: options.credentials});
    return Response.json({tag_name: 'v' + version, target_commitish: 'a'.repeat(40), draft: false, prerelease: false,
      body: formatMarker + '\n## Changes\nBetter draft recovery.',
      assets: [installer, archive, 'build.json', 'SHA256SUMS'].map(name =>
        ({name, size: 1024, digest: 'sha256:' + 'b'.repeat(64), state: 'uploaded'}))});
  };
  try {
    await visible(prompt);
    assert.match(await evaluate('document.querySelector(".update-banner").innerText'), /public GitHub releases at launch and daily/);
    await screenshot('update-choice');
    await screenshot('update-choice-compact', 800, 560);
    await click('[aria-label="Toggle sidebar"]');
    await until(async () => (await read()).value.collapsedSidebar, 'unrelated edit');
    win.emit('focus');
    assert.equal((await read()).askForUpdates, true);
    await click('[aria-label="Toggle sidebar"]');
    await until(async () => !(await read()).value.collapsedSidebar, 'undo unrelated edit');
    await click(prompt + ' .ghost');
    await until(() => evaluate('!document.querySelector(".update-banner")'), 'remember decline');
    const {configDirectory} = await import('../../dist/cli/services/platform-paths.js');
    const file = join(configDirectory(process.platform, process.env, profile), 'preferences.json');
    assert.ok(file.startsWith(profile + sep));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).preferences.automaticChecks, false);
    win.emit('focus');
    assert.equal((await read()).askForUpdates, false);
    await screenshot('welcome');
    const zoom = keyCode => win.webContents.sendInputEvent({type:'keyDown', keyCode,
      modifiers: [process.platform === 'darwin' ? 'meta' : 'control']});
    zoom('=');
    await until(() => win.webContents.getZoomFactor() > 1, 'zoom in');
    zoom('-');
    await until(() => win.webContents.getZoomFactor() === 1, 'zoom out');
    zoom('-');
    await until(() => win.webContents.getZoomFactor() < 1, 'below default size');
    zoom('0');
    await until(() => win.webContents.getZoomFactor() === 1, 'reset zoom');
    // Simulate a fresh profile in this disposable sandbox and take the other launch choice.
    renameSync(file, join(profile, 'declined.json'));
    win.emit('focus');
    await visible(prompt);
    assert.deepEqual(launchRequests, []);
    await click(prompt + ' .primary');
    await visible(notice);
    assert.deepEqual(launchRequests, [{url: 'https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases/latest', credentials: 'omit'}]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).preferences.automaticChecks, true);
    assert.match(await evaluate('document.querySelector(".update-banner [role=status]").innerText'), /Stable v1\.0\.0/);
    assert.ok(await evaluate('!!document.querySelector(".welcome")'));
    await screenshot('update-available');
    await screenshot('update-available-compact', 800, 560);
    await click(notice + ' .primary');
    await visible('.settings-page');
    assert.match(await evaluate('document.querySelector(".version-state").innerText'), /Available · v1\.0\.0/);
    assert.equal((await read()).notification, '');
    await click('[aria-label="Automatic checks"]');
    await until(async () => !(await read()).value.automaticChecks, 'disable automatic checks');
    assert.equal(launchRequests.length, 1, 'review never downloads the archive');

    // Stable and Nightly share preferences, including changes made while a check is in flight.
    const {savePreferences} = await import('../../dist/cli/services/studio-settings.js');
    const disabled = (await read()).value;
    const respond = globalThis.fetch;
    let finish;
    globalThis.fetch = (...args) => new Promise(resolve => { finish = () => resolve(respond(...args)); });
    savePreferences(dirname(file), {...disabled, automaticChecks: true});
    win.emit('focus');
    await until(() => !!finish, 'automatic check after external opt-in');
    savePreferences(dirname(file), disabled);
    finish();
    await until(async () => (await read()).phase === 'idle', 'external opt-out during check');
    assert.equal((await read()).value.automaticChecks, false);
    assert.equal((await read()).notification, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok((await evaluate('document.querySelector(".build-art").innerText')).includes('Running Stable · v' + require('../package.json').version));
  assert.equal(await evaluate('document.querySelector("nav [aria-current=page]").getAttribute("aria-label")'), 'Application');
  assert.equal(await evaluate(`document.querySelector('[aria-label="Automatic checks"]').checked`), false);
  await screenshot('application');
  await click('.support-template summary');
  await visible('.support-template[open]');
  const help = await evaluate('document.querySelector(".support-template textarea").value');
  assert.match(help, /LumenSight .*Desktop/u);
  assert.match(help, /What happened/u);
  assert.doesNotMatch(help, /127\.0\.0\.1|https?:|@/u);
  await click('.support-template summary');
  await click('.channel-choice button:last-child');
  await visible('.switch-note');
  await click('[aria-label="Software updates"]');
  await until(() => evaluate(`!document.querySelector('[aria-label="Software updates"]').checked`), 'independent notices');
  await click('[aria-label="Compact sidebar"]');
  await visible('.shell.condensed');
  await screenshot('application-compact',820,700);
  const saved = await evaluate(`window.lumen.settings('read').then(s => s.value)`);
  assert.equal(saved.channel, 'nightly');
  assert.equal(saved.updateNotifications, false);
  assert.equal(saved.automaticChecks, false);
  assert.equal(saved.connectionNotifications, true);
  assert.equal(saved.collapsedSidebar, true);
  const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.webContents.reload();
  await reloaded;
  await visible('.shell.condensed .welcome');
  assert.equal(await evaluate('document.querySelector(".update-banner")'), null);
  await click('[aria-label="Application"]');
  await visible('.switch-note');
  assert.match(await evaluate('document.querySelector(".build-art").innerText'), /Running Stable/u);
  const file = join(profile, 'settings-copy.json');
  const closedStudy = join(profile, 'study-window.json');
  const keep = join(profile, 'operator-copy.lumenworld');
  const {showOpenDialog, showSaveDialog, showMessageBox} = dialog;
  try {
    dialog.showSaveDialog = async () => ({canceled: false, filePath: file});
    dialog.showOpenDialog = async () => ({canceled: false, filePaths: [file]});
    const confirmations = [];
    let answer = 0;
    dialog.showMessageBox = async (_win, options) => {
      confirmations.push(options);
      return {response: answer};
    };
    await channelReady();
    await settings('export');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).preferences, saved);
    await assert.rejects(settings('export'), /Existing files are kept/u);
    writeFileSync(closedStudy, '{}');
    writeFileSync(keep, 'local data');
    assert.deepEqual((await settings('reset')).value, saved);
    assert.ok(existsSync(closedStudy));
    assert.equal(confirmations[0].defaultId, 0);
    answer = 1;
    const fresh = (await settings('reset')).value;
    assert.equal(fresh.channel, 'stable');
    assert.equal(fresh.collapsedSidebar, false);
    assert.equal(existsSync(closedStudy), false);
    assert.equal(readFileSync(keep, 'utf8'), 'local data');
    answer = 0;
    await channelReady();
    assert.deepEqual((await settings('import')).value, fresh);
    assert.match(confirmations.at(-1).detail, /Nightly · .*keeps its automatic check and download permissions/);
    answer = 1;
    const portable = JSON.parse(readFileSync(file, 'utf8'));
    portable.preferences.automaticChecks = true;
    writeFileSync(file, JSON.stringify(portable));
    assert.deepEqual((await settings('import')).value, saved, 'imports never opt this computer into network requests');
    const {configDirectory} = await import('../../dist/cli/services/platform-paths.js');
    const {savePreferences} = await import('../../dist/cli/services/studio-settings.js');
    const preferencesHome = configDirectory(process.platform, process.env, profile);
    const confirm = dialog.showMessageBox;
    dialog.showMessageBox = async () => {
      savePreferences(preferencesHome, fresh, {askForUpdates: true, automaticDownloads: false});
      return {response: 1};
    };
    await channelReady();
    const restored = await settings('import');
    assert.deepEqual(restored.value, saved);
    assert.equal(restored.askForUpdates, true, 'an archive cannot answer a pending question');
    dialog.showMessageBox = confirm;
    await settings('change', {automaticChecks: false});
    writeFileSync(file, 'not preferences');
    await assert.rejects(settings('import'), /current settings are unchanged/);
    assert.deepEqual((await read()).value, saved);
    const requests = [];
    globalThis.fetch = (url, opts) => new Promise((_resolve, reject) => {
      requests.push({url, signal: opts.signal});
      opts.signal.addEventListener('abort', () => reject(new Error('Aborted')), {once: true});
    });
    await settings('change', {automaticChecks: true});
    await until(() => requests.length > 0, 'automatic Nightly check');
    assert.match(requests[0].url, /per_page/);
    await settings('change', {automaticChecks: false});
    assert.equal(requests[0].signal.aborted, true);
    assert.equal((await read()).phase, 'idle');
    await settings('check');
    assert.equal(requests.length, 2);
    await settings('change', {channel: 'stable'});
    assert.equal(requests[1].signal.aborted, true);
    assert.equal((await read()).info, null);
    await settings('change', {channel: 'nightly'});
    await visible('.switch-note');
  } finally {
    Object.assign(dialog, {showOpenDialog, showSaveDialog, showMessageBox});
    globalThis.fetch = originalFetch;
  }
  await click('.channel-choice button:first-child');
  await until(() => evaluate('!document.querySelector(".switch-note")'), 'switch back');
  await click('[aria-label="Compact sidebar"]');
  await until(() => evaluate('!document.querySelector(".shell.condensed")'), 'restore expanded sidebar');
  await click('[aria-label="Software updates"]');
  await until(() => evaluate(`document.querySelector('[aria-label="Software updates"]').checked`), 'restore notices');
  await require('./updates.cjs')({evaluate, until, visible, click, screenshot, findResult, settings, read, profile, installer, win});
  await click('[aria-label="Workspace"]');
  await visible('.welcome');
}

async function navigation({getStudy, evaluate, until, visible, click, screenshot, findResult, enterResult}) {
  await click('[data-test="partition"]');
  await visible('[data-test="partition"][aria-pressed=true]');
  await screenshot('notebook',1152,736);
  await screenshot('compact',824,690);
  await visible('.login-row [data-action="device"]');
  await findResult('sign in');
  await enterResult();
  await visible('dialog form input[name="password"]');
  await click('[aria-label="Close dialog"]');
  await click('[data-test="partition"]');
  await click('[aria-label="Search commands"]');
  await visible('dialog input');
  await evaluate(`document.querySelector('dialog input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter', bubbles:true}))`);
  await until(() => evaluate('!document.querySelector("dialog")'), 'close palette');
  await click('[aria-label="Account"]');
  await click('[data-action="server"]');
  await visible('dialog input[name="endpoint"]');
  await evaluate(`document.querySelector('input[name="endpoint"]').value="http://outside.invalid"; document.querySelector('dialog form').requestSubmit()`);
  await visible('dialog [role=alert]');
  assert.match(await evaluate(`document.querySelector('dialog [role=alert]').textContent`), /HTTPS/);
  await click('[aria-label="Close dialog"]');
  await click('[aria-label="Services"]');
  await visible('.provider');
  assert.equal(await evaluate(`window.lumen.inspect("unknown").then(()=>false,()=>true)`), true);
  await click('.tabs button:last-child:enabled');
  await visible('input[name="token"]:enabled');
  await until(() => evaluate('!document.querySelector(".working")'), 'Railway provider probe');
  assert.match(await evaluate('document.querySelector(".provider").innerText'), /Link a project token/);
  await screenshot('railway',1280,805);
  await click('[aria-label="Light study"]');
  await until(() => getStudy() && !getStudy().webContents.isLoading(), 'light study');
  const lab = getStudy().webContents;
  assert.equal(await lab.executeJavaScript('location.href'), 'lumen://study/');
  assert.equal(await lab.executeJavaScript('typeof window.lumen'), 'undefined');
  await lab.executeJavaScript(`document.querySelector('[data-act="view-section"]').click();
    document.querySelector('[data-act="origin-floor"]').click()`);
  assert.match(await lab.executeJavaScript('document.body.innerText'), /blocked/i);
  await require('./study.cjs')(getStudy());
  getStudy().close();

  if (process.env.LUMEN_VERIFY_ACCOUNT === '1') {
    const {randomBytes} = require('node:crypto');
    const {spawn} = require('node:child_process');
    const {once} = require('node:events');
    const {generateTotp} = await import('../../dist/server/security.js');
    const api = spawn('node',[join(__dirname, 'coordinator.mjs')],{stdio:['ignore','ignore','inherit','ipc']});
    const exited = once(api,'exit');
    const button = key => click(`[data-action="${key}"]`);
    const nav = label => click(`nav [aria-label="${label}"]`);
    async function submit(key, values) {
      await button(key);
      await visible('dialog form');
      await evaluate(`(() => {
        const form = document.querySelector('dialog form');
        for (const [name, value] of Object.entries(${JSON.stringify(values)})) {
          form.elements.namedItem(name).value=value;
        }
        form.requestSubmit();
      })()`);
      await until(() => evaluate('!document.querySelector("dialog") || !!document.querySelector("dialog [role=alert]")'),key);
      const alert = await evaluate('document.querySelector("dialog [role=alert]")?.textContent');
      if (alert) throw new Error(key + ' failed. ' + alert);
    }
    try {
      const [endpoint] = await Promise.race([once(api,'message'),exited]);
      assert.match(endpoint,/^http:\/\/127\.0\.0\.1:\d+$/u);
      const email = 'studio@example.invalid';
      const password = randomBytes(24).toString('hex');
      await nav('Account');
      await submit('server',{endpoint});
      await submit('register',{email,password,household:'North House'});
      await visible('.sensitive');
      const setupKey = () => evaluate(`document.querySelector('.sensitive').textContent.split('\\n')[1]`);
      const first = await setupKey();
      await nav('Account');
      await submit('restartEnrollment',{email,password});
      await visible('.sensitive');
      const secret = await setupKey();
      assert.ok(first && secret && first !== secret, 'Restart must issue a replacement setup key');
      await submit('verify',{password,code:generateTotp(secret)});
      await visible('[data-action="create"]');
      assert.ok(!await evaluate('document.querySelector(".sensitive") !== null'));
      await nav('Account');
      await button('identity');
      await submit('prepareReplacement',{});
      await visible('.sensitive');
      const discarded = await setupKey();
      await button('cancelReplacement');
      await visible('[data-action="identity"]');
      assert.equal(await evaluate('document.querySelector(".sensitive")'), null);
      await button('identity');
      await submit('prepareReplacement',{});
      await visible('.sensitive');
      const next = await setupKey();
      assert.ok(next && discarded && next !== discarded && next !== secret, 'Replacement setup must be new');
      assert.equal(await evaluate('document.querySelector(".nav-item[aria-current=page]").innerText.trim()'), 'Account');
      await assert.rejects(submit('confirmReplacement',{password,code:generateTotp(secret),newCode:'invalid'}),
        /new authenticator/iu);
      assert.equal(await evaluate('document.querySelectorAll("dialog input[type=password]").length'), 3);
      assert.ok(await evaluate('Array.from(document.querySelectorAll("dialog input")).every(field => !field.value)'));
      await click('[aria-label="Close dialog"]');
      await submit('confirmReplacement',{password,code:generateTotp(secret),newCode:generateTotp(next)});
      await visible('[data-action="sessions"]');
      assert.equal(await evaluate('document.querySelector(".sensitive")'), null);
      assert.equal(await evaluate('document.querySelector(".workspace h1").textContent'), 'Authenticator replaced');
      await nav('Properties');
      await visible('[data-action="create"]');
      await submit('create',{name:'South studio'});
      await nav('Overview');
      await visible('.room .blockers');
      await visible('[title="Event stream · live"]');
      assert.equal(await evaluate('document.querySelector(".preflight .primary").disabled'),true);
      const room = await evaluate('document.querySelector(".room").innerText');
      assert.match(room,/0 fixtures/u);
      assert.match(room,/0 cameras/u);
      assert.match(room,/Connect the property controller/u);
      assert.match(room,/Confirm the property boundary/u);
      assert.match(room,/Request Shadow and wait for confirmation/u);
      assert.doesNotMatch(room,/edge lease inactive|shadow_review_required/u);
      assert.doesNotMatch(room,/Wait for the current request|received invalid|undefined/u);
      await screenshot('property');
      await screenshot('small-property',842,690);
      await screenshot('minimum-property',800,560);
      assert.equal(await evaluate('document.querySelector("nav").scrollHeight <= document.querySelector("nav").clientHeight + 1'), true);
      await evaluate(`window.observedStates = [];
        window.stopObserving = window.lumen.watch(feed => {
          if (feed.type === "state") window.observedStates.push(feed.state);
        }); true;`);
      await nav('Cameras');
      await visible('[data-action="connect"]');
      await screenshot('cameras',1180,792);
      await nav('Controller');
      await visible('[data-action="pair"]');
      await screenshot('controller',1240,788);
      const interrupted = await evaluate('window.stopObserving(); window.observedStates.filter(state => state !== "live")');
      assert.deepEqual(interrupted, [], 'navigating an unchanged property preserves its live connection');
      await button('pair');
      await visible('.sensitive');
      await visible('[data-action="setupEdge"]');
      await nav('Properties');
      await visible('[data-action="select"]');
      await button('identity');
      await visible('[data-action="inviteOwner"]');
      await visible('.workspace [aria-label="Filter list"]');
      const householdFilter = async value => evaluate(`(() => {
        const input = document.querySelector('.workspace [aria-label="Filter list"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
      await householdFilter('unknown property');
      await until(() => evaluate('!document.querySelector("[data-action=create]")'), 'filter hides unrelated households');
      await householdFilter('studio North');
      await visible('.line [data-action="create"]');
      assert.match(await evaluate('document.querySelector(".line").innerText'), /South studio.*unpaired/);
      await screenshot('choose-household', 800, 560);
      await submit('create',{name:'Workshop'});
      await nav('Overview');
      await visible('.room .blockers');
      assert.equal(await evaluate('document.querySelector("header .context").innerText.trim()'),'Workshop');
      await nav('Properties');
      await visible('[data-action="select"]');
      await findResult('south studio');
      await until(() => evaluate('document.querySelector(".results .current")?.textContent.includes("South studio")'), 'property result');
      await enterResult();
      await visible('.room .blockers');
      assert.equal(await evaluate('document.querySelector("header .context").innerText.trim()'),'South studio');
      await nav('Account');
      await button('identity');
      await visible('[data-action="exportAccount"]');
      await button('sessions');
      await visible('[data-action="identity"]');
      await until(() => evaluate('document.querySelector(".scroll").innerText.includes("This device · desktop")'), 'desktop session');
      await click('.workspace .row button[aria-pressed=false]');
      await until(() => evaluate('document.querySelector(".scroll").innerText.includes("No other sign-ins.")'), 'this device stays separate');
      await click('.workspace .row button[aria-pressed=true]');
      await visible('.line');
      assert.equal(await evaluate('document.querySelector("[data-action=revokeSession]")'), null);
      assert.equal(await evaluate('document.querySelector(".nav-item[aria-current=page]").getAttribute("aria-label")'), 'Account');
      await screenshot('sessions', 1152, 768);
      await screenshot('sessions-expanded', 1240, 788);
      assert.equal(await evaluate('document.querySelector(".nav-item[aria-current=page]").innerText.trim()'), 'Account');
      await findResult('account details');
      await enterResult();
      await visible('[data-action="inviteOwner"]');
      await button('inviteMember');
      await visible('dialog select[name=role]');
      assert.equal(await evaluate('document.querySelector("dialog select[name=role]").value'), 'Viewer');
      const memberReview = await evaluate('document.querySelector("dialog .fields p").innerText');
      assert.match(memberReview, /current and future properties/i);
      assert.match(memberReview, /Viewers can read.*Managers can control lights/i);
      assert.match(memberReview, /Existing members keep their role/i);
      assert.equal(await evaluate('document.querySelector("dialog option[value=Owner]")'), null);
      await click('[aria-label="Close dialog"]');
      await submit('inviteMember', {email: 'visitor@example.invalid', role: 'Manager'});
      await visible('.sensitive');
      assert.equal(await evaluate('document.querySelector(".sensitive").innerText.includes("visitor@example.invalid · manager")'), true);
      await button('householdAccess');
      await visible('[data-action="withdrawInvitation"].danger');
      assert.equal(await evaluate('document.querySelector(".sensitive,[data-action=removeMember]")'), null);
      await submit('withdrawInvitation', {});
      await until(() => evaluate('document.querySelector(".workspace h1").innerText.includes("Invitation withdrawn")'), 'withdrawn');
      await button('householdAccess');
      await visible('[data-action="identity"]');
      assert.equal(await evaluate('document.querySelector("[data-action=withdrawInvitation]")'), null);
      await button('identity');
      await button('reviewDeletion');
      await visible('[data-action="identity"]');
      const review = await evaluate('document.querySelector(".scroll").innerText');
      assert.match(review, /South studio/u);
      assert.match(review, /Workshop/u);
      await nav('Account');
      await button('logout');
      await visible('[data-action="login"]');
      assert.equal(await evaluate('document.querySelector(".room,.sensitive,.room-map")'),null);
      assert.equal(await evaluate(`window.lumen.plan('unknown').then(()=>false,()=>true)`),true);
      console.log('Owner enrollment, authenticator replacement, keyring, pairing, isolated empty homes, live connection and logout passed.');
    } finally {
      if (api.connected) api.disconnect();
      const [code] = await exited;
      assert.equal(code,0);
    }
  }
}

async function services(probes) {
  await probes.click('[aria-label="Application"]');
  await probes.visible('.settings-page');
  await require('./services-panel.cjs')(probes);
  await probes.click('[aria-label="Workspace"]');
  await probes.visible('.welcome');
}

async function mountRoomProbe({evaluate, visible}) {
  // The room probe mounts another studio in this window. Release the original
  // keyboard handler and stream subscription before replacing its document.
  await evaluate('window.dispatchEvent(new PageTransitionEvent("pagehide"))');
  assert.equal(await evaluate('document.getElementById("app").childElementCount'), 0);
  const {outputFiles} = require('esbuild').buildSync({
    entryPoints:[join(__dirname,'room.tsx')], bundle:true, platform:'browser', write:false,
    format:'iife', jsx:'automatic', minify:true, loader:{'.css':'empty'}, define:{'window.lumen':'window.roomProbe'},
  });
  await evaluate(outputFiles[0].text);
  await visible('.plan polyline');
}

async function room({evaluate, until, visible, click, screenshot, findResult, enterResult}) {
  await mountRoomProbe({evaluate, visible});
  await visible('.preflight .primary:enabled');
  assert.match(await evaluate('document.querySelector(".inspector .evidence").innerText'), /Measured calibration · ±3 cm/);
  await screenshot('installed-plan',1320,850);
  await evaluate(`window.realRead = window.roomProbe.sight;
    window.readCount = 0;
    window.roomProbe.sight = async home => ++window.readCount === 1
      ? {temporarilyUnavailable:'Controller timed out.'} : window.realRead(home); true;`);
  await until(() => evaluate('document.body.innerText.includes("Controller timed out.")'), 'temporary sight failure');
  assert.equal(await evaluate('document.querySelector(".plan polyline")'), null, 'stale sightline removed');
  await visible('.plan polyline');
  assert.equal(await evaluate('document.body.innerText.includes("Controller timed out.")'), false, 'sightline recovered without navigation');
  await evaluate(`window.showRoom = visible => {
    Object.defineProperty(document, 'hidden', {configurable:true, value:!visible});
    document.dispatchEvent(new Event('visibilitychange'));
  };
  window.showRoom(false); window.readCount = 0;`);
  await delay(1150);
  assert.equal(await evaluate('window.readCount'), 0, 'a hidden room does no polling');
  assert.equal(await evaluate('!!document.querySelector(".plan polyline")'), false);
  await evaluate(`window.roomProbe.sight = async () => { window.readCount++; throw new Error('Owner access required.'); };
    window.showRoom(true);`);
  await until(() => evaluate('document.body.innerText.includes("Owner access required.")'), 'permission loss');
  await evaluate('window.showRoom(false);window.showRoom(true)');
  await delay(1150);
  assert.equal(await evaluate('window.readCount'), 1, 'denied reads never trigger automated retry');
  assert.equal(await evaluate('!!document.querySelector(".plan polyline")'), false);
  await evaluate(`delete document.hidden;
    window.realPlan = window.roomProbe.plan;
    window.planCount = 0;
    window.roomProbe.plan = async home => ++window.planCount === 1
      ? {temporarilyUnavailable:'Plan not ready.'} : window.realPlan(home);
    window.roomProbe.sight = window.realRead;
    window.tryRoom('live', room => ({edge:{...room.edge,id:'replacement'}}));`);
  await until(() => evaluate('document.body.innerText.includes("Plan not ready.")'), 'writer replacement');
  await visible('.plan polyline');
  assert.equal(await evaluate('window.planCount'), 2, 'recover the new writer’s plan');
  await evaluate(`window.roomProbe.plan = () => new Promise(resolve => { window.finishLatePlan = resolve; });
    window.tryRoom('live', room => ({edge:{...room.edge,id:'slow'}}));`);
  await until(() => evaluate('typeof window.finishLatePlan === "function"'), 'slow plan');
  await evaluate(`window.roomProbe.plan = window.realPlan; window.tryRoom('live')`);
  await visible('.plan polyline');
  await evaluate(`window.finishLatePlan({temporarilyUnavailable:'Old controller.'}); true;`);
  await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  assert.equal(await evaluate('document.body.innerText.includes("Old controller.")'), false, 'late result from previous writer ignored');
  assert.equal(await evaluate('!!document.querySelector(".plan polyline")'), true);
  const lastAction = () => evaluate('[document.querySelector(".scroll").dataset.actionKey,document.querySelector(".scroll").dataset.actionTarget]');
  await click('.inspector .evidence button');
  assert.deepEqual(await lastAction(), ['cameras','C1'], 'review the camera behind the local sightline');
  await evaluate(`window.tryRoom('live', room => ({
    zones: room.zones.map(zone => ({...zone, sectionId:null, reasons:['blind_occupancy']})),
  }))`);
  await visible('.inspector .section-link');
  await evaluate(`window.tryRoom('live', room => ({
    occupancy: room.occupancy.map(section => ({...section, classification:'outdoor'})),
    lights: room.lights.map(light => ({...light, desiredOn:false, reportedState:'off', lastReason:'no_active_zone'})),
    zones: room.zones.map(zone => ({...zone, sectionId:null, reasons:['blind_occupancy']})),
  }))`);
  await until(() => evaluate('document.querySelector(".inspector dd:nth-of-type(3)").innerText === "Off"'), 'indoor light excludes outdoor occupancy');
  const readings = () => evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('.inspector dt'),
    field => [field.textContent, field.nextElementSibling.textContent]))`);
  const outdoor = await readings();
  assert.equal(outdoor['Assigned zones'], '1 active');
  assert.equal(outdoor.Desired, 'Off');
  assert.equal(outdoor.Reported, 'off');
  assert.ok(!('Auto demand' in outdoor));
  await click('.inspector .section-link');
  assert.deepEqual(await lastAction(), ['occupancy','room'], 'the installed plan resolves a missing telemetry section ID');
  await evaluate('window.tryRoom("live")');
  await until(() => evaluate('!document.querySelector(".inspector .section-link")'), 'a direct sighting does not imply occupancy');
  await evaluate(`const fixtures = document.querySelector('.selectors select');
    fixtures.value = 'lamp'; fixtures.dispatchEvent(new Event('change',{bubbles:true}));`);
  await until(() => evaluate('document.querySelector(".inspector h2").textContent === "Reading lamp"'), 'selected light');
  await evaluate(`document.querySelector('.plan-zone[aria-label="Table"]').dispatchEvent(
    new KeyboardEvent("keydown", {key:"Enter",bubbles:true}))`);
  await visible('.plan-zone[aria-label="Table"][aria-pressed="true"]');
  assert.equal(await evaluate('document.querySelector(".inspector h2").textContent'),'Reading lamp');
  assert.match(await evaluate('document.querySelector(".inspector .evidence").innerText'), /Blocked by Partition/);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.inspector dd')).slice(0,4).map(e=>e.textContent.toLowerCase())`),
    ['off','1 active','on','off'], 'another zone is active, desired is on, the physical report stays off');
  assert.match(await evaluate('document.querySelector(".inspector").innerText'),/Another assigned zone/);
  await click('.inspector .controls .segmented button:last-child');
  assert.equal(await evaluate('document.querySelector(".scroll").dataset.actionTarget'),'lamp');
  await click('.room-map .segmented button:last-child');
  await visible('svg[aria-label="Elevation along the measured path"]');
  assert.match(await evaluate('document.querySelector(".plan").textContent'),/Eye · 1\.62 m/);
  await screenshot('installed-elevation',960,790);
  await evaluate('window.tryRoom("remapped")');
  await until(() => evaluate('document.querySelector(".inspector h2").textContent === "No fixture selected"'),
    'a zone losing its assignment releases the old fixture');
  assert.equal(await evaluate('document.querySelector(".inspector .controls")'), null);
  assert.equal(await evaluate('document.querySelector(".selectors label:last-child select").value'), 'Table');
  await evaluate('window.tryRoom("live")');
  await until(() => evaluate('document.querySelector(".inspector h2").textContent === "Reading lamp"'), 'assignment restored');
  const firstChecks = await evaluate('window.roomChecks');
  await click('.history summary');
  const newest = () => evaluate('document.querySelector(".history p")?.innerText ?? ""');
  await evaluate('window.tryRoom("swapped")');
  await until(async () => (await newest()).includes('Reading lamp · reported off → on'), 'two reports swapped');
  assert.match(await newest(), /Pendant · reported on → off/);
  assert.match(await newest(), /1 reported on/);
  await evaluate('window.tryRoom("live")');
  await until(async () => (await newest()).includes('Reading lamp · reported on → off'), 'restore reports');
  for (let n = 0; n < 6; ++n) {
    await evaluate('window.tryRoom("forced")');
    await until(async () => (await newest()).includes('Reading lamp · desired off · auto → forced off'), 'new override');
    await evaluate('window.tryRoom("live")');
    await until(async () => (await newest()).includes('Reading lamp · desired on · forced off → auto'), 'resume Auto');
  }
  assert.equal(await evaluate('document.querySelectorAll(".history p").length'), 12);
  assert.equal(await evaluate('window.roomChecks'), firstChecks, 'live output changes keep the current readiness checks');
  await evaluate('document.querySelector(".history").scrollIntoView({block:"start"})');
  await screenshot('session-history',950,780);
  await evaluate(`window.tryRoom("live", room => ({lights:[...room.lights,
    {...room.lights[0], homeId:"other", id:"outside", displayName:"Another home"},
    ...Array.from({length:54}, (_,i) => ({...room.lights[0], displayName:"Strip " + (i+1),
      id:"strip-" + (i+1), entityId:"light.strip_" + (i+1)}))]}))`);
  await until(async () => (await newest()).includes('Strip 1 · newly listed'), 'fixture details in a large update');
  assert.doesNotMatch(await newest(), /Another home|Strip 4 /);
  assert.match(await newest(), /55 reported on/);
  await click('.history p .more-changes');
  assert.match(await newest(), /Strip 50 · newly listed/);
  assert.match(await newest(), /4 more changes were not kept/);
  await click('.history p [aria-label*="light.strip_50"]');
  await until(() => evaluate('document.activeElement.matches(".inspector h2") && document.activeElement.textContent === "Strip 50"'),
    'inspect the current fixture from history with keyboard focus');
  await click('.history [aria-pressed=false]');
  assert.match(await newest(), /Strip 50 · newly listed/);
  assert.doesNotMatch(await newest(), /Strip 1 ·/);
  await click('.history [aria-pressed=true]');
  await evaluate(`window.tryRoom("live", room => ({lights:[...room.lights,
    {...room.lights[0], id:"strip-50", entityId:"light.replacement", displayName:"Replacement"}]}))`);
  await until(() => evaluate('document.querySelector(".inspector h2").textContent === "Replacement"'), 'fixture rebound');
  assert.match(await evaluate('document.querySelector(".history").innerText'), /Strip 50 · newly listed/);
  assert.equal(await evaluate(`document.querySelector('.history [aria-label*="light.strip_50"]')`), null,
    'a rebound entity cannot open from an old reading');
  await evaluate('window.tryRoom("live")');
  await until(() => evaluate('document.querySelector(".inspector h2").textContent === "No fixture selected"'), 'fixture removed');
  assert.equal(await evaluate('document.querySelector(".history button[aria-label*=replacement]")'), null);
  await evaluate('window.tryRoom("lost-feedback")');
  await visible('.blockers [title="managed_fixture_unavailable"]');
  assert.equal(await evaluate('document.querySelector(".preflight .primary").disabled'),true);
  await until(() => evaluate('document.querySelector(".history").innerText.includes("Reading lamp · disconnected · reported off → unknown")'),
    'separate reported changes in history');
  assert.match(await evaluate('document.querySelector(".history").innerText'), /Pendant · disconnected · reported on → unknown/);
  await click('.history summary');
  await evaluate(`window.tryRoom('live', room => ({
    lights: room.lights.map(light => ({...light, zoneIds:[...light.zoneIds,'NoSensor','Entry']})),
    zones: [...room.zones, {...room.zones[0], id:'Entry', name:'Entrance', transition:'pending_off', reasons:['blind_occupancy']},
      {...room.zones[0], homeId:'other', id:'Other', name:'Another home'},
      {...room.zones[0], id:'Soon', name:'Doorway', active:false, transition:'turning_on'}],
  }))`);
  await click('.zone-activity');
  const zoneText = () => evaluate('document.querySelector(".related-readings").innerText');
  assert.match(await zoneText(), /Doorway/);
  assert.doesNotMatch(await zoneText(), /Another home/);
  await click('.zone-filters [data-filter=inactive]');
  assert.match(await zoneText(), /Doorway/);
  assert.doesNotMatch(await zoneText(), /Entrance|Desk|NoSensor/);
  await click('.zone-filters [data-filter=active]');
  assert.match(await zoneText(), /Entrance/);
  assert.doesNotMatch(await zoneText(), /Doorway|Table|NoSensor/);
  await screenshot('zone-activity',860,640);
  await click('.related-readings .results button:nth-child(2)');
  await visible('.inspector .section-link');
  assert.match(await evaluate('document.querySelector(".room-map").innerText'), /Entry is not shown in the installed plan/);
  await click('.inspector .zone-summary button');
  assert.match(await zoneText(), /Entrance/);
  assert.doesNotMatch(await zoneText(), /NoSensor|Table/);
  await click('dialog [aria-label="Close dialog"]');
  await click('.inspector .section-link');
  assert.deepEqual(await lastAction(), ['occupancy','room'], 'inspect the reported section for blind occupancy');
  await click('.inspector .missing-zones');
  assert.match(await zoneText(), /NoSensor/);
  assert.doesNotMatch(await zoneText(), /Entrance|Table/);
  await evaluate('window.tryRoom("live")');
  await until(async () => (await zoneText()).includes('No matching readings'), 'live repair removes missing reading');
  await click('.zone-filters [data-filter=all]');
  await click('.related-readings .results button');
  assert.deepEqual(await lastAction(), ['occupancy','room'], 'inspecting readings never sends a control request');
  await evaluate('window.tryRoom("missing-lamp")');
  const checkExample = name => until(() => evaluate(
    `document.querySelector(".blockers button")?.innerText.includes("${name}")`), 'blocked device ' + name);
  await checkExample('Reading lamp');
  await until(() => evaluate('document.querySelector(".blockers").innerText.includes("Coordinator and Controller")'), 'both checks');
  assert.equal(await evaluate('document.querySelectorAll(".blockers button").length'), 1, 'same example appears once');
  await click('.blockers button');
  assert.deepEqual(await evaluate('[document.querySelector(".scroll").dataset.actionKey,document.querySelector(".scroll").dataset.actionTarget]'),
    ['lights','lamp']);
  const checked = await evaluate('window.roomChecks');
  await click('.preflight > .row:last-child button.plain');
  await until(() => evaluate('window.roomChecks === ' + (checked + 2)), 'one fresh check per source');
  await checkExample('Reading lamp');
  await evaluate('window.tryRoom("missing-pendant")');
  await checkExample('Pendant');
  assert.equal(await evaluate('document.querySelector(".blockers").innerText.includes("Reading lamp")'), false);
  await screenshot('readiness', 880, 810);
  await evaluate('window.tryRoom("stale-check")');
  await visible('.blockers [title="revision_changed_refresh_before_activating"]');
  assert.equal(await evaluate('document.querySelector(".blockers button")'), null);
  assert.equal(await evaluate('document.querySelector(".preflight .primary").disabled'), true);
  await click('.preflight > .row:last-child button.plain');
  assert.equal(await evaluate('document.querySelector(".scroll").dataset.actionKey'), 'overview',
    'a stale check refreshes the property as well as readiness');
  await evaluate('window.tryRoom("live")');
  await visible('.preflight .primary:enabled');
  await evaluate('window.tryRoom("offline")');
  await until(() => evaluate('document.querySelector(".inspector").textContent.includes("Last known state")'), 'offline status');
  assert.equal(await evaluate('document.querySelector(".preflight .primary").disabled'),true);
  await click('.zone-activity');
  assert.match(await zoneText(), /Last known readings/);
  await click('dialog [aria-label="Close dialog"]');
  for (const [trial, label] of [['empty','No current sightline'],['no-eye','Uncertain path'],['legacy','Clear sightline']]) {
    await evaluate(`window.tryRoom("${trial}")`);
    await until(() => evaluate(`document.querySelector(".inspector .evidence strong")?.textContent === "${label}"`), trial);
    const text = await evaluate('document.querySelector(".inspector .evidence").innerText');
    assert.doesNotMatch(text, /calibration|±/i, 'No fabricated eye precision for ' + trial);
    if (trial === 'legacy') assert.match(text, /Origin Y 1\.62 m/);
    else assert.equal(await evaluate('document.querySelector(".plan polyline")'),null);
  }
  await evaluate('window.tryRoom("old-sight")');
  await visible('.plan-zone');
  assert.equal(await evaluate('document.querySelector(".plan polyline")'),null);
  assert.equal(await evaluate('document.querySelector(".inspector .evidence button")'), null);
  await evaluate(`window.tryRoom("stale-plan", room => ({
    zones: room.zones.map(zone => ({...zone, sectionId:null, reasons:['blind_occupancy']})),
  }))`);
  await until(() => evaluate('document.body.innerText.includes("different world revisions")'), 'stale geometry notice');
  assert.equal(await evaluate('document.querySelector(".plan")'),null);
  assert.equal(await evaluate('document.querySelector(".inspector .section-link")'),null, 'a stale plan cannot resolve a section');
  await visible('.blockers [title="revision_changed_refresh_before_activating"]');
  assert.equal(await evaluate('document.querySelector(".preflight .primary").disabled'),true);
  await evaluate('window.tryRoom("missing-credential")');
  await visible('.blockers [title="camera_credentials_unavailable"]');
  assert.match(await evaluate('document.querySelector(".blockers").textContent'), /Reconnect the camera locally/);
  await checkExample('Wall');
  await click('.blockers button');
  assert.deepEqual(await evaluate('[document.querySelector(".scroll").dataset.actionKey,document.querySelector(".scroll").dataset.actionTarget]'),
    ['cameras','C1']);
  assert.equal(await evaluate('document.querySelector(".preflight .primary").disabled'),true);
  await evaluate('window.tryRoom("viewer")');
  await until(() => evaluate('!document.querySelector(".preflight")'),'viewer controls');
  assert.equal(await evaluate('document.querySelector(".plan, .inspector .controls")'),null);
  await click('.zone-activity');
  await click('.zone-filters [data-filter=active]');
  await click('.related-readings .results button');
  assert.equal(await evaluate('document.querySelector(".selectors select").value'), 'pendant');
  assert.equal(await evaluate('document.querySelector(".inspector .controls")'), null);
  await evaluate(`window.tryRoom("viewer", room => ({lights: room.lights.map(light => ({...light, zoneIds:[]}))}))`);
  await click('.zone-activity');
  await click('.related-readings .results button');
  await until(() => evaluate('document.querySelector(".inspector").innerText.includes("No fixture is assigned")'), 'unassigned zone without a plan');
  assert.match(await evaluate('document.querySelector(".inspector").innerText'), /Desk · on/);
  await evaluate('window.tryRoom("viewer")');
  await until(() => evaluate('document.querySelector(".inspector").innerText.includes("Open Lights in this zone")'), 'assignment arrived after choosing a zone');
  await evaluate(`window.tryRoom("viewer", room => ({zones:Array.from({length:120}, (_,i) =>
    ({...room.zones[i%2], id:"area-" + i, name:i === 1 ? "Entry".repeat(24) : "Room " + i}))}))`);
  await click('.zone-activity');
  await screenshot('zone-activity-long',800,560);
  assert.equal(await evaluate(`(() => {
    const dialog = document.querySelector('dialog');
    return dialog.scrollHeight <= dialog.clientHeight + 1;
  })()`), true, 'long lists scroll independently of the zone filter');
  await evaluate('document.querySelector(".related-readings .results").scrollTop = 600');
  await click('.zone-filters [data-filter=inactive]');
  assert.equal(await evaluate('document.querySelector(".related-readings .results").scrollTop'), 0);
  await click('.related-readings .results button');
  await until(() => evaluate('document.querySelector(".inspector").innerText.includes("Entry".repeat(24))'), 'long zone name');
  assert.equal(await evaluate(`(() => {
    const inspector = document.querySelector('.inspector');
    return inspector.scrollWidth <= inspector.clientWidth + 1;
  })()`), true, 'the full zone name wraps in the inspector');
  console.log('Room plan, multi-zone demand, selected controls, elevation, feedback, disconnect and Viewer checks passed.');
  await evaluate('window.openOfflineRoom()');
  await visible('[data-action="select"]');
  await findResult('light.lamp');
  await visible('dialog [role=status]');
  assert.equal(await evaluate('document.querySelector(".results [role=option]")'), null, 'no previous property data');
  await click('[aria-label="Close dialog"]');
  await click('[data-action="select"]');
  await visible('.preflight .ghost:enabled');
  await findResult('reading');
  await until(() => evaluate('document.querySelectorAll(".results button").length===2'), 'matching lamp and section');
  await evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}))');
  await until(() => evaluate('document.querySelector(".results .current")?.textContent.includes("Reading area")'), 'next result');
  await screenshot('search',1152,768);
  await enterResult();
  await visible('.line h3');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".line h3"),el=>el.textContent)'), ['Reading area']);
  await findResult('camera C1');
  await visible('.results button');
  await enterResult();
  await until(() => evaluate('document.querySelector(".line h3")?.textContent === "Wall"'), 'only selected camera');
  assert.equal(await evaluate('document.querySelectorAll(".line h3").length'), 1);
  await findResult('LIGHT.LAMP');
  await visible('.results button');
  await enterResult();
  await until(() => evaluate('document.querySelector(".inspector h2")?.textContent === "Reading lamp"'), 'offline fixture result');
  await findResult('zone table');
  await visible('.results button');
  await enterResult();
  await visible('.plan-zone[aria-label="Table"][aria-pressed="true"]');
  await findResult('lamp');
  await visible('.results button');
  await evaluate('window.removeLamp()');
  await until(() => evaluate('!document.querySelector(".selectors option[value=lamp]")'), 'live removal during search');
  await enterResult();
  await visible('.banner[role=alert]');
  assert.match(await evaluate('document.querySelector(".banner").textContent'), /item changed/);
  await click('[aria-label="Dismiss"]');
  console.log('Property search, focused results, offline fixture and stale selection checks passed.');
  const mode = () => evaluate('document.querySelector("header .pill")?.textContent');
  assert.equal(await mode(),'active');
  await click('.preflight .ghost');
  await click('dialog [type="submit"]');
  await visible('dialog [role=alert]');
  assert.match(await evaluate('document.querySelector("dialog [role=alert]").textContent'),/not confirmed/);
  assert.equal(await mode(),'active');
  await click('dialog [type="submit"]');
  await until(() => evaluate('document.querySelector("dialog [role=alert]")?.textContent.includes("configuration 9")'), 'explicit pause review');
  assert.equal(await evaluate('document.querySelector("dialog .fields small")?.textContent'), 'Reviewing local configuration 9');
  assert.equal(await mode(),'active');
  await click('dialog [type="submit"]');
  await visible('.banner[role=status]');
  assert.match(await evaluate('document.querySelector(".banner").textContent'), /confirmed Shadow at configuration 10/);
  assert.equal(await mode(),'Local Shadow');
  assert.equal(await evaluate('document.querySelector("dialog,[role=alert],.preflight button,.inspector .controls")'),null);
  await screenshot('local-pause',1152,736);
  await click('[aria-label="Refresh room"]');
  await visible('.banner[role=alert]');
  assert.equal(await mode(),'Local Shadow');
  await click('[aria-label="Dismiss"]');
  await evaluate('window.syncPause(false)');
  await visible('[title="Event stream · live"]');
  assert.equal(await mode(),'Local Shadow');
  assert.match(await evaluate('document.querySelector(".inspector").textContent'), /Last known state/);
  assert.match(await evaluate('document.querySelector(".history summary").textContent'), /Local Shadow/);
  await evaluate('window.syncPause(true)');
  await visible('.preflight button');
  assert.equal(await mode(),'shadow');
  assert.equal(await evaluate('document.querySelector(".banner")'),null);
  console.log('Rejected pause, offline retry, failed refresh, stale stream and subsequent Shadow receipt passed.');
}

async function workspace(probes) {
  await mountRoomProbe(probes);
  await probes.evaluate('window.openOfflineRoom()');
  await probes.visible('[data-action="select"]');
  await require('./workspace.cjs')(probes);
}
