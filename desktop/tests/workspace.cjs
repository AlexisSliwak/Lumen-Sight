'use strict';
const assert = require('node:assert/strict');
const {join} = require('node:path');
const {dialog} = require('electron');

// Exercise production IPC with in-memory provider replies and no external service.
async function railway({evaluate, until}) {
  const original = globalThis.fetch;
  const confirm = dialog.showMessageBox;
  const wait = Promise.withResolvers();
  let connecting = false;
  let failInspection = false;
  let changes = 0;
  const list = () => evaluate("window.lumen.inspect('railway')");
  const connect = () => evaluate("window.lumen.connectRailway('fixture-token').then(()=>'connected', e=>e.message)");
  try {
    dialog.showMessageBox = async () => ({response: 1});
    globalThis.fetch = async (_url, options) => {
      if (!connecting) { connecting = true; await wait.promise; }
      if (failInspection) throw new TypeError('fetch failed');
      const {query} = JSON.parse(options.body);
      if (query.includes('deploymentRestart')) {
        changes++;
        if (changes === 1) failInspection = true;
        if (changes === 2) throw new TypeError('fetch failed');
        return Response.json({data: {deploymentRestart: true}});
      }
      return Response.json({data: query.includes('projectToken')
        ? {projectToken: {projectId: 'project', environmentId: 'stage'}}
        : {environment: {id: 'stage', name: 'Stage', serviceInstances: {edges: [{node: {
          id: 'api', serviceName: 'API', latestDeployment: {id: 'release', status: 'SUCCESS'},
        }}]}}}});
    };
    const pending = connect();
    await until(() => connecting, 'Railway inspection');
    await evaluate('window.lumen.forgetRailway()');
    wait.resolve();
    assert.match(await pending, /session.*ended/i);
    assert.equal((await list()).connected, false);
    assert.equal(await connect(), 'connected');
    assert.equal((await list()).connected, true);
    const restart = () => evaluate(`window.lumen.operate('railway', 'project/stage', 'api', 'release', 'restart')
      .then(()=>'success', e=>e.message)`);
    assert.match(await restart(), /accepted.*refresh/i);
    failInspection = false;
    assert.match(await restart(), /refresh/i);
    assert.equal(changes, 1, 'another restart is blocked until the operator inspects the service');
    assert.equal((await list()).connected, true);
    assert.match(await restart(), /could not be confirmed.*refresh/i);
    assert.match(await restart(), /refresh/i);
    assert.equal(changes, 2);
    await list();
    assert.equal(await restart(), 'success');
    assert.equal(changes, 3);
  } finally {
    wait.resolve();
    await evaluate('window.lumen.forgetRailway()');
    globalThis.fetch = original;
    dialog.showMessageBox = confirm;
  }
}

function installProbe() {
  const log = [];
  const homes = {key: 'homes', label: 'Properties'};
  const lights = {key: 'lights', label: 'Lights'};
  const overview = {key: 'overview', label: 'Overview'};
  const edge = {key: 'edge', label: 'Controller'};
  const phones = {key: 'phones', label: 'Paired phones'};
  const initial = {version: '0.9.0', connection: 'stopped'};
  const login = {key: 'login', label: 'Sign in', fields: [{key: 'password', label: 'Password', kind: 'secret'}]};
  const signed = {title: 'Signed in', signedIn: true, endpoint: 'https://studio.invalid',
    navigation: [homes], actions: [homes], home: '', homeName: ''};
  const local = {provider: 'local', components: [], connected: true};
  const remote = {provider: 'railway', components: [], connected: false};
  const linked = {provider: 'railway', name: 'Stage', connected: true, identity: 'project/stage',
    components: [{id: 'api', name: 'API', status: 'SUCCESS', revision: 'release', operations: ['restart']}]};
  const service = Promise.withResolvers();
  let connected = false;
  let reads = 0;
  let room;
  let report;
  window.trial = {
    log, service, disconnect: () => report({type: 'access-lost', home: room.page.home,
      page: {...signed, title: 'Property unavailable', description: 'Your access was removed.'}}),
    change: () => report({type: 'snapshot', home: room.page.home, localPause: null,
      snapshot: {...room.snapshot, configRevision: 8, eventSequence: 11}}),
  };
  window.workspaceProbe = {
    ...window.roomProbe,
    watch(listener) { report = listener; return () => {}; },
    async request({key, fields}) {
      log.push(key);
      if (key === 'start') return {...initial, page: {...signed, signedIn: false, actions: [login], navigation: []}};
      if (key === 'account') return {...initial, page: {...signed, title: 'Account', signedIn: false,
        actions: [login, {key: 'device', label: 'Use browser'}], navigation: []}};
      if (key === 'device') return {...initial, page: {...signed, title: 'Approve this computer', signedIn: false,
        description: 'Enter EXAMPLE-CODE at https://studio.invalid/device', navigation: [],
        actions: [{key: 'deviceComplete', label: 'Finish sign-in'}]}};
      if (key === 'deviceComplete') return {...initial, page: {...signed, failed: true, signedIn: false,
        description: 'Still waiting for approval.', retry: {key: 'deviceComplete', label: 'Try again'}}};
      if (key === 'login') return {...initial, page: signed};
      if (key === 'homes') {
        if (!reads++) return {...initial, page: {...signed, title: 'Action needs attention', failed: true,
          description: 'Could not load properties.', retry: {...homes, label: 'Try again'}}};
        return {...initial, page: {...signed, title: 'Properties', actions: [{key: 'select', label: 'Open property'}]}};
      }
      if (key === 'select') {
        room = await window.roomProbe.request({key});
        room.page.navigation = [homes, overview, {key:'live',label:'Live status'}, lights, {key:'cameras', label:'Cameras'}, edge];
        return room;
      }
      if (key === 'live') return {...room, page:{...room.page, title:'Live status',
        actions:[{key:'exportSnapshot',label:'Save status JSON',confirm:'Save readings?'}]}};
      if (key === 'cameras') return {...room, page: {...room.page, title: 'Cameras', revision: 7,
        actions: [{key:'connect', label:'Bind authored camera', fields:[{key:'camera', label:'Authored camera ID'}]}]}};
      if (key === 'connect') {
        if (fields.reviewedRevision !== '7') throw new Error('Camera binding review revision missing.');
        return {...room, page:{...room.page, title:'Camera bound', actions:[]}};
      }
      if (key === 'edge') return {...room, page: {...room.page, title: 'Property edge', actions: [phones]}};
      if (key === 'phones') return {...room, page: {...room.page, title: 'Paired phones',
        description: 'To retire a phone, revoke every active session with its device fingerprint.',
        actions: [edge], rows: [{title: 'Active · Phone 123456789abc',
          detail: 'Device fingerprint ' + '123456789abcdef0'.repeat(4),
          actions: [{key: 'revokePhone', target: 'phone-a', label: 'Revoke access', confirm: 'Revoke 123456789abc?'}]}]}};
      if (key === 'revokePhone') return {...room, page: {...room.page, title: 'Phone access revoked', actions: [phones]}};
      if (key === 'lights' && log.filter(call => call === key).length === 2) {
        return {...room, page: {...room.page, failed: true, description: 'Could not refresh lights.',
          retry: {...lights, label: 'Try again'}}};
      }
      if (key === 'lights') return {...room, page: {...room.page, title: 'Lights',
        rows: [{title: 'Desk lamp', actions: [{key: 'fixture', label: 'Manage', target: 'lamp'}]}]}};
      if (key === 'fixture') return {...room, page: {...room.page, title: 'Desk lamp',
        actions: [{key: 'off', label: 'Force off', target: 'lamp', confirm: 'Force off for Desk lamp?'}]}};
      if (key === 'off') {
        if (fields.reviewedRevision !== '7') throw new Error('Review revision missing.');
        return {...room, page: {...room.page, title: 'Desk lamp', description: 'Reported on · Desired off', actions: [lights]}};
      }
      if (key === 'overview') {
        if (log.filter(call => call === key).length === 1) throw new Error('Connection interrupted.');
        return room;
      }
      throw new Error('Unexpected workspace action.');
    },
    async inspect(provider) { return provider === 'local' ? local : connected ? linked : remote; },
    async connectRailway(token) {
      if (token !== 'correct') throw new Error('Check the project token.');
      connected = true;
      return linked;
    },
    async operate() { log.push('operate'); await service.promise; throw new Error('Restart accepted. Refresh to confirm.'); },
  };
}

module.exports = async function workspace(probes) {
  const {evaluate, until, visible, click, screenshot} = probes;
  await railway(probes);
  await evaluate('window.dispatchEvent(new PageTransitionEvent("pagehide"))');
  await evaluate('(' + installProbe.toString() + ')()');
  const {outputFiles} = require('esbuild').buildSync({
    entryPoints: [join(__dirname, '../src/renderer.tsx')], bundle: true, platform: 'browser', write: false,
    format: 'iife', jsx: 'automatic', minify: true, loader: {'.css': 'empty'}, define: {'window.lumen': 'window.workspaceProbe'},
  });
  await evaluate(outputFiles[0].text);
  const nav = label => click(`nav [aria-label="${label}"]`);
  const action = key => click(`[data-action="${key}"]`);
  const count = key => evaluate(`window.trial.log.filter(k=>k===${JSON.stringify(key)}).length`);
  const text = () => evaluate('document.querySelector(".scroll").innerText');
  const submit = () => click('dialog [type=submit]');
  const reviewed = () => visible('dialog[aria-label="Force off"]');
  await visible('.login-row .plain');
  await nav('Account');
  await action('device');
  await action('deviceComplete');
  await visible('.banner [data-action=deviceComplete]');
  assert.match(await text(), /Still waiting for approval/);
  assert.match(await evaluate('document.querySelector(".sensitive").textContent'), /EXAMPLE-CODE/);
  await click('.banner [data-action=deviceComplete]');
  await until(async () => await count('deviceComplete') === 2, 'retry the original browser request');
  assert.equal(await count('device'), 1);
  assert.equal(await count('homes'), 0);
  await nav('Workspace');
  await click('.login-row .plain');
  await visible('dialog form');
  await evaluate('document.querySelector("dialog [name=password]").value="fixture"');
  await submit();
  await visible('.scroll[aria-busy=false]');
  assert.equal(await evaluate('!!document.querySelector("dialog, [name=password]")'), false);
  assert.match(await text(), /Signed in/);
  assert.match(await text(), /Could not load properties/);
  await action('homes');
  await action('select');
  await visible('.room');
  assert.equal(await count('login'), 1);
  assert.equal(await count('homes'), 2);
  await nav('Live status');
  await visible('.live-status table');
  assert.match(await text(), /Last known · reconnecting/);
  assert.match(await text(), /Reading lamp/);
  assert.match(await text(), /Pendant/);
  await click('.live-status [aria-pressed=false]');
  await visible('.live-status [aria-pressed=true]');
  assert.doesNotMatch(await text(), /Pendant/);
  assert.match(await text(), /Reading lamp/);
  assert.equal(await count('live'), 1, 'filtering reuses the existing stream');
  await action('exportSnapshot');
  await visible('dialog[aria-label="Save status JSON"]');
  await evaluate('document.querySelector("dialog").dispatchEvent(new Event("cancel"))');
  await until(async () => !await evaluate('!!document.querySelector("dialog")'), 'cancel export');
  assert.equal(await count('exportSnapshot'), 0);
  await nav('Cameras');
  await action('connect');
  await visible('dialog form');
  assert.match(await evaluate('document.querySelector("dialog").innerText'), /Reviewing configuration 7/);
  await evaluate('document.querySelector("dialog [name=camera]").value="hall"');
  await submit();
  await until(async () => (await text()).includes('Camera bound'), 'reviewed camera bind');
  assert.equal(await count('connect'), 1);
  await nav('Controller');
  await action('phones');
  await visible('[data-action=revokePhone].danger');
  await screenshot('paired-phones', 800, 560);
  await action('revokePhone');
  await click('dialog .ghost');
  assert.equal(await count('revokePhone'), 0);
  await action('revokePhone');
  await submit();
  await until(async () => (await text()).includes('Phone access revoked'), 'phone revocation receipt');
  await nav('Lights');
  await visible('[data-action=fixture]');
  await nav('Lights');
  await visible('.banner [data-action=lights]');
  assert.match(await text(), /Desk lamp/);
  await click('.banner [data-action=lights]');
  await action('fixture');
  await action('off');
  await reviewed();
  await submit();
  await visible('.banner[role=alert]');
  assert.match(await text(), /accepted/i);
  assert.match(await text(), /Reported on · Desired off/);
  assert.equal(await evaluate('document.querySelector("dialog")'), null);
  await screenshot('control-accepted', 800, 560);
  await click('.banner [data-action=overview]');
  await visible('.room');
  assert.equal(await count('off'), 1);
  await nav('Lights');
  await action('fixture');
  await action('off');
  await reviewed();
  await evaluate('window.trial.change()');
  await submit();
  await visible('dialog [role=alert]');
  assert.match(await evaluate('document.querySelector("dialog").innerText'), /Configuration changed/);
  assert.equal(await count('off'), 1);
  await evaluate('window.trial.disconnect()');
  await until(async () => (await text()).includes('Property unavailable'), 'access loss');
  assert.equal(await evaluate('document.querySelector("dialog, .room, [data-action=off]")'), null);
  await nav('Services');
  await click('.tabs button:nth-child(2):enabled');
  const token = '.link-form [name=token]';
  async function connect(value) {
    await visible('.link-form button:enabled');
    await evaluate(`document.querySelector('${token}').value=${JSON.stringify(value)}`);
    await click('.link-form button');
  }
  await connect('typo');
  await visible('.notice[role=alert]');
  assert.equal(await evaluate(`document.querySelector('${token}').value`), 'typo');
  await connect('correct');
  await visible('.service button');
  assert.equal(await evaluate(`document.querySelector('${token}')`), null);
  await click('.service button');
  await visible('.working');
  await nav('Properties');
  await visible('[data-action=select]');
  await nav('Services');
  await visible('.working');
  assert.match(await text(), /Restart/);
  await evaluate('window.trial.service.resolve()');
  await visible('.notice[role=alert]');
  assert.match(await text(), /Restart accepted/);
  assert.match(await text(), /Last known/);
  assert.equal(await evaluate('document.querySelector(".service button:enabled")'), null);
  await screenshot('service-refresh', 800, 560);
  await click('.content > .row button');
  await visible('.service button:enabled');
  assert.equal(await count('operate'), 1);
  console.log('Workspace sign-in, safe retries, revocation, configuration review and service recovery passed.');
};
