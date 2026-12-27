'use strict';
const assert = require('node:assert/strict');
const {dialog} = require('electron');

// Keep the test independent of installed Docker engines and keyrings. Railway
// still exercises the actual preload and native confirmation with fake HTTP.
async function mount(evaluate) {
  await evaluate(`window.serviceFixture = {
    ...window.lumen,
    reads: {local:0, railway:0},
    actions: [],
    changes: [],
    hold: {local:Promise.withResolvers(), railway:Promise.withResolvers()},
    async inspect(provider) {
      this.reads[provider]++;
      await this.hold[provider].promise;
      if (provider === 'railway') return window.lumen.inspect(provider);
      if (this.localError) throw new Error('Check Docker and refresh.');
      return this.local ?? {
        provider, connected: true, identity: 'fixture/engine/project', name: 'This computer',
        components: [{id:'coordinator', name:'Coordinator', status:'running', health:'unhealthy',
          revision:'123456789abc/running/unhealthy/', operations:[]}],
      };
    },
    async operate(provider, ...args) {
      if (provider === 'railway') return window.lumen.operate(provider, ...args);
      this.changes.push(args);
      await this.pendingChange?.promise;
      throw new Error('Restart was accepted, but the status check failed. Refresh Services.');
    },
  }; true`);
  const {outputFiles} = require('esbuild').buildSync({
    stdin: {loader:'tsx', resolveDir:__dirname, contents:`
      import {createRoot} from 'react-dom/client';
      import {Services, useServiceDesk} from '../src/services-panel';
      function Fixture() {
        const desk = useServiceDesk();
        window.serviceFixture.clear = desk.clear;
        return <Services owner={!!window.serviceFixture.owner} home="test-home"
          act={action => window.serviceFixture.actions.push(action.key)} desk={desk}/>;
      }
      const container = document.createElement('div');
      const scroll = document.querySelector('.scroll');
      const application = scroll.querySelector('.settings-page');
      if (application) application.style.display = 'none';
      scroll.prepend(container);
      const root = createRoot(container);
      root.render(<Fixture/>);
      window.unmountServices = () => {
        root.unmount();
        container.remove();
        application?.style.removeProperty('display');
      };
    `},
    bundle:true, platform:'browser', write:false, format:'iife', jsx:'automatic', minify:true,
    loader:{'.css':'empty'}, define:{'window.lumen':'window.serviceFixture'},
  });
  await evaluate(outputFiles[0].text);
}

module.exports = async function serviceInspection({evaluate, until, visible, click, screenshot}) {
  const original = globalThis.fetch;
  const confirm = dialog.showMessageBox;
  let offline = false;
  let deploymentCount = 27;
  let status = 'FAILED';
  let renamed = false;
  let environment = 'staging';
  const calls = [];
  const auth = Promise.withResolvers();
  const cancel = Promise.withResolvers();
  globalThis.fetch = async (_url, options) => {
    const {query} = JSON.parse(options.body);
    calls.push(query);
    if (offline) throw new Error('private response');
    if (query.includes('projectToken')) {
      await auth.promise;
      return Response.json({data:{projectToken:{projectId:'sandbox', environmentId:environment}}});
    }
    const edges = Array.from({length:deploymentCount}, (_, i) => ({node:{
      id:'stage-' + i, serviceName:renamed && i === 0 ? 'New name' : 'Worker ' + i,
      latestDeployment:{id:renamed && i === 1 ? 'replacement' : 'deploy-' + i, status:i === 26 ? status : 'SUCCESS'},
    }}));
    return Response.json({data:{environment:{id:environment, name:'Staging', serviceInstances:{edges}}}});
  };
  const computer = '.services-page .tabs button:first-child:enabled';
  const railway = '.services-page .tabs button:last-child:enabled';
  const text = () => evaluate('document.querySelector(".services-page").innerText');
  const filter = query => evaluate(`(() => {
    const field = document.querySelector('[aria-label="Filter services"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(query)});
    field.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  const count = n => until(() => evaluate(`document.querySelectorAll('.service-entry').length === ${n}`), n + ' services');
  const refresh = '.services-page > .row:first-child button:enabled';
  const checkAgain = '[aria-label="Review navigation"] button:first-child:enabled';
  const pin = '.services-page [aria-label="Pin check"]';
  const clearPin = '.services-page [aria-label="Clear pin"]';
  const comparison = '[aria-label="Pinned service check"]';
  const changesOnly = comparison + ' button';
  const focused = selector => until(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`), selector + ' focus');
  async function inspectLocal(health, button = refresh) {
    const entries = ['Coordinator','Secure gateway','PostgreSQL','Redis','World archive'].map((name, i) => {
      const id = ['coordinator','gateway','postgres','redis','minio'][i];
      return {id, name, status:health ? 'running' : 'not started', health:health?.[id] ?? (health ? 'healthy' : ''),
        revision:health ? '123456789ab' + i + '/running/' : 'absent', operations:health ? ['restart','stop'] : ['start']};
    });
    const list = {provider:'local', connected:true, identity:'fixture/engine/project', name:'This computer',
      detail:'Docker Compose · Local coordinator on 127.0.0.1:8787',
      components:[{id:'stack', name:'Private stack', status:(health ? 5 : 0) + ' of 5 running', health:'',
        revision:'test', operations:health ? ['stop'] : ['start']}, ...entries,
        {id:'edge', name:'Lighting controller', status:'setup needed', health:'', revision:'absent', operations:[]},
        {id:'worker', name:'Inference worker', status:'setup needed', health:'', revision:'absent', operations:[]}]};
    await evaluate(`window.serviceFixture.local = ${JSON.stringify(list)}; true`);
    await click(button);
    await visible(refresh);
  }
  try {
    await mount(evaluate);
    await visible('.services-page .working');
    assert.equal(await evaluate('!!document.querySelector(".services-page .tabs button:last-child:enabled")'),
      true, 'a slow local check cannot block Railway');
    await click(railway);
    await until(() => evaluate('window.serviceFixture.reads.railway === 1'), 'concurrent provider reads');
    await click(computer);
    await click(railway);
    assert.deepEqual(await evaluate('window.serviceFixture.reads'), {local:1, railway:1});
    await evaluate('window.serviceFixture.hold.railway.resolve()');
    await visible('.link-form button:enabled');
    await evaluate('window.serviceFixture.hold.local.resolve()');
    await until(async () => (await text()).includes('Link a project token'), 'preserve selected provider');
    assert.doesNotMatch(await text(), /Coordinator/);
    await click(computer);
    await visible('.service-details');
    await click('.service-details summary');
    assert.equal(await evaluate('document.querySelector(".service-details textarea").value'),
      'docker --context fixture logs --tail 50 --timestamps 123456789abc');
    await inspectLocal();
    await until(async () => (await text()).includes('Before you start'), 'first start prerequisites');
    await screenshot('service-setup', 800, 560);
    await click('.service-checks button');
    assert.deepEqual(await evaluate('window.serviceFixture.actions'), ['guide']);
    await inspectLocal({gateway:'starting', postgres:'unhealthy'});
    await until(async () => (await text()).includes('3 of 5 stack services healthy'), 'health separate from running count');
    assert.match(await text(), /5 of 5 running/);
    const beforePin = await evaluate('window.serviceFixture.reads.local');
    await click(pin);
    await visible(comparison);
    assert.match(await text(), /Changes only · 0/);
    await click(changesOnly);
    await count(0);
    assert.match(await text(), /Refresh to compare another check/);
    await click(changesOnly);
    assert.equal(await evaluate('window.serviceFixture.reads.local'), beforePin, 'pinning reuses the displayed check');
    await filter('coordinator');
    await count(1);
    const reads = await evaluate('window.serviceFixture.reads.local');
    await click('.service-checks button');
    await visible('.service-details[open]');
    await focused('.service-checks h3');
    assert.match(await text(), /Check 1 of 2/);
    assert.equal(await evaluate('document.querySelector(".service-entry h3").innerText'), 'PostgreSQL');
    await click('[aria-label="Next check"]');
    await visible('[aria-label="Docker log command for Secure gateway"]');
    await click('[aria-label="Previous check"]');
    await visible('[aria-label="Docker log command for PostgreSQL"]');
    assert.equal(await evaluate('window.serviceFixture.reads.local'), reads, 'guided review uses the existing inspection');
    await screenshot('service-checks', 800, 560);
    await inspectLocal({gateway:'unhealthy'}, checkAgain);
    await until(async () => (await text()).includes('No longer flagged'), 'a repair keeps the selected service');
    assert.equal(await evaluate('document.querySelector(".service-entry h3").innerText'), 'PostgreSQL');
    assert.match(await text(), /Since pin · running · unhealthy → running · healthy/);
    await click('[aria-label="Next check"]');
    await visible('[aria-label="Docker log command for Secure gateway"]');
    assert.deepEqual(await evaluate('window.serviceFixture.changes'), [], 'review and navigation never operate a service');
    await inspectLocal({gateway:'unhealthy', postgres:'unhealthy'}, checkAgain);
    await evaluate('window.serviceFixture.pendingChange = Promise.withResolvers(); true');
    await click('[aria-label="Restart Secure gateway"]');
    await click('[aria-label="Previous check"]');
    await visible('[aria-label="Docker log command for PostgreSQL"]');
    await evaluate('window.serviceFixture.pendingChange.resolve()');
    await visible('.services-page .notice[role=alert]');
    assert.match(await evaluate('document.querySelector(".service-checks").innerText'),
      /Restart · Secure gateway · Accepted · Status check failed/);
    assert.equal(await evaluate('document.querySelector(".service-details textarea, .service button:enabled")'), null);
    await evaluate('window.serviceFixture.hold.local = Promise.withResolvers(); true');
    await click(checkAgain);
    await visible('[aria-label="Review navigation"] button:first-child:disabled');
    assert.equal(await evaluate('document.querySelector(".service button:enabled")'), null);
    await evaluate('window.serviceFixture.hold.local.resolve()');
    await visible('[aria-label="Docker log command for PostgreSQL"]');
    await click('[aria-label="Next check"]');
    await visible('[aria-label="Docker log command for Secure gateway"]');
    assert.deepEqual(await evaluate('window.serviceFixture.changes'),
      [['fixture/engine/project','gateway','123456789ab1/running/','restart']], 'a status retry never repeats an accepted restart');
    await evaluate('window.serviceFixture.localError = true');
    await click(checkAgain);
    await visible('.services-page .notice[role=alert]');
    assert.match(await text(), /Last known/);
    assert.equal(await evaluate('document.querySelector(".service-details textarea, .service button:enabled")'), null);
    await click('[aria-label="Back to service list"]');
    await focused('[aria-label="Filter services"]');
    assert.equal(await evaluate('document.querySelector(\'[aria-label="Filter services"]\').value'), 'coordinator');
    assert.equal(await evaluate('document.querySelector(".service-checks")'), null, 'stale readings cannot suggest a next step');
    assert.match(await text(), /Last known · 1 changed/);
    await click(changesOnly);
    await count(0);
    await filter('gateway');
    await count(1);
    assert.equal(await evaluate('document.querySelector(".service-details textarea, .service button:enabled")'), null);
    await click(changesOnly);
    await filter('edge');
    await until(async () => (await text()).includes('Lighting controller'), 'stale controller row');
    assert.equal(await evaluate('document.querySelector(".service button")'), null, 'setup stays Owner-only');
    await evaluate('window.serviceFixture.owner = true');
    await click(refresh);
    await visible('.service button:disabled');
    await evaluate('window.serviceFixture.localError = false');
    await inspectLocal({});
    await until(async () => (await text()).includes('5 of 5 stack services healthy'), 'all mandatory services healthy');
    await visible('.service button:enabled');
    await click('.service-checks button');
    assert.deepEqual(await evaluate('window.serviceFixture.actions'), ['guide','account']);
    assert.equal(await evaluate('window.serviceFixture.changes.length'), 1);
    await filter('');
    await click(changesOnly);
    await count(2);
    await filter('starting');
    await count(1);
    assert.equal(await evaluate('document.querySelector(".service-entry h3").innerText'), 'Secure gateway',
      'the pinned status stays searchable after a repair');
    await filter('');
    await click(refresh);
    await visible(refresh);
    await count(2);
    assert.match(await text(), /Since pin · running · starting → running · healthy/);
    await evaluate('document.querySelector(".service-inventory").scrollIntoView()');
    await screenshot('service-comparison', 800, 560);
    await click(clearPin);
    await count(7);
    assert.equal(await evaluate('document.querySelector(".service-comparison, .service-change")'), null);
    await click(pin);
    await visible(comparison);
    await click(railway);
    await until(async () => (await text()).includes('Link a project token'), 'disconnected Railway');
    assert.equal(await evaluate('document.querySelector(".service-comparison")'), null);
    await visible('.link-form button:enabled');
    await evaluate('document.querySelector(".link-form [name=token]").value="fixture-railway-token"');
    await click('.link-form button:enabled');
    await until(() => calls.length === 1, 'token verification');
    assert.equal(await evaluate('document.querySelectorAll(".services-page .tabs button:enabled").length'), 0);
    auth.resolve();
    await until(() => evaluate('!!document.querySelector(".services-page .service-inventory, .services-page .notice")'),
      'Railway inspection response');
    assert.equal(await evaluate('document.querySelector(".services-page .notice")?.innerText'), undefined);
    assert.equal(await evaluate('document.querySelectorAll(".service-entry").length'), 25);
    assert.equal(calls.length, 2);
    await click('.service-checks button');
    await count(1);
    assert.match(await text(), /Worker 26/);
    assert.match(await text(), /Deployment · deploy-26/);
    assert.doesNotMatch(await text(), /fixture-railway-token|docker --context/);
    await click('[aria-label="Back to service list"]');
    await count(25);
    await click('[aria-label="Service pages"] button:last-child');
    await count(2);
    await click('.service-checks button');
    await focused('.service-checks h3');
    await evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}))');
    await focused('.service-checks button');
    await count(2);
    assert.match(await text(), /Page 2 of 2/);
    await filter('  STAGE-26 failed DEPLOY-26  ');
    await count(1);
    await click('.service-details summary');
    assert.match(await text(), /sandbox\/staging/);
    assert.match(await text(), /Deployment · deploy-26/);
    assert.doesNotMatch(await text(), /fixture-railway-token|docker --context/);
    await filter('does-not-exist');
    await count(0);
    await click('.service-inventory .card button');
    await count(25);
    await click('.service-inventory button[aria-pressed=false]');
    await count(1);
    assert.match(await text(), /Worker 26/);
    assert.equal(calls.length, 2, 'filtering and paging never query the provider');
    await screenshot('railway-review', 800, 560);
    let review;
    dialog.showMessageBox = async (_win, options) => {review = options; return cancel.promise;};
    await click('[aria-label="Redeploy Worker 26"]');
    await until(() => !!review, 'redeploy confirmation');
    assert.equal(await evaluate('document.querySelectorAll(".services-page .tabs button:enabled, .service button:enabled").length'), 0);
    cancel.resolve({response:0});
    await until(async () => (await text()).includes('cancelled'), 'cancelled redeploy receipt');
    assert.match(review.message, /Redeploy Worker 26/);
    assert.equal(review.defaultId, 0);
    assert.equal(await evaluate('!!document.querySelector(".service button:enabled")'), true);
    assert.doesNotMatch(await text(), /Last known/);
    await click('.services-page > .row button:enabled');
    await visible('.service button:enabled');
    await click('.service-checks button');
    await focused('.service-checks h3');
    deploymentCount = 26;
    await click(checkAgain);
    await until(async () => (await text()).includes('Service no longer listed'), 'removed deployment');
    await count(0);
    assert.doesNotMatch(await text(), /Redeploy Worker 26|deploy-26/);
    deploymentCount = 27;
    await click(checkAgain);
    await visible('[aria-label="Redeploy Worker 26"]');
    assert.match(await text(), /Deployment · deploy-26/);
    deploymentCount = 0;
    await click(checkAgain);
    await count(0);
    await click('[aria-label="Back to service list"]');
    await focused('[aria-label="Service status"]');
    assert.match(await text(), /environment returned no services/);
    await click(pin);
    await visible(comparison);
    deploymentCount = 27;
    await click(refresh);
    await visible('[aria-label="Redeploy Worker 26"]');
    assert.match(await text(), /27 newly listed/, 'an initially empty Railway environment can be compared');
    await click(clearPin);
    await visible(pin);
    await click(pin);
    await visible(comparison);
    deploymentCount = 0;
    await click(refresh);
    await visible(refresh);
    await until(async () => (await text()).includes('27 no longer listed'), 'the last service disappeared');
    await click(changesOnly);
    await count(25);
    assert.equal(await evaluate('document.querySelector(".service-entry button, .service-details")'), null,
      'a missing deployment has neither actions nor log targets');
    assert.doesNotMatch(await text(), /deploy-|fixture-railway-token/);
    await click('[aria-label="Service pages"] button:last-child');
    await count(2);
    assert.match(await text(), /Worker 26/);
    deploymentCount = 28;
    renamed = true;
    await click(refresh);
    await visible(refresh);
    await count(3);
    assert.match(await text(), /2 changed · 1 newly listed/);
    assert.match(await text(), /Since pin · new deployment/);
    assert.match(await text(), /Since pin · newly listed/);
    const comparisonCalls = calls.length;
    await filter('Worker 0');
    await count(1);
    assert.match(await text(), /New name/);
    assert.match(await text(), /Since pin · was Worker 0/);
    assert.equal(calls.length, comparisonCalls, 'searching the earlier name does not query Railway');
    await filter('');
    await evaluate('document.querySelector(".service-inventory").scrollIntoView()');
    await screenshot('railway-comparison', 800, 560);
    environment = 'other';
    renamed = false;
    deploymentCount = 27;
    await click(refresh);
    await visible(refresh);
    await count(25);
    assert.equal(await evaluate('document.querySelector(".service-comparison, .service-change")'), null,
      'a different environment with identical service IDs and display name cannot inherit the pin');
    await click(pin);
    await visible(comparison);
    await click(computer);
    await visible('.services-page .provider h2');
    await until(async () => (await text()).includes('Private stack'), 'local inspection');
    assert.doesNotMatch(await text(), /Worker 26|deploy-26/);
    await visible(comparison);
    assert.match(await text(), /Changes only · 0/);
    offline = true;
    await click(railway);
    await visible('.services-page .notice[role=alert]');
    await count(25);
    await visible(comparison);
    assert.match(await text(), /Last known · success/i);
    assert.doesNotMatch(await text(), /private response/);
    assert.equal(await evaluate('document.querySelector(".service button:enabled")'), null);
    await click(changesOnly);
    await count(0);
    assert.match(await text(), /Refresh to compare another check/);
    await click(changesOnly);
    status = 'SUCCESS';
    offline = false;
    await click('.services-page .notice button:enabled');
    await visible('.service button:enabled');
    assert.match(await text(), /Changes only · 1/);
    await click('.service-activity summary');
    assert.match(await text(), /Worker 26 · failed → success/);
    assert.doesNotMatch(await text(), /Last known|fixture-railway-token|private response/);
    await click('.services-page .provider button.ghost');
    await visible('.link-form button:enabled');
    assert.equal(await evaluate('document.querySelector(".service-activity, .service-inventory, .service-comparison")'), null);
    assert.doesNotMatch(await text(), /Staging|Worker 26/);
    await evaluate('document.querySelector(".link-form [name=token]").value="fixture-reconnect"');
    await click('.link-form button:enabled');
    await visible(pin);
    assert.equal(await evaluate('document.querySelector(".service-comparison")'), null,
      'reconnecting the same project cannot restore a disconnected pin');
    await click(pin);
    await visible(comparison);
    assert.equal(calls.some(query => query.includes('mutation')), false, 'inspection never operates a deployment');
    await click(computer);
    await visible('.service-details');
    await visible('.services-page > .row:first-child button:enabled');
    await visible(comparison);
    await evaluate('window.serviceFixture.local = {...window.serviceFixture.local, identity:"different/engine/project"}; true');
    await click(refresh);
    await visible(pin + ':enabled');
    assert.equal(await evaluate('document.querySelector(".service-comparison")'), null, 'Docker identity changed');
    await click(pin);
    await visible(comparison);
    await evaluate('window.serviceFixture.hold.local = Promise.withResolvers(); true');
    await click('.services-page > .row:first-child button');
    await visible('.services-page .working');
    await visible(clearPin + ':disabled');
    await evaluate('window.serviceFixture.clear(); window.lumen.forgetRailway()');
    await until(() => evaluate('!document.querySelector(".services-page .working, .service-details")'), 'sign-out');
    await evaluate(`window.serviceFixture.hold.local.resolve();
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    assert.equal(await evaluate('document.querySelector(".service-inventory, .service-activity")'), null,
      'a read that finishes after sign-out must not repopulate state');
    await click('.services-page > .row:first-child button');
    await visible('.service-details');
    assert.equal(await evaluate('document.querySelector(".service-comparison")'), null, 'sign-out retired the local pin');
    await click(railway);
    await visible('.link-form button:enabled');
    assert.equal(await evaluate('document.querySelector(".service-comparison, .service-activity, .service-inventory")'), null,
      'losing access retires pins even for the provider that was not selected');
  } finally {
    auth.resolve();
    cancel.resolve({response:0});
    dialog.showMessageBox = confirm;
    globalThis.fetch = original;
    await evaluate('window.unmountServices?.(); delete window.unmountServices; delete window.serviceFixture');
    await evaluate('window.lumen.forgetRailway()');
  }
};

// Keep a real inspection and refresh in the update flow. The complete
// cross-provider suite runs in a separate profile with its own deadline.
module.exports.inspectWithInstaller = async function ({evaluate, visible, click}) {
  await mount(evaluate);
  try {
    await visible('.services-page .working');
    await evaluate('window.serviceFixture.hold.local.resolve()');
    await visible('.service-details');
    await click('.services-page [aria-label="Pin check"]');
    await click('.services-page > .row:first-child button:enabled');
    await visible('[aria-label="Pinned service check"]');
    await visible('.services-page > .row:first-child button:enabled');
    assert.equal(await evaluate('window.serviceFixture.reads.local'), 2);
  } finally {
    await evaluate('window.unmountServices(); delete window.unmountServices; delete window.serviceFixture');
  }
};
