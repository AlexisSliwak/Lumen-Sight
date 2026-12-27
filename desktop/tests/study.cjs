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
  const comparison = () => evaluate(`Array.from(document.querySelectorAll('.comparison tbody tr'), row => {
    const headers = document.querySelectorAll('.comparison thead th');
    return Object.fromEntries(Array.from(row.cells, (cell, i) => [headers[i].textContent, cell.textContent]));
  })`);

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

  await click('pin', 'reset', 'go-history');
  await evaluate(`(() => {
    for (let i = 0; i < 35; i++) document.querySelector('[data-act="tick-500"]').click();
    for (let i = 0; i < 32; i++) document.querySelector('[data-act="undo"]').click();
  })()`);
  assert.equal(await disabled('undo'), true, 'undo history stays bounded');
  assert.match(await text('main'), /\+1\.5s/);
  assert.equal(await disabled('redo'), false);
  console.log('Study geometry, pinning, history, evidence, reports, Shadow, keyboard and layout checks passed.');
};
