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
    connection(state) {
      room.connection = state;
      report({type:'state', home:room.page.home, state});
    },
    update(edit) {
      const snapshot = structuredClone(room.snapshot);
      edit(snapshot);
      snapshot.eventSequence++;
      Object.assign(snapshot.home, {eventSequence:snapshot.eventSequence, worldRevision:snapshot.worldRevision});
      room.snapshot = snapshot;
      report({type:'snapshot', home:room.page.home, localPause:null, snapshot});
    },
    lamp: reportedState => {
      room.snapshot = {...room.snapshot, eventSequence: room.snapshot.eventSequence + 1,
        lights: room.snapshot.lights.map(light => light.id === 'lamp' ? {...light, reportedState} : light)};
      report({type: 'snapshot', home: room.page.home, localPause:null, snapshot:room.snapshot});
    },
    change: () => report({type: 'snapshot', home: room.page.home, localPause: null,
      snapshot: {...room.snapshot, configRevision: 8, eventSequence: room.snapshot.eventSequence + 1}}),
  };
  window.workspaceProbe = {
    ...window.roomProbe,
    watch(listener) { report = listener; return () => {}; },
    async readiness(home, local) {
      return {...await window.roomProbe.readiness(home, local), homeId:home, worldRevision:room.snapshot.worldRevision};
    },
    async plan(home) {
      return {...await window.roomProbe.plan(home), homeId:home, worldRevision:room.snapshot.worldRevision};
    },
    async sight(home) {
      return {...await window.roomProbe.sight(home), worldRevision:room.snapshot.worldRevision};
    },
    async pause(home, revision, edge) {
      window.trial.pause = {home, revision, edge};
      room.localPause = revision + 1;
      return {snapshot:room.snapshot, localPause:room.localPause};
    },
    async frame(home, camera) {
      if (home !== room.page.home || camera !== 'C1') throw new Error('Unexpected still request.');
      const size = window.trial.frame ? 640 * 640 * 3 : 3;
      window.trial.frame = new Uint8Array(size).fill(37);
      return window.trial.frame;
    },
    async request({key, fields, target}) {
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
        return {...initial, page: {...signed, title: 'Properties', actions: [
          {key: 'select', label: 'Open property'}, {key: 'select', label: 'Open annex', target: 'annex'},
        ]}};
      }
      if (key === 'select') {
        room = await window.roomProbe.request({key});
        if (target === 'annex') {
          // Same fixture and zone IDs, different property.
          const {page, snapshot} = room;
          page.home = snapshot.homeId = snapshot.home.id = target;
          page.homeName = snapshot.home.name = 'Annex';
          snapshot.lights.reverse();
          for (const item of [snapshot.edge, ...snapshot.lights, ...snapshot.zones, ...snapshot.cameras, ...snapshot.occupancy]) {
            item.homeId = target;
          }
        }
        room.page.navigation = [homes, overview, {key:'live',label:'Live status'}, lights, {key:'cameras', label:'Cameras'},
          {key:'occupancy', label:'Occupancy'}, edge];
        return room;
      }
      if (key === 'live') return {...room, page:{...room.page, title:'Live status',
        actions:[{key:'exportSnapshot',label:'Save status JSON',confirm:'Save readings?'}]}};
      if (key === 'occupancy') return {...room, page:{...room.page, title:'Occupancy', role:room.snapshot.home.role,
        rows:room.snapshot.occupancy.map(s => ({id:s.sectionId, title:s.name, detail:s.count + ' people', actions:[
          {key:'clear', label:'Clear count', target:s.sectionId, confirm:'Clear the count of ' + s.count + '?',
            countReview:{worldRevision:room.snapshot.worldRevision, count:s.count}},
        ]}))}};
      if (key === 'clear' || key === 'active') {
        window.trial[key] = {target, fields};
        return {...room, page:{...room.page, title:key === 'clear' ? 'Occupancy correction' : 'Request accepted'}};
      }
      if (key === 'cameras') return {...room, page: {...room.page, title: 'Cameras', revision: 7,
        rows: [{id:'C1', title:'Wall', actions:[{key:'calibrate', label:'Calibrate', target:'C1', fields:[
          {key:'points', label:'Measured points', kind:'multiline'}, {key:'floor', label:'Floor height (m)'},
          {key:'forward', label:'Camera forward (X, Y, Z)'}, {key:'policy', label:'Visibility', kind:'choice',
            choices:['reachable', 'in_view']},
        ]}]}],
        actions: [{key:'connect', label:'Bind authored camera', fields:[{key:'camera', label:'Authored camera ID'}]}]}};
      if (key === 'calibrate') {
        if (fields.reviewedRevision !== '7' || target !== 'C1') throw new Error('Wrong calibration target.');
        return {...room, page:{...room.page, title:'Calibration queued', actions:[]}};
      }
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
      if (key === 'lights' && window.trial.failRefresh) {
        window.trial.failRefresh = false;
        return {...room, page: {...room.page, failed: true, description: 'Could not refresh lights.',
          retry: {...lights, label: 'Try again'}}};
      }
      if (key === 'lights') return {...room, page: {...room.page, title: 'Lights', rows: [
        {id:'lamp', title:'Desk lamp', overrideMode:'external_override', actions: [{key:'fixture', label:'Manage', target:'lamp'}]},
        {id:'pendant', title:'Table fixture', overrideMode:'auto', detail:'Reported on'},
      ].filter(row => row.id !== window.trial.removed)}};
      if (key === 'fixture') return {...room, page: {...room.page, title: 'Desk lamp',
        actions: [{key: 'off', label: 'Force off', target: 'lamp', confirm: 'Force off for Desk lamp?'},
          {key:'assign', label:'Assign zones', target:'lamp', confirm:'In Auto, Desk lamp responds when any selected zone is active.',
            fields:[...['west', 'center', 'east'].map(id => ({key:'zone/' + id, label:'Office · ' + id,
              kind:'toggle', initial:id === 'west' ? 'Yes' : 'No'})),
              {key:'managed', label:'Enable management', kind:'choice', choices:['No','Yes'], initial:'Yes'}]}]}};
      if (key === 'assign') {
        window.trial.assignments = {target, fields};
        return {...room, page:{...room.page, title:'Desk lamp', actions:[lights]}};
      }
      if (key === 'off') {
        if (fields.reviewedRevision !== '7') throw new Error('Review revision missing.');
        window.trial.control = target;
        if (window.trial.rejectControl) throw new Error('Control declined.');
        return {...room, page: {...room.page, title: 'Desk lamp', description: 'Reported on · Desired off', actions: [lights]}};
      }
      if (key === 'overview') {
        if (window.trial.pendingOverview) await window.trial.pendingOverview.promise;
        if (window.trial.offline) return {...room, page:{...room.page, failed:true, description:'Coordinator unavailable',
          retry:{...overview, label:'Try again'}}};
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
  const currentSection = async label => {
    const active = await evaluate(`[...document.querySelectorAll("nav [aria-current]")].map(item => item.getAttribute("aria-label"))`);
    assert.deepEqual(active, [label]);
    assert.equal(await evaluate('document.querySelector(".workspace .crumb").innerText.trim()'), label);
    const duplicate = await evaluate(`[...document.querySelectorAll(".workspace [data-action]")].some(
      button => button.innerText.trim() === ${JSON.stringify(label)})`);
    assert.equal(duplicate, false, 'the section link is already in the breadcrumb');
  };
  const action = key => click(`[data-action="${key}"]`);
  const count = key => evaluate(`window.trial.log.filter(k=>k===${JSON.stringify(key)}).length`);
  const text = () => evaluate('document.querySelector(".scroll").innerText');
  const submit = () => click('dialog [type=submit]');
  const reviewed = () => visible('dialog[aria-label="Force off"]');
  const write = async (selector, value) => {
    await visible(selector);
    await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', {bubbles:true}));
    })()`);
  };
  const find = () => evaluate('window.dispatchEvent(new KeyboardEvent("keydown", {key:"f", ctrlKey:true}))');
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
  await find();
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Filter readings');
  const readings = '.live-status input[type=search]';
  await write(readings, '  LIGHT.LAMP    mismatch');
  await until(async () => (await text()).includes('1 of 2'), 'combined reading filters');
  await evaluate('window.trial.lamp("on")');
  await until(async () => (await text()).includes('No readings match'), 'resolved mismatch leaves the filtered results');
  await evaluate('window.trial.lamp("off")');
  await visible('.live-status tbody button');
  assert.equal(await count('live'), 1);
  await screenshot('live-filters', 800, 560);
  await click('.live-status tbody button');
  await visible('[data-action=fixture]');
  assert.doesNotMatch(await text(), /Table fixture/);
  await evaluate('window.trial.removed = "lamp"');
  await click('[aria-label="Refresh Lights"]');
  await until(async () => (await text()).includes('no longer listed'), 'refresh keeps a removed target focused');
  assert.doesNotMatch(await text(), /Table fixture/);
  await evaluate('window.trial.removed = ""');
  await action('live');
  await visible('.live-status [aria-pressed=true]');
  assert.equal(await evaluate(`document.querySelector('${readings}').value`), '  LIGHT.LAMP    mismatch');
  await write(readings, 'pendant');
  await until(async () => (await text()).includes('No readings match'), 'issue-only empty search');
  assert.equal(await count('live'), 2, 'typing never fetches another snapshot');
  await action('exportSnapshot');
  await visible('dialog[aria-label="Save status JSON"]');
  assert.match(await evaluate('document.querySelector("dialog").innerText'), /includes all readings/);
  await evaluate('document.querySelector("dialog").dispatchEvent(new Event("cancel"))');
  await until(async () => !await evaluate('!!document.querySelector("dialog")'), 'cancel export');
  assert.equal(await count('exportSnapshot'), 0);
  await click('.live-status .plain');
  await visible('.live-status [aria-pressed=false]');
  await write(readings, 'Table zone');
  await until(async () => (await text()).includes('Zones') && !(await text()).includes('Pendant'), 'zone search');
  await click('.live-status tbody button');
  await visible('.plan-zone[aria-label="Table"][aria-pressed="true"]');
  await click('button.connection');
  await visible(readings);
  assert.equal(await evaluate(`document.querySelector('${readings}').value`), 'Table zone');
  await nav('Properties');
  await action('select');
  await nav('Live status');
  await visible(readings);
  assert.equal(await evaluate(`document.querySelector('${readings}').value`), '', 'leaving a property discards its search');
  await nav('Cameras');
  await action('calibrate');
  const still = '.alignment-image button:first-child';
  await click(still);
  await until(() => evaluate('document.querySelector(".alignment-image").innerText.includes("incomplete")'), 'invalid still');
  assert.equal(await evaluate('window.trial.frame.every(byte => !byte)'), true);
  await click(still);
  await until(() => evaluate('document.querySelector(".alignment-image").innerText.includes("New still")'), 'still retry');
  await evaluate(`(() => {
    const canvas = document.querySelector('.sensor-frame canvas');
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:box.left+box.width/2,clientY:box.top+box.height/2}));
  })()`);
  await until(() => evaluate('document.querySelector("#marker-feedback").innerText.includes("Marker 1")'), 'unfinished marker row');
  assert.equal(await evaluate('document.activeElement.name'), 'points');
  await click('.alignment-image .plain');
  const ground = '0 0 0 0\n640 0 1 0\n0 640 0 1\n640 640 1 1 2';
  await write('dialog [name=points]', '  \n ' + ground + '\n110 125 NaN 1 3\n');
  await click('.marker-entry button');
  assert.equal(await evaluate('document.activeElement.value.slice(document.activeElement.selectionStart, document.activeElement.selectionEnd)'),
    '110 125 NaN 1 3', 'editing a bad marker selects its pasted row without changing the other rows');
  await write('dialog [name=floor]', '2');
  await write('dialog [name=forward]', '1 0 0');
  await write('dialog [name=points]', ground + '\n20 20 0 0 3');
  await until(() => evaluate('document.querySelector("#marker-feedback").innerText.includes("4 floor · 1 raised")'), 'height-aware markers');
  await submit();
  assert.equal(await count('calibrate'), 0);
  await write('dialog [name=points]', ground + '\n110 125 0 0 3\n334 241 0 1 4\n478 296 1 1 5');
  await until(() => evaluate('document.querySelector("dialog form").checkValidity()'), 'complete calibration');
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.sensor-frame svg text')).every(label => {
    const box = label.getBBox();
    return box.x >= 0 && box.y >= 0 && box.x + box.width <= 640 && box.y + box.height <= 640;
  })`), true, 'marker labels at image corners remain readable');
  await screenshot('calibration-review', 1152, 768);
  await submit();
  await until(async () => (await text()).includes('Calibration queued'), 'reviewed camera calibration');
  assert.equal(await count('calibrate'), 1);
  await currentSection('Cameras');
  await click('.workspace .crumb');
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
  await currentSection('Controller');
  await screenshot('paired-phones', 800, 560);
  await action('revokePhone');
  await click('dialog .ghost');
  assert.equal(await count('revokePhone'), 0);
  await action('revokePhone');
  await submit();
  await until(async () => (await text()).includes('Phone access revoked'), 'phone revocation receipt');
  await currentSection('Controller');
  await click('.workspace .crumb');
  await visible('[data-action=phones]');
  await nav('Lights');
  await visible('[data-action=fixture]');
  await write('[aria-label="Filter list"]', 'PENDANT table');
  await until(async () => !(await text()).includes('Desk lamp'), 'search small inventory by ID and title');
  assert.match(await text(), /Table fixture/);
  await click('.workspace [aria-pressed=false]');
  await until(async () => (await text()).includes('No matching items'), 'override and text filters combine');
  await click('[aria-label="Clear search"]');
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Filter list');
  await visible('[data-action=fixture]');
  assert.doesNotMatch(await text(), /Table fixture/);
  await click('.workspace [aria-pressed=true]');
  assert.match(await text(), /Table fixture/);
  await evaluate('window.trial.failRefresh = true');
  await nav('Lights');
  await visible('.banner [data-action=lights]');
  assert.match(await text(), /Desk lamp/);
  await click('.banner [data-action=lights]');
  await action('fixture');
  await visible('[data-action=off]');
  await currentSection('Lights');
  await action('off');
  await reviewed();
  await submit();
  await visible('.banner[role=alert]');
  assert.match(await text(), /accepted/i);
  assert.match(await text(), /Reported on · Desired off/);
  await currentSection('Lights');
  assert.equal(await evaluate('document.querySelector("dialog")'), null);
  await screenshot('control-accepted', 800, 560);
  await click('.banner [data-action=overview]');
  await visible('.room');
  assert.equal(await count('off'), 1);
  assert.equal(await evaluate('document.querySelector(".inspector h2").textContent'), 'Reading lamp',
    'retrying the follow-up read keeps the fixture controlled through Lights');
  await nav('Lights');
  await action('fixture');
  await action('assign');
  await visible('.zone-options');
  const selectedOnly = 'dialog [aria-pressed]';
  await click(selectedOnly);
  assert.equal(await evaluate('document.querySelectorAll(".zone-options input").length'), 1);
  await click('.zone-options input');
  await until(() => evaluate('!document.querySelector("dialog form").checkValidity()'), 'management requires linked zones');
  await submit();
  assert.equal(await count('assign'), 0);
  await click(selectedOnly);
  await click('.zone-options input');
  await find();
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Filter zones');
  await write('[aria-label="Filter zones"]', 'EAST office');
  await until(() => evaluate('document.querySelector("dialog").innerText.includes("1 hidden by filter")'), 'hidden linked zone');
  assert.equal(await evaluate(`document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown',{key:'Enter', bubbles:true, cancelable:true}))`), false, 'search Enter cannot submit an assignment');
  await click('.zone-options input');
  await until(() => evaluate('document.querySelector("dialog").innerText.includes("2 of 3 selected")'), 'linked assignment summary');
  await screenshot('assignment-review', 840, 620);
  await submit();
  await visible('.room');
  assert.deepEqual(await evaluate('window.trial.assignments'), {
    target:'lamp', fields:{'zone/west':'Yes','zone/east':'Yes',managed:'Yes',reviewedRevision:'7'},
  }, 'only explicit selections are sent, including checked zones outside the filter');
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
  await nav('Properties');
  await action('select');
  await visible('.room');
  const update = changes => evaluate('window.trial.update(room => {' + changes + '})');
  const cancel = () => click('dialog [aria-label="Close dialog"]');
  const inspected = () => evaluate(`[
    document.querySelector('.inspector h2').textContent,
    ...Array.from(document.querySelectorAll('.selectors select'), input => input.value)
  ]`);
  await update('room.lights[1].zoneIds = ["Desk"];');
  await nav('Live status');
  await write(readings, 'Table zone');
  await click('.live-status tbody [aria-label="Table"]');
  await visible('.plan-zone[aria-label="Table"][aria-pressed=true]');
  assert.deepEqual(await inspected(), ['Pendant', 'pendant', 'Table']);
  await evaluate(`(() => {
    const input = document.querySelector('.selectors select');
    input.value = 'lamp';
    input.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await visible('.plan-zone[aria-label="Desk"][aria-pressed=true]');
  assert.deepEqual(await inspected(), ['Reading lamp', 'lamp', 'Desk']);
  const forceOff = () => click('.inspector .controls .segmented button:last-child');
  await forceOff();
  await reviewed();
  assert.match(await evaluate('document.querySelector("dialog").innerText'), /Reading lamp/);
  await evaluate('window.trial.pendingOverview = Promise.withResolvers(); true');
  await submit();
  await visible('.workspace');
  assert.match(await text(), /Reported on · Desired off/);
  await evaluate('window.trial.pendingOverview.resolve(); delete window.trial.pendingOverview');
  await until(async () => (await text()).includes('Control request accepted'), 'accepted room control');
  await visible('.plan-zone[aria-pressed=true]');
  assert.equal(await evaluate('window.trial.control'), 'lamp');
  assert.deepEqual(await inspected(), ['Reading lamp', 'lamp', 'Desk'],
    'after the receipt, show the controlled fixture and clear the earlier zone link');
  await evaluate(`document.querySelector('.plan-zone[aria-label="Table"]').dispatchEvent(
    new MouseEvent('click', {bubbles:true}))`);
  await visible('.plan-zone[aria-label="Table"][aria-pressed=true]');
  await evaluate('window.trial.rejectControl = true');
  await forceOff();
  await submit();
  await visible('dialog [role=alert]');
  assert.match(await evaluate('document.querySelector("dialog [role=alert]").textContent'), /declined/);
  await cancel();
  assert.deepEqual(await inspected(), ['Pendant', 'pendant', 'Table'], 'a rejected control leaves the reviewed zone intact');
  await evaluate('window.trial.rejectControl = false');
  await nav('Properties');
  await click('.workspace [data-action=select]:last-child');
  await visible('.plan-zone[aria-pressed=true]');
  assert.equal(await evaluate('document.querySelector(".room h1").textContent'), 'Annex');
  assert.deepEqual(await inspected(), ['Reading lamp', 'lamp', 'Desk'], 'fixture and zone selection are scoped to one property');
  const activate = () => click('.preflight .primary:enabled');
  const stale = async key => {
    await submit();
    assert.equal(await count(key), 0, 'a stale ' + key + ' confirmation must never leave the renderer');
    await visible('dialog [role=alert]');
    assert.match(await evaluate('document.querySelector("dialog [role=alert]").textContent'), /review|refresh/i);
    await cancel();
  };
  await evaluate('window.trial.connection("live")');
  await update('room.lifecycle = room.home.lifecycle = room.home.appliedLifecycle = "shadow";');
  await activate();
  await update('room.worldRevision++;');
  await until(async () => (await text()).includes('World 4'), 'a new world during confirmation');
  await stale('active');
  await activate();
  await update('room.lights[0].connected = false;');
  await visible('.preflight .primary:enabled');
  await stale('active');
  await update('room.lights[0].connected = true;');
  await activate();
  await update('room.home.role = "manager";');
  await stale('active');
  await update('room.home.role = "owner";');
  await activate();
  await evaluate('window.trial.connection("reconnecting")');
  await stale('active');
  await evaluate('window.trial.connection("live")');
  await activate();
  await update('room.occupancy[0].count = 2;');
  await submit();
  await visible('.room');
  assert.deepEqual(await evaluate('window.trial.active'), {target:'', fields:{
    reviewedRevision:'7', reviewedWorldRevision:'4', reviewedEdgeId:'controller',
  }}, 'unrelated readings do not invalidate a fresh activation review');
  assert.equal(await count('active'), 1);
  await nav('Occupancy');
  await action('clear');
  await update('room.occupancy[0].count = 3;');
  await stale('clear');
  await action('clear');
  await stale('clear');
  await click('[aria-label="Refresh Occupancy"]');
  await action('clear');
  await update('room.worldRevision++;');
  await stale('clear');
  await click('[aria-label="Refresh Occupancy"]');
  await action('clear');
  await update('room.home.role = "viewer";');
  await stale('clear');
  await update('room.home.role = "owner";');
  await action('clear');
  await update('room.occupancy[0].sectionId = "other";');
  await stale('clear');
  await click('[aria-label="Refresh Occupancy"]');
  await action('clear');
  await submit();
  await until(async () => (await text()).includes('Occupancy correction'), 'a fresh count review');
  assert.equal(await count('clear'), 1);
  assert.deepEqual(await evaluate('window.trial.clear'), {target:'other', fields:{
    reviewedRevision:'7', reviewedWorldRevision:'5', reviewedCount:'3',
  }});
  await nav('Properties');
  await action('select');
  await visible('.room');
  await update('room.lights = []; room.zones = [];');
  await evaluate('window.trial.offline = true; window.trial.connection("reconnecting")');
  await click('button.connection');
  await visible('.live-status');
  assert.match(await text(), /Last known · reconnecting/);
  const reads = await count('overview');
  await nav('Overview');
  assert.equal(await count('overview'), reads, 'cached navigation must not wait for the coordinator');
  await visible('.room');
  assert.match(await text(), /Last known/);
  assert.equal(await evaluate('document.querySelector("header .pill").textContent'), 'active');
  await click('[aria-label="Refresh room"]');
  await visible('.banner[role=alert]');
  assert.match(await text(), /Coordinator unavailable/);
  assert.equal(await count('overview'), reads + 1, 'explicit refresh still contacts the coordinator');
  await click('.preflight .ghost:enabled');
  await visible('dialog[aria-label="Pause locally"]');
  await submit();
  await until(async () => (await text()).includes('confirmed Shadow at configuration 8'), 'bound local pause while offline');
  assert.deepEqual(await evaluate('window.trial.pause'), {home:'test-property', revision:7, edge:'controller'});
  assert.equal(await count('overview'), reads + 1);
  assert.equal(await evaluate('document.querySelector("header .pill").textContent'), 'Local Shadow');
  await click('button.connection');
  await visible('.live-status');
  await nav('Overview');
  await visible('.room');
  assert.equal(await count('overview'), reads + 1);
  assert.equal(await evaluate('document.querySelector("header .pill").textContent'), 'Local Shadow');
  assert.match(await text(), /Waiting for the coordinator to sync/);
  await evaluate('window.trial.disconnect()');
  await until(async () => (await text()).includes('Property unavailable'), 'dismiss the retained room on access loss');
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
