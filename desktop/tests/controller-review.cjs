'use strict';
const assert = require('node:assert/strict');

function installControllerProbe() {
  const workspace = window.workspaceProbe;
  const probe = window.controllerTrial = {
    deadline: Date.now() + 60_000, pending: Promise.withResolvers(), reads: 0, calls: [],
    restore() { window.workspaceProbe = workspace; delete window.controllerTrial; },
  };
  let property;
  window.workspaceProbe = {
    ...workspace,
    async setupEdge(home, code, endpoint, expiresAtMs) {
      if (home !== property.page.home || endpoint !== 'https://127.0.0.1:7341') throw new Error('Wrong controller target.');
      if (code === 'REPLACEMENT-CODE') {
        if (expiresAtMs !== undefined) throw new Error('The replacement inherited the generated deadline.');
        throw new Error('Setup cancelled.');
      }
      const generated = code.trim().toUpperCase() === 'ONE-TIME-CODE';
      if (!generated && code !== 'MANUAL-CODE') throw new Error('Unexpected pairing code.');
      probe.calls.push({generated, expiresAtMs});
    },
    async request(input) {
      if (input.key !== 'overview') {
        const result = await workspace.request(input);
        if (input.key === 'edge') property = result;
        if (input.key === 'pair') result.page.expiresAtMs = probe.deadline;
        return result;
      }
      if (input.home !== property.page.home || input.target || Object.keys(input.fields).length) {
        throw new Error('Retry must only read the current property.');
      }
      probe.reads++;
      if (probe.reads === 1) {
        await probe.pending.promise;
        return {...property, page:{...property.page, failed:true, description:'Coordinator unavailable.'}};
      }
      if (probe.reads === 2 || probe.reads === 4) throw new Error('Connection interrupted.');
      return property;
    },
  };
}

module.exports = async function controllerReview({evaluate, until, visible, click, nav, action, write, submit, text}) {
  // The real preload must carry the deadline through IPC, before any property or Docker access.
  for (const deadline of [0, 'invalid', null]) {
    const reason = await evaluate(`window.lumen.setupEdge('unselected', 'TEST-CODE', 'https://127.0.0.1:7341',
      ${JSON.stringify(deadline)}).then(() => '', error => error.message)`);
    assert.match(reason, /pairing code.*expir/iu);
    assert.doesNotMatch(reason, /TEST-CODE/u);
  }
  const receipt = async () => {
    assert.equal(await evaluate('!!document.querySelector("dialog, .sensitive, [name=code], [data-action=setupEdge], [data-action=pair]")'),
      false, 'a confirmed controller must retire both the code and its setup actions before the overview read finishes');
    assert.doesNotMatch(await text(), /ONE-TIME-CODE|MANUAL-CODE|REPLACEMENT-CODE|One-time pairing code/iu);
    assert.equal(await evaluate('document.querySelector(".workspace h1").innerText'), 'Controller setup complete');
    assert.equal(await evaluate('document.querySelector(".workspace .description").innerText'), 'Controller paired and bound to this computer.');
  };
  await evaluate('(' + installControllerProbe.toString() + ')()');
  try {
    await nav('Controller');
    await action('pair');
    await action('setupEdge');
    await write('dialog [name=code]', 'REPLACEMENT-CODE');
    await submit();
    await visible('dialog [role=alert]');
    assert.equal(await evaluate('document.querySelector("dialog [role=alert]").innerText'), 'Setup cancelled.');
    assert.equal(await evaluate('window.controllerTrial.reads'), 0, 'cancellation must not trigger an overview refresh');
    await write('dialog [name=code]', ' one-time-code ');
    await submit();
    await until(() => evaluate('window.controllerTrial.reads === 1 && !document.querySelector("dialog")'), 'pending overview after setup');
    await receipt();
    assert.ok(await evaluate('window.controllerTrial.calls[0].generated && window.controllerTrial.calls[0].expiresAtMs === window.controllerTrial.deadline'));
    await evaluate('window.controllerTrial.pending.resolve()');
    await visible('.banner [data-action=overview]');
    await receipt();
    assert.match(await text(), /Overview refresh failed\. Coordinator unavailable/u);
    await click('.banner [data-action=overview]');
    await until(async () => (await text()).includes('Connection interrupted.'), 'interrupted overview retry');
    await receipt();
    assert.equal(await evaluate('document.querySelector(".banner [data-action=overview]")?.innerText'), 'Retry overview');
    await click('.banner [data-action=overview]');
    await visible('.room');
    assert.deepEqual(await evaluate('[window.controllerTrial.reads, window.controllerTrial.calls.length]'), [3, 1]);

    await nav('Controller');
    await action('setupEdge');
    await write('dialog [name=code]', 'MANUAL-CODE');
    await submit();
    await visible('.banner [data-action=overview]');
    await receipt();
    assert.match(await text(), /Overview refresh failed\. Connection interrupted/u);
    assert.ok(await evaluate('!window.controllerTrial.calls[1].generated && window.controllerTrial.calls[1].expiresAtMs === undefined'));
    await click('.banner [data-action=overview]');
    await visible('.room');
    assert.deepEqual(await evaluate('[window.controllerTrial.reads, window.controllerTrial.calls.length]'), [5, 2]);
  } finally {
    await evaluate('window.controllerTrial.restore()');
  }
};
