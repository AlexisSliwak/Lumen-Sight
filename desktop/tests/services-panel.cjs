'use strict';
const assert = require('node:assert/strict');
const {dialog} = require('electron');

// Keep the test independent of installed Docker engines and keyrings. Railway
// still exercises the actual preload and native confirmation with fake HTTP.
async function mount(evaluate) {
  await evaluate(`window.serviceFixture = {
    ...window.lumen,
    reads: {local:0, railway:0},
    hold: {local:Promise.withResolvers(), railway:Promise.withResolvers()},
    async inspect(provider) {
      this.reads[provider]++;
      await this.hold[provider].promise;
      return provider === 'railway' ? window.lumen.inspect(provider) : {
        provider, connected: true, identity: 'fixture/engine/project', name: 'This computer',
        components: [{id:'coordinator', name:'Coordinator', status:'running', health:'unhealthy',
          revision:'123456789abc/running/unhealthy/', operations:[]}],
      };
    },
  }; true`);
  const {outputFiles} = require('esbuild').buildSync({
    stdin: {loader:'tsx', resolveDir:__dirname, contents:`
      import {createRoot} from 'react-dom/client';
      import {Services, useServiceDesk} from '../src/services-panel';
      function Fixture() {
        const desk = useServiceDesk();
        window.serviceFixture.clear = desk.clear;
        return <Services owner={false} home="" act={() => {}} desk={desk}/>;
      }
      const container = document.createElement('div');
      document.querySelector('.scroll').prepend(container);
      const root = createRoot(container);
      root.render(<Fixture/>);
      window.unmountServices = () => {root.unmount(); container.remove();};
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
  let status = 'FAILED';
  const calls = [];
  const auth = Promise.withResolvers();
  const cancel = Promise.withResolvers();
  globalThis.fetch = async (_url, options) => {
    const {query} = JSON.parse(options.body);
    calls.push(query);
    if (offline) throw new Error('private response');
    if (query.includes('projectToken')) {
      await auth.promise;
      return Response.json({data:{projectToken:{projectId:'sandbox', environmentId:'staging'}}});
    }
    const edges = Array.from({length:27}, (_, i) => ({node:{
      id:'stage-' + i, serviceName:'Worker ' + i,
      latestDeployment:{id:'deploy-' + i, status:i === 26 ? status : 'SUCCESS'},
    }}));
    return Response.json({data:{environment:{id:'staging', name:'Staging', serviceInstances:{edges}}}});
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
    await click(railway);
    await until(async () => (await text()).includes('Link a project token'), 'disconnected Railway');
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
    await click('[aria-label="Service pages"] button:last-child');
    await count(2);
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
    await click(computer);
    await visible('.services-page .provider h2');
    await until(async () => (await text()).includes('Private stack'), 'local inspection');
    assert.doesNotMatch(await text(), /Worker 26|deploy-26/);
    offline = true;
    await click(railway);
    await visible('.services-page .notice[role=alert]');
    await count(25);
    assert.match(await text(), /Last known · success/i);
    assert.doesNotMatch(await text(), /private response/);
    assert.equal(await evaluate('document.querySelector(".service button:enabled")'), null);
    status = 'SUCCESS';
    offline = false;
    await click('.services-page .notice button:enabled');
    await visible('.service button:enabled');
    await click('.service-activity summary');
    assert.match(await text(), /Worker 26 · failed → success/);
    assert.doesNotMatch(await text(), /Last known|fixture-railway-token|private response/);
    await click('.services-page .provider button.ghost');
    await visible('.link-form button:enabled');
    assert.equal(await evaluate('document.querySelector(".service-activity, .service-inventory")'), null);
    assert.doesNotMatch(await text(), /Staging|Worker 26/);
    assert.equal(calls.some(query => query.includes('mutation')), false, 'inspection never operates a deployment');
    await click(computer);
    await visible('.service-details');
    await visible('.services-page > .row:first-child button:enabled');
    await evaluate('window.serviceFixture.hold.local = Promise.withResolvers(); true');
    await click('.services-page > .row:first-child button');
    await visible('.services-page .working');
    await evaluate('window.serviceFixture.clear()');
    await until(() => evaluate('!document.querySelector(".services-page .working, .service-details")'), 'sign-out');
    await evaluate(`window.serviceFixture.hold.local.resolve();
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    assert.equal(await evaluate('document.querySelector(".service-inventory, .service-activity")'), null,
      'a read that finishes after sign-out must not repopulate state');
    await click('.services-page > .row:first-child button');
    await visible('.service-details');
  } finally {
    auth.resolve();
    cancel.resolve({response:0});
    dialog.showMessageBox = confirm;
    globalThis.fetch = original;
    await evaluate('window.unmountServices?.(); delete window.unmountServices; delete window.serviceFixture');
    await evaluate('window.lumen.forgetRailway()');
  }
};
