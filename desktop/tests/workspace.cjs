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
      if (key === 'start' || key === 'account') return {...initial, page: {...signed, title: 'Account', signedIn: false,
        actions: [login, {key: 'device', label: 'Use browser'}], navigation: []}};
      if (key === 'device' && window.trial.localLogin) return {...initial, page: {...signed, signedIn: false,
        title: 'Sign in on this computer', description:'Use your email and authenticator.', actions:[login], navigation:[]}};
      if (key === 'device') return {...initial, page: {...signed, title: 'Approve this computer', signedIn: false,
        description: 'Enter EXAMPLE-CODE at https://studio.invalid/device', navigation: [],
        actions: [{key: 'deviceComplete', label: 'Finish sign-in'}]}};
      if (key === 'deviceComplete') return {...initial, page: {...signed, failed: true, signedIn: false,
        description: 'Still waiting for approval.', retry: {key: 'deviceComplete', label: 'Try again'}}};
      if (key === 'login') return {...initial, page: signed};
      if (key === 'homes' && window.trial.cold) return {...initial, page:{...signed,
        title:'Coordinator unavailable', localOnly:true, rows:[{title:'Reading room',detail:'north',
          actions:[{key:'reviewLocalPause',label:'Review local pause',target:'review-opaque'}]}]}};
      if (key === 'reviewLocalPause' && target === 'review-opaque') return {...initial, page:{...signed,
        title:'Review local pause',localOnly:true,description:'Reading room (north) · Controller writer-1 · Configuration 8',
        actions:[{key:'confirmLocalPause',label:'Pause locally',target:'pending-opaque',
          confirm:'Pause automation in Reading room (north)? Lights may stay on.'}, homes]}};
      if (key === 'confirmLocalPause' && target === 'pending-opaque') return {...initial, page:{...signed,
        title:'Local pause',localOnly:true,description:'Local pause confirmed. Shadow · Configuration 9'}};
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
          {key:'reconcile', label:'Correct count', target:s.sectionId, confirm:s.name + ' · Current count ' + s.count,
            fields:[{key:'count', label:'People in this section', initial:String(s.count)}], submit:'Queue correction',
            countReview:{worldRevision:room.snapshot.worldRevision, count:s.count}},
        ]}))}};
      if (key === 'clear' || key === 'reconcile' || key === 'active') {
        window.trial[key] = {target, fields};
        return {...room, page:{...room.page, title:key === 'active' ? 'Request accepted' : 'Occupancy correction',
          ...(key === 'reconcile' && {description:'Queued for the controller', capturedSequence: room.snapshot.eventSequence,
            correction:{correctionId:'a'.repeat(43), sectionId:target, requestedCount:Number(fields.count), label:'Room',
              cleanupWarning:'Unlock local storage to clear the retry key.'}}),
          actions:key === 'active' ? [] : [{key:'occupancy', label:'Refresh occupancy'}]}};
      }
      if (key === 'cameras') return {...room, page: {...room.page, title: 'Cameras', role:room.snapshot.home.role, revision: 7,
        rows: [{id:'C1', title:'Wall', actions:[{key:'calibrate', label:'Calibrate', target:'C1', fields:[
          {key:'points', label:'Measured points', kind:'multiline'}, {key:'floor', label:'Floor height (m)'},
          {key:'forward', label:'Camera forward (X, Y, Z)'}, {key:'policy', label:'Visibility', kind:'choice',
            choices:['reachable', 'in_view']},
        ]}]}],
        actions: [{key:'connect', label:'Bind authored camera', fields:[{key:'camera', label:'Authored camera ID'}]}]}};
      if (key === 'calibrate') {
        if (fields.reviewedRevision !== '7' || target !== 'C1') throw new Error('Wrong calibration target.');
        window.trial.calibration = fields;
        return {...room, page:{...room.page, title:'Calibration queued', actions:[]}};
      }
      if (key === 'connect') {
        if (fields.reviewedRevision !== '7') throw new Error('Camera binding review revision missing.');
        return {...room, page:{...room.page, title:'Camera bound', actions:[]}};
      }
      if (key === 'edge') return {...room, page: {...room.page, title: 'Property edge', actions: [phones,
        {key:'pair',label:'Generate edge code'}, {key:'phone',label:'Pair a phone'}]}};
      if (key === 'pair' || key === 'phone') return {...room, page: {...room.page, role:'owner', title:'One-time pairing code',
        description:'ONE-TIME-CODE\nExpires soon', pairingFor:key === 'pair' ? 'controller' : 'phone',
        expiresAtMs:Date.now() + (key === 'pair' ? 2500 : 0), actions:[edge]}};
      if (key === 'phones') return {...room, page: {...room.page, title: 'Paired phones',
        description: 'To retire a phone, revoke every active session with its device fingerprint.',
        actions: [edge], rows: [{title: 'Active · Phone 123456789abc',
          detail: 'Device fingerprint ' + '123456789abcdef0'.repeat(4),
          actions: [{key: 'revokePhone', target: 'phone-a', label: 'Revoke access', confirm: 'Revoke 123456789abc?'}]},
          {title:'Expired · Phone 123456789abc', detail:'A previous grant for the same phone'}]}};
      if (key === 'revokePhone') return {...room, page: {...room.page, title: 'Phone access revoked', actions: [phones]}};
      if (key === 'lights' && window.trial.failRefresh) {
        window.trial.failRefresh = false;
        return {...room, page: {...room.page, failed: true, description: 'Could not refresh lights.',
          retry: {...lights, label: 'Try again'}}};
      }
      if (key === 'candidates') return {...room, page:{...room.page, title:'Choose Home Assistant lights', rows:[
        window.trial.enrolled ? {title:'Office', detail:'light.office · Already added as Office',
          actions:[{key:'fixture', target:'office', label:'Manage fixture'}]}
          : {title:'Office', detail:'light.office', actions:[{key:'add', target:'light.office', label:'Add fixture',
          confirm:'Add light.office?', fields:[{key:'name',label:'Display name',initial:'Office'}]}]},
        {title:'Hall', detail:'light.hall'},
      ]}};
      if (key === 'add') {
        if (target !== 'light.office' || fields.name !== 'Office') throw new Error('Wrong selection');
        window.trial.enrolled = true;
        return {...room, page:{...room.page, title:'Fixture added', description:'Office · light.office',
          actions:[{key:'fixture', label:'Manage fixture', target:'office'}, {key:'candidates',label:'Choose another light'},lights]}};
      }
      if (key === 'lights') return {...room, page: {...room.page, title: 'Lights', capturedSequence: room.snapshot.eventSequence,
        actions:[{key:'candidates',label:'Choose Home Assistant lights'}], rows: [
        {id:'lamp', title:'Desk lamp', overrideMode:'external_override', actions: [{key:'fixture', label:'Manage', target:'lamp'}]},
        {id:'pendant', title:'Table fixture', overrideMode:'auto', detail:'Reported on'},
      ].filter(row => row.id !== window.trial.removed)}};
      if (key === 'fixture') return {...room, page: {...room.page, title: 'Desk lamp',
        actions: [{key: 'off', label: 'Force off', target: 'lamp', confirm: 'Force off for Desk lamp?'},
          {key:'assign', label:'Assign zones', target:'lamp', confirm:'In Auto, Desk lamp responds when any selected zone is active.',
            fields:[...['west', 'center', 'east'].map(id => ({key:'zone/' + id, label:id === 'west' ? 'No reading · west' : 'Office · ' + id + ' · Upstairs',
              kind:'toggle', initial:room.snapshot.lights.find(l => l.id === target).zoneIds.includes(id) ? 'Yes' : 'No'})),
              {key:'managed', label:'Enable management', kind:'choice', choices:['No','Yes'], initial:'Yes'}]}]}};
      if (key === 'assign') {
        window.trial.assignments = {target, fields};
        if (window.trial.pendingAssignment) await window.trial.pendingAssignment.promise;
        window.trial.update(snapshot => {
          // The coordinator sorts the saved IDs, so the retained zone is no longer first.
          const zones = Object.keys(fields).filter(k => k.startsWith('zone/') && fields[k] === 'Yes');
          snapshot.lights.find(l => l.id === target).zoneIds = zones.map(k => k.slice(5)).sort();
        });
        return {...room, page:{...room.page, title:'Desk lamp', actions:[lights]}};
      }
      if (key === 'resumeAll') {
        window.trial.bulkReview = fields;
        return {...room, page:{...room.page, title:'Resume all accepted'}};
      }
      if (key === 'off') {
        if (fields.reviewedRevision !== '7') throw new Error('Review revision missing.');
        window.trial.control = target;
        window.trial.controlReview = fields;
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
  await visible('.workspace [data-action=device]');
  await nav('Workspace');
  await visible('.login-row [data-action=device]');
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
  assert.doesNotMatch(await text(), /New property updates available/);
  await evaluate('window.trial.lamp("on")');
  await until(async () => (await text()).includes('New property updates available'), 'list is behind live state');
  await evaluate('window.trial.removed = "lamp"');
  await click('[aria-label="Refresh Lights"]');
  await until(async () => (await text()).includes('no longer listed'), 'refresh keeps a removed target focused');
  assert.doesNotMatch(await text(), /New property updates available/);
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
  await require('./live-navigation.cjs')({...probes, write, nav, action, count, text});
  await nav('Cameras');
  await action('calibrate');
  const still = '.alignment-image button:first-child';
  await click(still);
  await until(() => evaluate('document.querySelector(".alignment-image").innerText.includes("incomplete")'), 'invalid still');
  assert.equal(await evaluate('window.trial.frame.every(byte => !byte)'), true);
  const markerText = () => evaluate('document.querySelector("#marker-points").value');
  const chooseMarker = number => evaluate(`(() => {
    const select = document.querySelector('.marker-tools select');
    select.selectedIndex = ${number - 1};
    select.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  const pixelKey = (key, shift = false) => evaluate(`document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown',{key:${JSON.stringify(key)},shiftKey:${shift},bubbles:true,cancelable:true}))`);
  const repick = '.marker-tools .repick';
  const undoPixel = '.alignment-image [aria-label^="Undo pixel change"]';
  await write('#marker-points', '12 34 1 2');
  assert.equal(await evaluate(`!!document.querySelector("${repick}:enabled")`), false, 'no re-pick without a still');
  await write('#marker-points', '');
  await click(still);
  await until(() => evaluate('document.querySelector(".alignment-image").innerText.includes("New still")'), 'still retry');
  assert.equal(await evaluate('window.trial.frame.every(byte => !byte)'), true, 'the displayed still keeps no raw RGB buffer');
  const clickStill = (x, y) => evaluate(`(() => {
    const canvas = document.querySelector('.sensor-frame canvas');
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:box.left+box.width*${x},clientY:box.top+box.height*${y}}));
  })()`);
  await clickStill(.5, .5);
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
  const pasted = '  \n ' + ground + '\n\t110,  125 , 0.75, -1.25,\t3  \n334 241 0 1 4\n478 296 1 1 5\n';
  await write('dialog [name=points]', pasted);
  await until(() => evaluate('document.querySelector("dialog form").checkValidity()'), 'complete calibration');
  const withBlankMargin = pasted + '  \n';
  await write('dialog [name=points]', withBlankMargin);
  await clickStill(.5, .25);
  const appended = await markerText();
  assert.ok(appended.startsWith(pasted), 'adding a point preserves the exact pasted survey');
  assert.equal(await evaluate('document.activeElement.selectionStart'), appended.indexOf('\n', pasted.length),
    'typing after a still click completes the new marker before any trailing blank lines');
  await click('[aria-label="Undo adding marker 8"]');
  assert.equal(await markerText(), withBlankMargin, 'undoing a still click restores all surrounding whitespace');
  await write('dialog [name=points]', pasted);
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.sensor-frame svg text')).every(label => {
    const box = label.getBBox();
    return box.x >= 0 && box.y >= 0 && box.x + box.width <= 640 && box.y + box.height <= 640;
  })`), true, 'marker labels at image corners remain readable');
  await visible('.marker-tools select');
  await chooseMarker(5);
  await click('.marker-tools .plain');
  const selectedRow = () => evaluate('document.activeElement.value.slice(document.activeElement.selectionStart, document.activeElement.selectionEnd)');
  assert.equal(await selectedRow(), pasted.split('\n')[5], 'locate a raised marker without modifying a pasted row');
  const editCoordinates = '[aria-label="Edit coordinates for marker 5"]';
  const worldY = '.coordinate-editor [aria-label="World Y"]';
  await click(editCoordinates);
  await visible('dialog [type=submit]:disabled');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".coordinate-editor input"), input => input.value)'),
    ['110', '125', '0.75', '-1.25', '3'], 'fields preserve the image X Y, world X Z and absolute elevation order');
  await clickStill(.5, .25);
  const [stagedX, stagedY] = await evaluate('Array.from(document.querySelectorAll(".coordinate-editor input"), input => Number(input.value))');
  assert.ok(Math.abs(stagedX - 320) <= 3 && Math.abs(stagedY - 160) <= 3);
  assert.equal(await evaluate('document.querySelector(".sensor-frame g[transform]").getAttribute("transform")'),
    'translate(' + stagedX + ' ' + stagedY + ')', 'the still previews the proposed position');
  assert.equal(await markerText(), pasted, 'clicking the still inside an edit stages a point without appending one');
  await evaluate('document.querySelector("dialog form").requestSubmit()');
  assert.equal(await count('calibrate'), 0, 'a pending marker edit blocks implicit submission');
  await write(worldY, '1.99');
  await visible('.coordinate-editor .apply:disabled');
  await evaluate(`document.querySelector('${worldY}').focus()`);
  assert.equal(await pixelKey('Enter'), false, 'an invalid coordinate cannot submit the whole survey');
  assert.equal(await markerText(), pasted);
  await write(worldY, '3.75');
  assert.equal(await pixelKey('Escape'), false);
  assert.equal(await markerText(), pasted, 'Escape abandons just the local correction');
  await click(editCoordinates);
  await write(worldY, '3.75');
  await screenshot('calibration-coordinates', 800, 560);
  assert.equal(await pixelKey('Enter'), false);
  assert.equal(await markerText(), pasted.replace('1.25,\t3', '1.25,\t3.75'), 'a correction preserves separators and all other measurements');
  await click('[aria-label="Undo editing marker 5"]');
  await click('[aria-label="Remove marker 5"]');
  assert.equal(await markerText(), pasted.replace(pasted.split('\n')[5] + '\n', ''));
  await click('[aria-label="Undo removing marker 5"]');
  assert.equal(await markerText(), pasted);
  assert.equal(await count('calibrate'), 0, 'local editing, removal and recovery never send the draft');
  await screenshot('calibration-review', 1152, 768);
  await click(repick);
  await visible('dialog [type=submit]:disabled');
  assert.equal(await evaluate('document.activeElement.matches(".sensor-frame canvas")'), true);
  await pixelKey('ArrowRight', true);
  assert.equal(await pixelKey('Escape'), false);
  await visible('dialog [type=submit]:enabled');
  assert.equal(await markerText(), pasted);
  for (const selector of ['dialog [aria-label="Close dialog"]', 'dialog .dialog-end .ghost']) {
    await click(repick);
    await pixelKey('ArrowRight');
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    assert.equal(await evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`), true);
    assert.equal(await pixelKey('Escape'), false, 'stop native Escape before it can close the survey');
    assert.equal(await evaluate('!!document.querySelector("dialog[open] #marker-points")'), true,
      'Escape outside the marker panel cancels only the pending move');
    await visible('dialog [type=submit]:enabled');
    assert.equal(await markerText(), pasted);
    assert.equal(await evaluate('document.querySelector(".marker-tools select").selectedIndex'), 4);
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("dialog [name=floor], dialog [name=forward]"), field => field.value)'),
      ['2', '1 0 0']);
  }
  await click(repick);
  await evaluate('document.querySelector("dialog").requestClose()');
  await visible('dialog [type=submit]:enabled');
  assert.equal(await markerText(), pasted, 'a native close request also cancels just the pending move');
  await click(repick);
  await click(repick);
  assert.equal(await markerText(), pasted, 'explicit cancellation keeps every measurement');
  await click(repick);
  await pixelKey('ArrowRight', true);
  await pixelKey('ArrowUp');
  await screenshot('calibration-repick', 800, 560);
  assert.equal(await pixelKey('Enter'), false, 'Enter applies the pixel without submitting calibration');
  const keyboardEdit = pasted.replace('110,  125', '120,  124');
  assert.equal(await markerText(), keyboardEdit);
  await click(undoPixel);
  assert.equal(await markerText(), pasted, 'undo restores all separators, heights and surrounding lines');
  await evaluate('window.trial.frame = undefined');
  await click(still);
  await until(() => evaluate('document.querySelector(".alignment-image").innerText.includes("previous still")'), 'failed frame refresh');
  assert.equal(await evaluate('window.trial.frame.every(byte => !byte)'), true);
  await click(repick);
  await clickStill(.5, .25);
  const clicked = await markerText();
  const [imageX, imageY] = clicked.split('\n')[5].split(',').map(Number);
  assert.ok(Math.abs(imageX - 320) <= 3 && Math.abs(imageY - 160) <= 3);
  assert.equal(clicked, pasted.replace('110,  125', imageX + ',  ' + imageY),
    'a click on the retained local still only replaces the requested image coordinates');
  const atLimit = Array(256).fill('640 0 0 1').join('\n');
  await write('#marker-points', atLimit);
  await clickStill(.5, .5);
  assert.equal(await markerText(), atLimit, 'a new point cannot exceed the marker limit');
  await visible('.add-marker:disabled');
  assert.match(await evaluate('document.querySelector(".marker-entry").innerText'), /same pixel as marker 1/i);
  assert.equal(await evaluate(`!!document.querySelector('${undoPixel}')`), false,
    'undo never restores a stale draft after new text is pasted');
  await chooseMarker(256);
  await click('.marker-tools .plain');
  assert.equal(await evaluate('document.activeElement.selectionEnd'), atLimit.length);
  assert.ok(await evaluate('document.activeElement.scrollTop > 0'), 'locating the last marker scrolls the editor');
  await click(repick);
  await pixelKey('ArrowUp');
  await pixelKey('ArrowRight');
  await pixelKey('ArrowLeft');
  await pixelKey('Enter');
  assert.equal(await markerText(), atLimit.replace(/640 0 0 1$/, '639 0 0 1'), 'row 256 can move without appending row 257');
  await write('#marker-points', atLimit + '\n1 2 3 4');
  await until(() => evaluate('document.querySelector("#marker-feedback").innerText.includes("at most 256")'), 'marker limit');
  assert.equal(await evaluate(`!!document.querySelector("${repick}:enabled")`), false);
  await submit();
  assert.equal(await count('calibrate'), 0);
  await write('#marker-points', pasted);
  await chooseMarker(5);
  await click(repick);
  await pixelKey('ArrowRight', true);
  await pixelKey('ArrowUp');
  await pixelKey('Enter');
  await submit();
  await until(async () => (await text()).includes('Calibration queued'), 'reviewed camera calibration');
  assert.equal(await count('calibrate'), 1);
  assert.equal(await evaluate('window.trial.calibration.points'), keyboardEdit);
  await currentSection('Cameras');
  await click('.workspace .crumb');
  await evaluate('window.trial.update(room => {room.home.role = "manager";})');
  await nav('Cameras');
  await action('calibrate');
  await write('#marker-points', pasted);
  await chooseMarker(6);
  await click('.marker-tools .plain');
  assert.equal(await selectedRow(), '334 241 0 1 4');
  await evaluate('document.activeElement.setSelectionRange(5, 5)');
  await until(() => evaluate('document.querySelector(".marker-tools select").selectedIndex === 0'), 'caret tracks a pasted marker');
  assert.equal(await evaluate('!!document.querySelector(".sensor-frame, .marker-tools .repick")'), false,
    'Managers can navigate and edit the raw survey without accessing a still');
  await click('.add-marker');
  for (const [field, value] of [['Image X', '0'], ['Image Y', '640'], ['World X', '-4.5'], ['World Z', '0']]) {
    await write('.coordinate-editor [aria-label="' + field + '"]', value);
  }
  await click('.coordinate-editor .apply');
  assert.equal(await markerText(), pasted + '0 640 -4.5 0', 'keyboard entry accepts both pixel boundaries and omitted floor height');
  await click('[aria-label="Undo adding marker 8"]');
  assert.equal(await markerText(), pasted);
  await write('#marker-points', keyboardEdit);
  await write('dialog [name=floor]', '2');
  await write('dialog [name=forward]', '1 0 0');
  assert.equal(await evaluate('document.querySelector("dialog form").checkValidity()'), true);
  await evaluate('document.querySelector("dialog").requestClose()');
  await until(() => evaluate('!document.querySelector("dialog")'), 'Escape closes calibration without a pending move');
  assert.equal(await count('calibrate'), 1);
  await evaluate('window.trial.update(room => {room.home.role = "owner";})');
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
  await currentSection('Controller');
  await click('.workspace button[aria-pressed=false]');
  await until(async () => !(await text()).includes('Expired · Phone'), 'hide expired grants');
  await visible('[data-action=revokePhone]');
  assert.equal(await count('revokePhone'), 0);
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
  await evaluate('window.trial.update(room => {room.edge.state="pairing"; room.edge.pairingExpiresAt="2099-07-01T12:00:00Z";})');
  await until(async () => (await text()).includes('Code expires'), 'pairing deadline');
  await evaluate('window.trial.update(room => {room.edge.state="unpaired"; delete room.edge.pairingExpiresAt;})');
  await until(async () => (await text()).includes('unpaired · Last seen'), 'current controller state on the open page');
  assert.doesNotMatch(await text(), /Code expires/);
  await evaluate('window.trial.update(room => {room.edge.state="online";})');
  await action('pair');
  await visible('.sensitive');
  await action('setupEdge');
  await visible('dialog [name=code]');
  assert.equal(await evaluate('document.querySelector("dialog [name=code]").value'), 'ONE-TIME-CODE');
  await until(async () => (await text()).includes('Pairing code closed'), 'controller pairing deadline');
  assert.equal(await evaluate('document.querySelector("dialog, .sensitive, [data-action=setupEdge]")'), null);
  assert.doesNotMatch(await text(), /ONE-TIME-CODE|Replacement setup/);
  await click('.workspace .crumb');
  await action('phone');
  await until(async () => (await text()).includes('Pairing code closed'), 'phone pairing deadline');
  assert.doesNotMatch(await text(), /ONE-TIME-CODE|Replacement setup/);
  assert.equal(await count('pair'), 1);
  assert.equal(await count('phone'), 1);
  await require('./controller-review.cjs')({...probes, nav, action, write, submit, text});
  await nav('Lights');
  await action('candidates');
  await click('.workspace button[aria-pressed=false]');
  await until(async () => !(await text()).includes('light.hall'), 'show only fixtures with an Add action');
  await visible('[data-action=add]');
  await click('.workspace button[aria-pressed=true]');
  await until(async () => (await text()).includes('light.hall'), 'show all candidates again');
  await write('[aria-label="Filter list"]', 'office');
  await action('add');
  await visible('dialog form');
  assert.match(await evaluate('document.querySelector("dialog").innerText'), /light\.office/);
  assert.equal(await count('add'), 0);
  await submit();
  await until(async () => (await text()).includes('Fixture added'), 'completed fixture enrollment');
  await currentSection('Lights');
  await visible('[data-action=fixture]');
  await action('candidates');
  await until(async () => (await text()).includes('Already added as Office'), 'recognize existing fixture');
  await visible('[data-action=fixture]');
  assert.equal(await evaluate('document.querySelectorAll("[data-action=add]").length'), 0);
  assert.equal(await evaluate('document.querySelector(\'[aria-label="Filter list"]\').value'), 'office');
  assert.doesNotMatch(await text(), /light\.hall/);
  assert.equal(await count('add'), 1);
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
  const listFilter = '[aria-label="Filter list"]';
  await write(listFilter, 'desk');
  await click('.workspace [aria-pressed=false]');
  await action('fixture');
  await visible('[data-action=assign]');
  await click('.workspace .crumb');
  await visible(listFilter);
  assert.equal(await evaluate(`document.querySelector('${listFilter}').value`), 'desk', 'a fixture detour preserves the inventory filter');
  assert.match(await text(), /Show all · 1/);
  await nav('Cameras');
  await visible('[data-action=calibrate]');
  assert.equal(await evaluate(`document.querySelector('${listFilter}').value`), '', 'cameras have an independent filter');
  await nav('Lights');
  await visible('[data-action=fixture]');
  assert.equal(await evaluate(`document.querySelector('${listFilter}').value`), 'desk');
  await nav('Live status');
  await click('.live-status tbody [aria-label*="light.pendant"]');
  await until(async () => (await text()).includes('Return to filtered list'), 'linked fixture bypasses conflicting inventory filters');
  assert.match(await text(), /Table fixture/);
  assert.doesNotMatch(await text(), /Desk lamp/);
  await click('[data-action=return-filtered]');
  await visible('[data-action=fixture]');
  assert.equal(await evaluate(`document.querySelector('${listFilter}').value`), 'desk');
  await action('fixture');
  await visible('[data-action=off]');
  await currentSection('Lights');
  await evaluate('window.trial.connection("reconnecting")');
  await until(() => evaluate('document.querySelector("button.connection").textContent.includes("reconnecting")'), 'fixture disconnect');
  await screenshot('compact-offline-light', 640, 620);
  const context = () => evaluate(`[...document.querySelectorAll('header .context span, header button.connection')]
    .map(el => el.getBoundingClientRect().width > 0 ? el.innerText.trim() : '')`);
  for (const width of [640, 400]) {
    if (width === 400) await screenshot('zoomed-offline-light', width, 620);
    const [property, status] = await context();
    assert.equal(property, 'Studio · test fixture');
    assert.match(status, /reconnecting/);
    assert.match(await text(), /Last known state · reconnecting/);
  }
  await evaluate('window.trial.connection("live")');
  await until(async () => !(await text()).includes('Last known state · reconnecting'), 'live context restored');
  await screenshot('compact-current-light', 800, 560);
  const openedFixture = await count('fixture');
  await click('.workspace .detail button.plain');
  assert.equal(await count('fixture'), openedFixture + 1, 'refresh the reviewed fixture without a control request');
  assert.equal(await count('off'), 0);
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
  await evaluate('window.trial.update(snapshot => {snapshot.lights[1].zoneIds = ["west"]})');
  await click('.room-map .related button:last-child');
  await click('.related-readings .results button');
  await nav('Lights');
  await action('fixture');
  await action('assign');
  await visible('.zone-options');
  const selectedOnly = 'dialog [aria-pressed]';
  const selectedZones = () => evaluate(`Array.from(document.querySelectorAll('dialog input[type=hidden]'), el => el.name)`);
  await write('[aria-label="Filter zones"]', 'Upstairs');
  await evaluate(`document.querySelector('[aria-label="Filter zones"]').focus()`);
  const focusedZone = () => evaluate('document.activeElement.closest("label")?.innerText');
  assert.equal(await pixelKey('ArrowDown'), false);
  assert.match(await focusedZone(), /center/);
  assert.equal(await pixelKey('ArrowDown'), false);
  assert.match(await focusedZone(), /east/);
  assert.equal(await pixelKey('Enter'), false, 'keyboard navigation never submits the fixture');
  await pixelKey('ArrowUp');
  await pixelKey('ArrowUp');
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Filter zones');
  assert.deepEqual(await selectedZones(), ['zone/west'], 'moving focus preserves the hidden selection');
  const toggleMatches = 'dialog [aria-pressed] + button';
  await click(toggleMatches);
  assert.deepEqual(await selectedZones(), ['zone/west','zone/center','zone/east']);
  await click(toggleMatches);
  assert.deepEqual(await selectedZones(), ['zone/west'], 'clearing matches keeps hidden assignments');
  await write('[aria-label="Filter zones"]', 'west');
  await click('.zone-options input');
  assert.deepEqual(await selectedZones(), []);
  await evaluate(`(() => {
    const field = document.querySelector('dialog [name=managed]');
    field.value = 'No';
    field.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await click('.assignment-review summary');
  const assignmentReview = () => evaluate('document.querySelector(".assignment-review").innerText');
  assert.match(await assignmentReview(), /Remove · No reading · west/);
  assert.match(await assignmentReview(), /Disable management/);
  await click('[aria-label="Revert removal of No reading · west"]');
  assert.deepEqual(await selectedZones(), ['zone/west']);
  assert.equal(await evaluate('document.querySelector("dialog [name=managed]").value'), 'No',
    'reverting one removal leaves the management choice alone');
  await click('.zone-options input');
  await click('.assignment-review button');
  assert.deepEqual(await selectedZones(), ['zone/west']);
  assert.equal(await evaluate('document.querySelector("dialog [name=managed]").value'), 'Yes');
  assert.equal(await count('assign'), 0, 'review and reset leave the fixture unchanged');
  await click('.undo-assignment-reset');
  assert.deepEqual(await selectedZones(), [], 'undo restores the exact draft after an accidental reset');
  assert.equal(await evaluate('document.querySelector("dialog [name=managed]").value'), 'No');
  await click('.assignment-review summary');
  await click('[aria-label="Revert management change"]');
  assert.equal(await evaluate('document.querySelector("dialog [name=managed]").value'), 'Yes');
  assert.deepEqual(await selectedZones(), [], 'reverting management preserves zone edits');
  assert.equal(await evaluate('document.querySelector("dialog form").checkValidity()'), false);
  await click('.assignment-review button');
  await click(selectedOnly);
  assert.equal(await evaluate('document.querySelectorAll(".zone-options input").length'), 1);
  await evaluate('document.querySelector(".zone-options input").focus()');
  await click('.zone-options input');
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Filter zones',
    'removing the last visible row returns focus to search');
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
  await write('[aria-label="Filter zones"]', 'center');
  await click('.assignment-review summary');
  assert.match(await assignmentReview(), /Add · Office · east/, 'review includes edits hidden by the current search');
  await click('[aria-label="Revert addition of Office · east · Upstairs"]');
  assert.deepEqual(await selectedZones(), ['zone/west']);
  assert.equal(await evaluate(`document.querySelector('[aria-label="Filter zones"]').value`), 'center');
  await write('[aria-label="Filter zones"]', 'east');
  await click('.zone-options input');
  await write('[aria-label="Filter zones"]', 'center');
  await click('.assignment-review summary');
  await screenshot('assignment-review', 840, 620);
  await write('[aria-label="Filter zones"]', 'Upstairs');
  await evaluate('window.trial.pendingAssignment = Promise.withResolvers(); true');
  await submit();
  await visible('dialog [type=submit]:disabled');
  const assignmentControls = [toggleMatches, '.zone-options input', 'dialog [name=managed]', '.assignment-review button',
    '.assignment-review details button'];
  for (const selector of assignmentControls) {
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)}).matches(':disabled')`), true,
      selector + ' is locked during an assignment save');
  }
  await evaluate('window.trial.pendingAssignment.reject(new Error("Assignment declined.")); delete window.trial.pendingAssignment');
  await visible('dialog [role=alert]');
  assert.deepEqual(await selectedZones(), ['zone/west', 'zone/east'], 'a rejected save keeps the draft');
  for (const selector of assignmentControls) await visible(selector + ':enabled');
  await submit();
  await visible('.room');
  assert.deepEqual(await evaluate('window.trial.assignments'), {
    target:'lamp', fields:{'zone/west':'Yes','zone/east':'Yes',managed:'Yes',reviewedRevision:'7'},
  }, 'only explicit selections are sent, including checked zones outside the filter');
  const selectedInRoom = () => evaluate('Array.from(document.querySelectorAll(".selectors select"), field => field.value)');
  assert.deepEqual(await selectedInRoom(), ['lamp', 'west'], 'keep an explicitly selected zone when still assigned');
  await click('.inspector .controls .plain');
  await action('assign');
  await click('.zone-options input');
  await submit();
  await visible('.room');
  assert.deepEqual(await selectedInRoom(), ['lamp', 'east'], 'removing the selected zone keeps the edited fixture in view');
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
  const related = title => visible(`dialog[aria-label="${title}"] .related-readings`);
  const pick = () => click('.related-readings .results button');
  const browseFilter = '.related-readings input[type=search]';
  const browseText = () => evaluate('document.querySelector(".related-readings").innerText');
  const assigned = '.room-map .related button:last-child';
  const linked = '.room-map .related button:first-child';
  const overrides = '.room .light-overrides[aria-haspopup=dialog]';
  const opened = await evaluate('window.trial.log.length');
  await evaluate('window.trial.connection("live")');
  await visible('.plan-zone[aria-label="Desk"][aria-pressed=true]');
  await click(assigned);
  await related('Assigned zones');
  assert.match(await browseText(), /direct visibility/i);
  await evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",ctrlKey:true}))');
  assert.equal(await evaluate('document.querySelectorAll("dialog").length'), 1, 'keep command search out of an open dialog');
  await find();
  assert.equal(await evaluate(`document.activeElement.matches('${browseFilter}')`), true);
  await write(browseFilter, 'TABLE off');
  await pick();
  await visible('.plan-zone[aria-label="Table"][aria-pressed=true]');
  assert.deepEqual(await inspected(), ['Pendant', 'pendant', 'Table']);
  await click(linked);
  await related('Lights in this zone');
  await write(browseFilter, 'light.lamp');
  await pick();
  await until(() => evaluate('document.querySelector(".inspector h2").textContent === "Reading lamp"'), 'a related fixture in the same zone');
  assert.deepEqual(await inspected(), ['Reading lamp', 'lamp', 'Table']);
  await click('.calling-zone');
  await visible('.plan-zone[aria-label="Desk"][aria-pressed=true]');
  assert.deepEqual(await inspected(), ['Reading lamp', 'lamp', 'Desk'], 'follow a calling zone without changing the fixture');
  await update(`room.lights[1].zoneIds = ["Desk", "Table", "missing"];
    room.zones[0].active = false; room.zones[0].transition = "off";
    room.lights[1].overrideMode = "forced_off";
    room.lights[0].overrideMode = "external_override";`);
  await visible(overrides);
  assert.equal(await evaluate('document.querySelectorAll(".inspector dd")[1].innerText'), 'Unknown',
    'an unreported assigned zone prevents an all-off verdict');
  await click(assigned);
  await related('Assigned zones');
  assert.match(await browseText(), /No reading/i);
  await write(browseFilter, 'missing');
  await pick();
  assert.deepEqual(await inspected(), ['Reading lamp','lamp','missing']);
  assert.equal(await evaluate('document.querySelector(".plan polyline")'), null, 'missing geometry has no substitute ray');
  await evaluate('window.trial.connection("reconnecting")');
  await click(overrides);
  await related('Light overrides');
  assert.match(await browseText(), /Last known/);
  assert.equal(await evaluate('document.querySelector("[data-action=resumeAll]")'), null);
  assert.match(await browseText(), /external override/i);
  assert.match(await browseText(), /forced off/i);
  await screenshot('light-overrides', 800, 560);
  await find();
  await write(browseFilter, 'external');
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Filter readings');
  assert.equal(await evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", ' +
    '{key:"Escape",bubbles:true,cancelable:true}))'), false);
  await until(() => evaluate('document.activeElement.value === "" && document.querySelectorAll(".related-readings .results button").length === 2'),
    'Escape clears search while the override list keeps focus');
  await write(browseFilter, 'external');
  await update('room.lights[0].overrideMode = "auto";');
  await until(async () => (await browseText()).includes('No matching readings'), 'a resumed override leaves the list');
  await cancel();
  await update(`room.home.role = "viewer"; room.lights[1].zoneIds = ["Desk","Table"];
    room.zones[0].active = true; room.zones[0].transition = "on"; room.lights[1].overrideMode = "auto";`);
  await until(() => evaluate('!document.querySelector(".plan, .inspector .controls")'), 'read-only room without local geometry');
  await click(linked);
  await related('Lights in this zone');
  assert.match(await browseText(), /No items in this snapshot/);
  await cancel();
  await evaluate(`(() => {
    const input = document.querySelector('.selectors label:last-child select');
    input.value = 'Table';
    input.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await click(assigned);
  await related('Assigned zones');
  await write(browseFilter, 'Desk');
  await pick();
  assert.deepEqual(await inspected(), ['Pendant','pendant','Desk']);
  assert.equal(await evaluate('document.querySelector(".inspector .controls")'), null, 'review never grants controls to a Viewer');
  assert.equal(await evaluate('window.trial.log.length'), opened, 'related readings and filters require no workspace requests');
  await update('room.home.role = "owner";');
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
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("dialog select[name=returnToAuto] option"), item => item.value)'),
    ['manual','15m','1h','4h','when_empty']);
  await evaluate('document.querySelector("dialog select[name=returnToAuto]").value = "1h"');
  await evaluate('window.trial.pendingOverview = Promise.withResolvers(); true');
  await submit();
  await visible('.workspace');
  assert.match(await text(), /Reported on · Desired off/);
  await evaluate('window.trial.pendingOverview.resolve(); delete window.trial.pendingOverview');
  await until(async () => (await text()).includes('Control request accepted'), 'accepted room control');
  await visible('.plan-zone[aria-pressed=true]');
  assert.equal(await evaluate('window.trial.control'), 'lamp');
  assert.deepEqual(await evaluate('window.trial.controlReview'), {
    reviewedRevision:'7', reviewedEntityId:'light.lamp', reviewedMode:'auto', reviewedManaged:'true', reviewedRole:'owner',
    returnToAuto:'1h',
  }, 'the desktop service receives the exact fixture review');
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
  await nav('Lights');
  await visible(listFilter);
  assert.equal(await evaluate(`document.querySelector('${listFilter}').value`), '', 'losing access clears even a same-property filter');
  await nav('Overview');
  await visible('.plan-zone[aria-label="Table"][aria-pressed=true]');
  assert.deepEqual(await inspected(), ['Pendant', 'pendant', 'Table'], 'a same-property detour keeps the selected fixture and zone');
  const priorControls = await count('off');
  await forceOff();
  await reviewed();
  assert.match(await evaluate('document.querySelector(".control-review").innerText'), /light\.pendant/);
  await update('room.lights[0].overrideMode = "external_override";');
  await visible(overrides);
  await submit();
  assert.equal(await count('off'), priorControls, 'an external override invalidates an open force review without a configuration change');
  await visible('dialog [role=alert]');
  assert.match(await evaluate('document.querySelector("dialog [role=alert]").textContent'), /review/i);
  await cancel();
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
  const occupancyActions = () => evaluate(`Array.from(document.querySelectorAll(".workspace .crumb, .workspace [data-action=occupancy]"),
    button => button.innerText.trim())`);
  assert.deepEqual(await occupancyActions(), ['Refresh occupancy']);
  assert.equal(await count('clear'), 1);
  assert.deepEqual(await evaluate('window.trial.clear'), {target:'other', fields:{
    reviewedRevision:'7', reviewedWorldRevision:'5', reviewedCount:'3',
  }});
  await action('occupancy');
  await action('reconcile');
  const countInput = 'dialog input[name=count]';
  const pendingCount = () => evaluate('document.querySelector("dialog input[name=count]").value');
  await visible(countInput);
  assert.equal(await pendingCount(), '3');
  await click('dialog [aria-label="Add one person"]');
  assert.equal(await pendingCount(), '4');
  await click('dialog [aria-label="Reset count"]');
  assert.equal(await pendingCount(), '3');
  await write(countInput, '1e2');
  await visible('dialog [type=submit]:disabled');
  await visible('dialog input[aria-invalid=true]');
  await write(countInput, '10000');
  await visible('dialog [aria-label="Add one person"]:disabled');
  await write(countInput, '0');
  await visible('dialog [aria-label="Subtract one person"]:disabled');
  await cancel();
  assert.equal(await count('reconcile'), 0);
  await action('reconcile');
  await click('dialog [aria-label="Subtract one person"]');
  assert.equal(await pendingCount(), '2');
  await update('room.occupancy[0].count = 7;');
  await stale('reconcile');
  await click('[aria-label="Refresh Occupancy"]');
  await action('reconcile');
  await update('room.occupancy[0].coverage = "covered";');
  await stale('reconcile');
  await update('room.occupancy[0].coverage = "blind"; room.occupancy[0].inferredOccupancyEnabled = true;');
  await action('reconcile');
  await write(countInput, '12');
  await submit();
  await until(async () => (await text()).includes('Occupancy correction'), 'a reviewed count correction');
  assert.deepEqual(await occupancyActions(), ['Refresh occupancy']);
  assert.equal(await count('reconcile'), 1);
  assert.deepEqual(await evaluate('window.trial.reconcile'), {target:'other', fields:{
    count:'12', reviewedRevision:'7', reviewedWorldRevision:'5', reviewedCount:'7',
  }});
  await update(`room.occupancyCorrections = [{correctionId:'b'.repeat(43), sectionId:'other',
    worldRevision:5, requestedCount:12, status:'applied'}]`);
  await until(async () => (await text()).includes('Controller result unavailable'), 'another request never confirms this correction');
  await update(`room.occupancyCorrections.push({correctionId:'a'.repeat(43), sectionId:'other',
    worldRevision:5, requestedCount:12, status:'rejected'})`);
  await until(async () => (await text()).includes('Controller rejected the correction to 12'), 'rejection while viewing the receipt');
  assert.match(await text(), /retry key/);
  assert.doesNotMatch(await text(), /Queued for the controller/);
  assert.equal(await count('reconcile'), 1);
  await nav('Properties');
  await action('select');
  await visible('.room');
  await nav('Lights');
  await click('.workspace .line .plain');
  await visible('.plan-zone[aria-label="Desk"][aria-pressed=true]');
  assert.deepEqual(await inspected(), ['Reading lamp', 'lamp', 'Desk'], 'inspect a fixture from Lights without opening its control form');
  await update(`for (let n = 1; n <= 55; n++) room.lights.push({...room.lights[0], id:"lamp-" + n, entityId:"light.lamp_" + n,
    displayName:"Lamp " + n, overrideMode:"forced_on"});
    room.lights.push({...room.lights[0], homeId:"another-home", id:"outside", displayName:"Other home", overrideMode:"forced_on"});`);
  await click(overrides);
  await related('Light overrides');
  assert.match(await browseText(), /55 of 55/);
  await click('.related-readings .results button.plain');
  assert.doesNotMatch(await browseText(), /Other home/);
  await write(browseFilter, 'light.lamp_55');
  await pick();
  assert.deepEqual(await inspected(), ['Lamp 55','lamp-55','Desk']);
  await evaluate('window.trial.connection("live")');
  await click(overrides);
  await related('Light overrides');
  await write(browseFilter, 'light.lamp_55');
  await click('[data-action=resumeAll]');
  await visible('dialog[aria-label="Resume all"]');
  assert.equal(await evaluate('document.querySelectorAll(".control-review strong").length'), 55);
  assert.doesNotMatch(await evaluate('document.querySelector("dialog").innerText'), /Other home/);
  await update('room.lights.find(light => light.id === "lamp-55").overrideId = "replaced";');
  await stale('resumeAll');
  await click(overrides);
  await click('[data-action=resumeAll]');
  await submit();
  await visible('.room');
  const applied = await evaluate('JSON.parse(window.trial.bulkReview.reviewedOverrides)');
  assert.equal(applied.length, 55);
  assert.deepEqual(applied.at(-1), {id:'lamp-55', mode:'forced_on', overrideId:'replaced'});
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
  await evaluate('window.trial.cold = true');
  await nav('Properties');
  await visible('[data-action=reviewLocalPause]');
  assert.equal(await evaluate('document.querySelector(".connection").textContent.trim()'), 'Offline');
  await action('reviewLocalPause');
  await visible('[data-action=confirmLocalPause]');
  assert.match(await text(), /Reading room.*north.*writer-1.*Configuration 8/);
  assert.equal(await evaluate('!!document.querySelector(".room, [data-action=active]")'), false);
  await action('confirmLocalPause');
  await visible('dialog[aria-label="Pause locally"]');
  assert.match(await evaluate('document.querySelector("dialog").innerText'), /Lights may stay on/);
  assert.doesNotMatch(await evaluate('document.body.innerText'), /pending-opaque|review-opaque/);
  assert.equal(await count('confirmLocalPause'), 0);
  await click('dialog .ghost');
  await action('confirmLocalPause');
  await submit();
  await until(async () => (await text()).includes('Shadow · Configuration 9'), 'local receipt without remote refresh');
  assert.equal(await count('confirmLocalPause'), 1);
  assert.equal(await evaluate('!!document.querySelector("dialog, [data-action=confirmLocalPause]")'), false);
  await evaluate('window.trial.localLogin = true');
  await nav('Account');
  await action('device');
  await visible('.workspace [data-action=login]');
  assert.match(await text(), /Sign in on this computer/);
  assert.doesNotMatch(await text(), /EXAMPLE-CODE/);
  await action('login');
  await visible('dialog [name=password]');
  await click('dialog .ghost');
  console.log('Workspace sign-in, safe retries, revocation, configuration review and service recovery passed.');
};
