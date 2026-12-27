'use strict';
const assert = require('node:assert/strict');

module.exports = async function verifyStudy(win) {
  const evaluate = code => win.webContents.executeJavaScript(code);
  const click = (...ids) => evaluate(`(() => {
    for (const id of ${JSON.stringify(ids)}) {
      const button = document.querySelector('[data-act="' + id + '"]');
      if (!button || button.disabled) throw new Error('Study control unavailable: ' + id);
      button.focus({preventScroll:true});
      button.click();
    }
  })()`);
  const disabled = id => evaluate(`document.querySelector('[data-act="${id}"]').disabled`);
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
  const value = id => evaluate(`document.getElementById('${id}').valueAsNumber`);
  const move = (id, ...values) => evaluate(`(() => {
    const slider = document.getElementById('${id}');
    slider.focus();
    for (const value of ${JSON.stringify(values)}) {
      slider.value = value;
      slider.dispatchEvent(new Event('input', {bubbles:true}));
    }
    slider.dispatchEvent(new Event('change', {bubbles:true}));
    return document.activeElement === slider;
  })()`);
  const shortcut = (key, modifiers) => evaluate(`document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', {key:'${key}', bubbles:true, cancelable:true, ...${JSON.stringify(modifiers)}}))`);

  const toggle = key => evaluate(`document.querySelector('[data-check="${key}"]').click()`);
  const example = label => evaluate(`(() => {
    const selector = document.getElementById('examples');
    selector.focus();
    selector.value = Array.from(selector.options).find(item => item.text === '${label}').value;
    selector.dispatchEvent(new Event('change', {bubbles:true}));
    return document.activeElement.selectedOptions[0].text;
  })()`);
  const tableRows = selector => evaluate(`Array.from(document.querySelectorAll('${selector} tbody tr'), row => {
    const headers = document.querySelectorAll('${selector} thead th');
    return Object.fromEntries(Array.from(row.cells, (cell, i) => [headers[i].textContent, cell.textContent]));
  })`);
  const comparison = () => tableRows('.comparison');
  const outcomes = () => tableRows('.forecast');
  const trial = async id => {
    const [prediction] = await evaluate(`Array.from(document.querySelectorAll('.forecast [data-act="${id}"]'), button =>
      Array.from(button.closest('tr').cells, cell => cell.textContent))`);
    assert.ok(prediction, 'missing prediction for ' + id);
    await click(id);
    const [, current] = await comparison();
    assert.deepEqual(prediction.slice(1, 5),
      ['+' + current.Time, current['Desk zone'], current.Desired, current.Reported], 'run matches ' + id + ' preview');
    assert.equal(await evaluate('document.activeElement.dataset.act'), 'tick-500');
    return prediction[5];
  };

  const option = id => text('[data-act="adjust-' + id + '"]');
  const focusedAction = () => evaluate('document.activeElement.dataset.act');
  const expanded = () => evaluate('document.querySelector("#sightline-options").hidden === false');
  const settings = () => evaluate('Array.from(document.querySelectorAll(".laboratory input"), input => input.valueAsNumber)');
  await click('reset');
  await example('Low eye');
  await click('tick-500', 'pin', 'toggle-changes');
  assert.equal(await expanded(), true);
  assert.match(await option('position'), /Move left 5 cm\s*To 1\.95 m · \+0\.7 cm clearance/u);
  assert.match(await option('eye'), /Raise eye height 5 cm\s*To 1\.15 m · \+3\.3 cm clearance/u);
  assert.match(await option('divider'), /Lower counter 5 cm\s*To 1\.25 m · \+5 cm clearance/u);
  assert.match(await text('.choices'), /cancels the hold/u);
  assert.equal(await disabled('restore-pin'), true, 'looking at alternatives cannot change the study');
  const holdBeforeChange = await text('.time');
  for (const [id, values, gap] of [
    ['position', [195, 110, 130], '+0.7 cm'],
    ['eye', [200, 115, 130], '+3.3 cm'],
    ['divider', [200, 110, 125], '+5 cm'],
  ]) {
    await click('adjust-' + id);
    assert.deepEqual(await settings(), values, 'change exactly one dimension');
    const [baseline, current] = await comparison();
    assert.equal(baseline['Desk zone'], 'Hold 0.5s');
    assert.equal(current['Desk zone'], 'Active');
    assert.equal(current.Time, '0.5s');
    assert.equal(current.Clearance, gap);
    assert.equal(await focusedAction(), 'adjust-' + id);
    assert.match(await text('#announce'), /Clear.*Desired On.*Reported On/u);
    assert.match(await text('.figcap'), /Pinned ray/u);
    await click('undo-change');
    assert.equal(await focusedAction(), 'adjust-' + id);
    assert.equal(await text('.time'), holdBeforeChange, 'return to the same log and partial hold between trials');
    assert.equal(await disabled('restore-pin'), true);
  }
  assert.equal(await shortcut('Escape', {altKey:true}), true);
  assert.equal(await shortcut('Escape', {}), false);
  assert.equal(await focusedAction(), 'toggle-changes');
  assert.equal(await expanded(), false);
  assert.equal(await disabled('redo'), false, 'closing the choices preserves redo');
  await click('toggle-changes');
  assert.equal(await shortcut('z', {metaKey:true, shiftKey:true}), false);
  assert.deepEqual(await settings(), [200, 110, 125]);
  assert.match(await option('divider'), /Raise counter 5 cm\s*To 1\.30 m · 0 cm clearance/u, 'touching blocks the ray');
  await click('adjust-divider');
  assert.match(await text('.forecast'), /Desk hold · 1\.0s left/u);
  assert.equal(await shortcut('z', {ctrlKey:true}), false);
  assert.deepEqual(await settings(), [200, 110, 125]);
  await click('undo-change');
  assert.equal(await text('.time'), holdBeforeChange, 'the local undo follows the study history through redo and another trial');
  await click('pin', 'reset');
  assert.equal(await evaluate('document.querySelectorAll(".choices button").length'), 1, 'no stale return action or unreachable options');
  assert.match(await option('divider'), /Raise counter 70 cm/u);
  await click('adjust-divider', 'adjust-divider');
  assert.deepEqual(await settings(), [200, 160, 160], 'the nearest reverse change can differ from the starting point');
  await click('undo-change', 'undo-change');
  assert.deepEqual(await settings(), [200, 160, 95], 'undo returns to the exact starting point');
  await move('eye', 210);
  await move('divider', 195);
  assert.match(await option('position'), /Move left 50 cm/u, 'a high eye reverses the effect of moving left');
  await click('adjust-position');
  assert.deepEqual(await settings(), [150, 210, 195]);
  assert.equal(await text('.maphead .tag'), 'Blocked');
  assert.match(await option('position'), /Move right 5 cm/u);
  await click('undo-change', 'origin-floor');
  assert.match(await text('.choices'), /Floor origin ignores eye height/u);
  await move('position', 270);
  await move('divider', 25);
  assert.match(await option('position'), /Move left 5 cm/u);
  await click('adjust-position');
  assert.deepEqual(await settings(), [265, 210, 25]);
  await click('reset', 'try-frames');
  assert.equal(await expanded(), false);
  assert.equal(await evaluate('document.querySelector(".choices button")'), null, 'missing frames cannot produce geometry advice');
  await click('camera');
  assert.equal(await expanded(), true);
  await click('go-services', 'edge', 'go-room');
  assert.equal(await expanded(), false, 'stopping the controller hides suggestions');
  await click('go-services', 'edge', 'go-room');
  await click('adjust-divider', 'advance-deadline', 'manual-off', 'adjust-divider');
  assert.match(await text('.info .data'), /Zone demand\s*On\s*Desired\s*Off\s*Reported\s*Off/u);
  await click('undo-change');
  assert.equal(await text('.maphead .tag'), 'Blocked');
  await click('toggle-changes');

  await click('reset');
  assert.equal(await evaluate('!!document.querySelector("#position")'), true, 'move the observer in the room');
  await click('view-section');
  await move('eye', 110);
  await move('divider', 130);
  assert.equal(await text('.maphead .tag'), 'Blocked', 'touching the top edge blocks the ray');
  assert.equal(await move('position', 190, 165, 100), true, 'keep the slider focused during a drag');
  assert.equal(await text('.maphead .tag'), 'Clear');
  assert.match(await text('.art'), /1\.00 m/);
  assert.equal(await shortcut('z', {ctrlKey:true, altKey:true}), true, 'ignore unrelated shortcuts');
  assert.equal(await shortcut('z', {ctrlKey:true}), false);
  assert.equal(await value('position'), 200, 'one undo for the entire drag');
  assert.equal(await evaluate('document.activeElement.id'), 'position');
  assert.equal(await shortcut('z', {metaKey:true, shiftKey:true}), false);
  assert.equal(await value('position'), 100);
  await click('undo', 'view-plan');
  assert.equal(await disabled('redo'), false, 'switching views keeps the redo branch');
  await move('position', 205, 200);
  assert.equal(await disabled('redo'), false, 'moving back to the same blocked position is a no-op');
  await click('near-clear');
  assert.equal(await disabled('redo'), true, 'a new edit replaces the redo branch');
  assert.equal(await value('divider'), 125);
  await click('near-blocked');
  assert.equal(await value('divider'), 130);
  assert.equal(await text('.maphead .tag'), 'Blocked');
  await click('tick-500', 'pin');
  const original = await text('.time');
  await click('advance-deadline');
  assert.match(await text('.info .data'), /Desired\s*Off\s*Reported\s*Off/);
  const [before, after] = await comparison();
  assert.equal(before['Desk zone'], 'Hold 0.5s');
  assert.equal(after['Desk zone'], 'Released');
  assert.equal(after.Time, '1.0s');
  await click('restore-pin', 'go-lights');
  await toggle('other');
  await click('advance-deadline');
  const [, reading] = await comparison();
  assert.equal(reading['Desk zone'], 'Released');
  assert.equal(reading.Desired, 'On', 'the reading zone still calls for this lamp');
  await click('restore-pin', 'go-room');
  assert.equal(await text('.time'), original, 'restore the log and the pending deadline');
  await click('cancel-deadline');
  assert.match(await text('.time'), /off cancelled/);
  assert.match(await text('.info .data'), /Desired\s*On\s*Reported\s*On/);
  await click('undo');
  assert.equal(await text('.time'), original);
  await click('redo');
  assert.match(await text('.time'), /off cancelled/);
  assert.match(await text('.figcap'), /Pinned ray/);
  await click('toggle-comparison');
  await move('eye', 210);
  assert.equal(await evaluate('document.querySelector(".comparison table").hidden'), true);
  await click('toggle-comparison', 'replace-pin');
  assert.equal((await comparison())[0].Origin, '2.10 m');
  assert.equal(await disabled('restore-pin'), true);
  await move('position', 300);
  assert.equal(await value('position'), 270);
  await click('near-blocked');
  assert.equal(await value('divider'), 205, 'high eyes use the far top corner of the desk zone');
  await click('near-clear');
  assert.equal(await value('divider'), 200);
  await click('origin-floor', 'near-blocked');
  assert.equal(await value('divider'), 25);
  assert.equal(await evaluate('document.getElementById("eye").disabled'), true);
  await click('near-clear');
  assert.equal(await value('divider'), 20);
  assert.equal(await text('.maphead .tag'), 'Clear');
  await click('pin');
  assert.equal(await evaluate('document.querySelector(".comparison")'), null);

  await click('reset');
  assert.equal(await example('Low eye'), 'Low eye');
  assert.equal(await text('.maphead .tag'), 'Blocked');
  assert.equal(await example('Step back 1 m'), 'Step back 1 m');
  assert.equal(await text('.maphead .tag'), 'Clear');
  await click('pin', 'manual-on');
  assert.match(await text('.comparison'), /Control · Auto → Force on/, 'explain an override even with identical output');
  await click('undo', 'go-sensors');
  await toggle('camera');
  await click('go-room');
  assert.equal(await disabled('near-clear'), true);
  assert.equal(await disabled('near-blocked'), true);
  assert.match(await text('.figcap'), /No ray/);
  assert.doesNotMatch(await text('.figcap'), /Pinned ray/);
  const [, missing] = await comparison();
  assert.equal(missing.Clearance, 'Unknown');
  assert.equal(missing['Desk zone'], 'Hold 6.0s');
  await example('High partition');
  assert.equal(await text('.maphead .tag'), 'Unknown', 'examples never supply missing evidence');
  await click('go-history', 'advance-deadline');
  const [, expired] = await comparison();
  assert.equal(expired.Time, '6.0s');
  assert.equal(expired.Reported, 'Off');
  await click('restore-pin', 'go-lights');
  await toggle('feedback');
  await click('manual-off', 'replace-pin');
  await toggle('feedback');
  assert.equal((await comparison())[1].Reported, 'Off');
  await click('restore-pin');
  const pending = (await comparison())[1];
  assert.equal(pending.Reported, 'On · last known');
  assert.equal(pending.Desired, 'Off');
  assert.match(await text('main'), /Simulated requests sent\s*1\b/);
  await click('manual-on');
  assert.equal((await comparison())[1].Reported, 'On · last known', 'a reversal cannot confirm a missing report');
  assert.match(await text('main'), /Waiting for report/);
  assert.match(await text('main'), /Simulated requests sent\s*2\b/);
  await click('undo');
  assert.deepEqual((await comparison())[1], pending);
  await click('redo');
  await toggle('other');
  assert.equal((await comparison())[1].Reported, 'On · last known');
  assert.match(await text('main'), /Simulated requests sent\s*2\b/, 'no duplicate while waiting');
  await toggle('feedback');
  assert.equal((await comparison())[1].Reported, 'On');
  assert.match(await text('main'), /In sync/);
  await click('restore-pin');
  assert.deepEqual((await comparison())[1], pending, 'the pin keeps the original unconfirmed request');
  await click('reset', 'undo');
  assert.deepEqual((await comparison())[1], pending, 'reset keeps the pin and can be undone');
  assert.equal(await shortcut('y', {ctrlKey:true}), false);
  const [, reset] = await comparison();
  assert.equal(reset.Time, '0.0s');
  assert.equal(reset.Desired, 'On');

  await click('go-setup', 'next', 'go-room', 'restore-pin', 'go-setup');
  assert.match(await text('main'), /1 \/ 5/, 'the setup draft is independent of the pin');
  await click('reset', 'go-services', 'mode-shadow', 'go-room');
  await click('near-blocked', 'advance-deadline');
  const [, shadow] = await comparison();
  assert.equal(shadow.Desired, 'Off');
  assert.equal(shadow.Reported, 'On');
  await click('go-lights');
  assert.match(await text('main'), /Simulated requests sent\s*0\b/);
  await click('go-services', 'link', 'mode-active', 'edge', 'go-room');
  const [, offline] = await comparison();
  assert.equal(offline.Desired, 'Unknown');
  assert.equal(offline.Reported, 'Unavailable');
  for (const width of [320, 660, 950, 1200]) {
    win.setContentSize(width, 760);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    assert.equal(await evaluate('innerWidth'), width);
    const overflow = await evaluate(`Array.from(document.querySelectorAll(
      'body, header, nav, main, .study-tools, .comparison, .map, .laboratory, .limit, .time'))
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName)`);
    assert.deepEqual(overflow, [], 'study layout with unavailable services at width ' + width);
  }

  await click('pin', 'reset', 'tick-1000', 'try-block', 'tick-500', 'pin');
  assert.match(await text('.forecast'), /Desk hold · 0\.5s left/);
  assert.match(await text('.forecast'), /Counter blocked at \+1\.0s · Deadline \+2\.0s/);
  assert.equal(await evaluate('document.querySelector(".forecast progress").position'), 0.5);
  assert.deepEqual(await outcomes(), [
    {'Try an outcome':'Wait to deadline', Time:'+2.0s', 'Desk zone':'Released', Desired:'Off', Reported:'Off', 'New requests':'Off'},
    {'Try an outcome':'Clear at deadline', Time:'+2.0s', 'Desk zone':'Active', Desired:'On', Reported:'On', 'New requests':'None'},
    {'Try an outcome':'Clear 0.5s late', Time:'+2.5s', 'Desk zone':'Active', Desired:'On', Reported:'On', 'New requests':'Off → On'},
  ]);
  const description = id => evaluate(`document.querySelector('[data-act="${id}"]')
    .getAttribute('aria-describedby').split(' ').map(key => document.getElementById(key).textContent).join(' ')`);
  assert.match(await description('late-deadline'), /Desk zone Active.*Desired On.*Reported On.*New requests Off then On/,
    'keyboard users can hear the prediction without navigating the table');
  const hold = await text('.time');
  assert.equal(await disabled('restore-pin'), true, 'computing previews leaves the study untouched');
  await click('toggle-changes');
  assert.equal(await evaluate(`new Promise(resolve => {
    let changes = 0;
    const observer = new MutationObserver(records => changes += records.length);
    observer.observe(document.body, {attributes:true, childList:true, characterData:true, subtree:true});
    setTimeout(() => {observer.disconnect(); resolve(changes)}, 600);
  })`), 0, 'no redraws even when wall time passes the simulated deadline');
  assert.equal(await text('.time'), hold);
  await click('toggle-changes');
  assert.equal(await trial('late-deadline'), 'Off → On');
  assert.match(await text('.time'), /Off → On/);
  await click('go-history');
  assert.match(await text('.ledger'), /\+2\.0s\s*Sent a simulated off request/);
  assert.match(await text('.ledger'), /\+2\.5s\s*Sent a simulated on request/);
  assert.match(await text('main'), /Light requests\s*2\b/);
  await click('undo', 'go-room');
  assert.equal(await text('.time'), hold, 'both decisions are one undoable experiment');
  assert.equal(await disabled('redo'), false);
  await click('compare-timing');
  assert.equal(await evaluate('document.activeElement.id'), 'desk-deadline');
  assert.equal(await disabled('redo'), false, 'jumping to the preview preserves redo');
  await click('redo', 'restore-pin');
  assert.equal(await trial('cancel-deadline'), 'None');
  await click('undo');
  assert.equal(await trial('advance-deadline'), 'Off');

  await click('reset');
  await example('Step back 1 m');
  await click('try-block', 'tick-500', 'try-clear');
  assert.deepEqual(await outcomes(), [], 'clearing early cancels the pending release');
  assert.equal((await comparison())[1].Time, '0.5s');
  assert.equal(await value('position'), 100);
  assert.equal(await value('eye'), 110);
  await click('try-frames', 'tick-500', 'camera');
  assert.equal(await text('.maphead .tag'), 'Clear', 'resuming frames uses the existing room');
  assert.equal((await comparison())[1].Time, '1.0s');
  assert.equal(await value('position'), 100);
  await click('go-sensors');
  await toggle('landmarks');
  assert.match(await text('.forecast'), /Eye estimate lost at \+1\.0s · Deadline \+7\.0s/);
  await click('go-history', 'advance-deadline', 'landmarks');
  assert.equal((await comparison())[1]['Desk zone'], 'Active');
  assert.match(await text('main'), /Light requests\s*2\b/);

  await click('reset', 'try-frames');
  assert.equal(await evaluate('document.activeElement.id'), 'desk-deadline');
  assert.equal((await comparison())[1].Time, '0.0s', 'starting a hold does not advance time');
  await click('tick-1000', 'go-history');
  assert.match(await text('.forecast'), /Camera frames lost at \+0\.0s · Deadline \+6\.0s/);
  assert.equal(await evaluate('document.querySelector(".forecast progress").position'), 1 / 6);
  await click('go-room');
  await example('High partition');
  await click('go-sensors');
  await toggle('camera');
  assert.match(await text('.forecast'), /Camera frames lost at \+0\.0s · Deadline \+6\.0s/,
    'switching from missing evidence to a blocked ray does not shorten the hold');
  await click('replace-pin', 'go-history', 'tick-1000', 'restore-pin');
  assert.equal(await trial('late-deadline'), 'Off → On');
  assert.match(await text('.ledger'), /\+6\.0s\s*Desk zone released/);
  assert.equal((await comparison())[1].Time, '6.5s');
  await click('undo', 'go-room', 'reset', 'try-block', 'go-sensors');
  await toggle('landmarks');
  assert.match(await text('.forecast'), /Counter blocked at \+0\.0s · Deadline \+1\.0s/,
    'lost evidence does not extend a pending counter hold');
  await click('go-services', 'edge');
  assert.deepEqual(await outcomes(), [], 'no stale forecasts when the controller is stopped');
  await click('tick-1000', 'edge');
  assert.equal((await comparison())[1]['Desk zone'], 'Released');
  assert.deepEqual(await outcomes(), []);

  await click('reset', 'go-lights');
  await toggle('feedback');
  await click('go-room', 'try-block', 'replace-pin');
  assert.equal((await outcomes())[0].Reported, 'On · last known');
  assert.equal((await outcomes())[2].Reported, 'On · last known');
  assert.match(await description('late-deadline'), /Reported On · last known/);
  assert.equal(await trial('late-deadline'), 'Off → On');
  assert.match(await text('.info .data'), /Waiting for report/);
  await click('undo', 'go-lights');
  await toggle('other');
  assert.equal(await trial('advance-deadline'), 'None');
  assert.equal((await comparison())[1].Desired, 'On');
  await click('undo', 'manual-off');
  assert.equal(await trial('late-deadline'), 'None');
  assert.equal((await comparison())[1].Desired, 'Off');
  await click('restore-pin', 'go-services', 'bridge');
  assert.equal((await outcomes())[0].Reported, 'Unavailable');
  assert.equal(await trial('advance-deadline'), 'None');
  await click('restore-pin', 'mode-shadow');
  assert.equal((await outcomes())[0].Desired, 'Off');
  assert.equal((await outcomes())[0].Reported, 'On');
  assert.equal(await trial('advance-deadline'), 'None');
  await click('restore-pin', 'go-room', 'toggle-changes');
  for (const width of [320, 460, 660, 930, 1200]) {
    win.setContentSize(width, 760);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const overflow = await evaluate(`Array.from(document.querySelectorAll(
      'body, .limit, .choices, .options, .option, .time, .forecast, .forecast table, .forecast th, .forecast td, .forecast button'))
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.tagName)`);
    assert.deepEqual(overflow, [], 'deadline preview with withheld reports at width ' + width);
  }

  await click('toggle-changes', 'pin', 'reset', 'go-history');
  await evaluate(`(() => {
    for (let i = 0; i < 35; i++) document.querySelector('[data-act="tick-500"]').click();
    for (let i = 0; i < 32; i++) document.querySelector('[data-act="undo"]').click();
  })()`);
  assert.equal(await disabled('undo'), true, 'undo history stays bounded');
  assert.match(await text('main'), /\+1\.5s/);
  assert.equal(await disabled('redo'), false);
  console.log('Study geometry, pinning, timing experiments, history, evidence, reports, Shadow, keyboard and layout checks passed.');
};
