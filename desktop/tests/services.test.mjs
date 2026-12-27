import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {buildSync} from 'esbuild';
import {localCommand, privateServices, Railway, verifyTarget} from '../src/service-model.ts';
import {
  changeCounts, changeDescription, compareServices, dockerLogCommand, inspected, inspectionFailed, matchesService, serviceChecks,
  serviceCondition, servicesIn, toggleServicePin,
} from '../src/service-inspection.ts';

const dockerRow = {Service:'coordinator', State:'running', Health:'healthy', ID:'one', CreatedAt:'2026-01-01'};
const stack = rows => privateServices(rows, 'machine/engine', false, false);
test('controller setup stops at expiry across native pickers, confirmation, reinspection and vault writes', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let expireDuring;
  const calls = [];
  const step = name => {
    calls.push(name);
    if (name === expireDuring) now = 1001;
  };
  const require = createRequire(import.meta.url);
  // Run the production orchestration without a Docker engine, keyring or private files.
  const {outputFiles} = buildSync({entryPoints:[join(import.meta.dirname, '../src/services.ts')],
    bundle:true, platform:'node', format:'cjs', write:false, external:['electron']});
  const crypto = require('node:crypto');
  const model = {id:'rtmo-s-body7-640', sha256:crypto.createHash('sha256').digest('hex')};
  const modules = {
    electron: {
      dialog: {
        async showOpenDialog(_win, {filters}) {
          const extension = filters[0].extensions[0];
          step(extension);
          return {canceled:false, filePaths:['sample.' + extension]};
        },
        async showMessageBox(_win, options) {
          assert.ok(!JSON.stringify(options).includes('PRIVATE-CODE'));
          step('confirm');
          return {response:1};
        },
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString(value) {
          assert.ok(!value.includes('PRIVATE-CODE'));
          return Buffer.from('sealed');
        },
      },
    },
    'node:crypto': {...crypto, createPrivateKey: () => ({}), X509Certificate: class {
      validFrom = '1970-01-01';
      validTo = '2099-01-01';
      checkHost() { return true; }
      checkPrivateKey() { return true; }
    }},
    'node:fs': {createReadStream: () => []},
    'node:fs/promises': {
      async readFile(file) {
        if (file.endsWith('services.vault')) throw Object.assign(new Error(), {code:'ENOENT'});
        if (file.endsWith('manifest.json')) return JSON.stringify({models:[model]});
        return Buffer.alloc(0);
      },
      stat: async () => ({size:0}), mkdir: async () => {}, rm: async () => {},
      writeFile: async () => step('stage'), rename: async () => step('save'),
    },
    'node:child_process': {spawn(command, args, {env}) {
      assert.equal(command, 'docker');
      assert.ok(!args.join(' ').includes('PRIVATE-CODE'));
      if (args.includes('up')) {
        assert.ok(env.STUDIO_CODE === 'PRIVATE-CODE');
        step('start');
      } else assert.ok(!env.STUDIO_CODE);
      if (args.includes('ps') && calls.includes('confirm')) step('recheck');
      const output = args.includes('show') ? 'local' : args.includes('inspect') ? 'unix:///socket'
        : args.includes('info') ? 'engine' : '';
      const child = Object.assign(new EventEmitter(), {stdout:new EventEmitter()});
      queueMicrotask(() => { child.stdout.emit('data', Buffer.from(output)); child.emit('close', 0); });
      return child;
    }},
  };
  const module = {exports:{}};
  runInNewContext(outputFiles[0].text, {module, require: name => modules[name] ?? require(name), __dirname:'studio',
    process:{env:{}}, Buffer, Date, Error, URL, clearTimeout, setTimeout});
  const desk = new module.exports.ServiceDesk({}, 'private', '0.9.0');
  const setup = (stage, deadline) => {
    now = 1000;
    calls.length = 0;
    expireDuring = stage;
    return desk.setupEdge('home-a', 'https://control.example', 'PRIVATE-CODE',
      'https://controller.example:7341', async () => step('bind'), deadline);
  };
  const beforeStart = ['onnx', 'crt', 'key', 'confirm', 'recheck', 'stage', 'save'];
  for (const [index, stage] of beforeStart.entries()) {
    await assert.rejects(setup(stage, 1001),
      error => /pairing code.*expir/iu.test(error.message) && !error.message.includes('PRIVATE-CODE'));
    assert.deepEqual(calls, beforeStart.slice(0, index + 1), stage);
  }
  for (const [stage, deadline] of [['start', 1001], ['onnx', undefined]]) {
    await setup(stage, deadline);
    assert.deepEqual(calls, [...beforeStart, 'start', 'bind', 'stage', 'save']);
  }
});

test('Compose array and streaming output preserve health and keep setup gated', () => {
  const rows = [dockerRow, {...dockerRow, Service:'bucket', State:'exited', ID:'two'}];
  const list = stack(JSON.stringify(rows));
  assert.deepEqual(list, stack(rows.map(value => JSON.stringify(value)).join('\n')));
  assert.equal(list.components[0].status,'1 of 5 running');
  assert.equal(list.components.find(c => c.id === 'coordinator').health, 'healthy');
  assert.deepEqual(list.components.find(c => c.id === 'edge').operations, []);
  assert.deepEqual(list.components.find(c => c.id === 'worker').operations, []);
  assert.equal(list.components.some(c => c.id === 'bucket'), false);
  assert.throws(() => stack(JSON.stringify([dockerRow,dockerRow])), /more than one/);
  assert.throws(() => stack('{ "Service": 42 }'));
  assert.throws(() => stack('malformed'));
});
test('a broken Docker response never echoes private container output', () => {
  for (const output of ['private-command --secret', '[private-command', JSON.stringify(dockerRow) + '\nprivate-command']) {
    assert.throws(() => stack(output), error => /Docker Compose/.test(error.message) &&
      !error.message.includes('private-command'));
  }
});
test('review and search distinguish missing checks, optional setup and provider-specific IDs', () => {
  const list = stack(JSON.stringify([dockerRow, {...dockerRow, Service:'redis', Health:'starting'},
    {...dockerRow, Service:'minio', Health:''}, {...dockerRow, Service:'postgres', Health:'unhealthy'}]));
  const items = servicesIn(list);
  const conditions = Object.fromEntries(items.map(item => [item.id, serviceCondition('local', item)]));
  assert.deepEqual(conditions, {coordinator:'healthy', gateway:'review', postgres:'review', redis:'review',
    minio:'review', edge:'optional', worker:'optional'});
  const filtered = query => items.filter(item => matchesService(item, query)).map(item => item.id);
  assert.deepEqual(filtered(' STARTING   redIs '), ['redis']);
  assert.deepEqual(filtered('MINIO'), ['minio']);
  assert.deepEqual(filtered('[invalid ?'), []);
  assert.equal(filtered(' ').length, 7);
  const configured = privateServices('', 'local', true, true);
  const condition = (input, id) => serviceCondition('local', input.components.find(item => item.id === id));
  assert.equal(condition(configured, 'edge'), 'review', 'a configured but absent controller needs attention');
  assert.equal(condition(configured, 'worker'), 'optional', 'optional inference stays off until requested');
  const running = JSON.stringify({...dockerRow, Service:'edge', Health:''});
  assert.equal(condition(privateServices(running, 'local', 'pending', false), 'edge'), 'review');
  assert.equal(condition(privateServices(running, 'local', true, false), 'edge'), 'running');
  const railway = {...list, provider:'railway'};
  assert.equal(servicesIn(railway).length, 8, 'stack is not a reserved ID in Railway');
  assert.equal(serviceCondition('railway', {...items[0], status:'SUCCESS'}), 'deployed');
  for (const status of ['SLEEPING','REMOVED','BUILDING','not deployed','unknown']) {
    assert.equal(serviceCondition('railway', {...items[0], status}), 'review');
  }
});
test('Docker log instructions target only the inspected context and a concrete container', () => {
  for (const id of ['123456789abc','a'.repeat(64)]) {
    const input = JSON.stringify({...dockerRow, ID:id, Command:'sensitive'});
    const list = privateServices(input, 'desktop-linux/engine/project', false, false);
    const current = list.components.find(item => item.id === 'coordinator');
    assert.equal(dockerLogCommand(list, current), 'docker --context desktop-linux logs --tail 50 --timestamps ' + id);
    assert.equal(dockerLogCommand({...list, provider:'railway'}, current), undefined);
    assert.equal(dockerLogCommand(list, list.components[0]), undefined);
    assert.equal(dockerLogCommand(list, list.components.find(item => item.id === 'worker')), undefined);
    for (const identity of ['bad;cmd/project', '--host/project', 'unscoped', 'bad\nname/project', 'bad name/project']) {
      assert.equal(dockerLogCommand({...list, identity}, current), undefined);
    }
    for (const revision of ['--help/',id + ';cmd/',id + '\n/',id + ' extra/','1234/','absent']) {
      assert.equal(dockerLogCommand(list, {...current, revision}), undefined);
    }
  }
});
test('stack checks separate a first start, a stopped installation and confirmed health', () => {
  const base = ['coordinator','gateway','postgres','redis','minio'].map(Service => ({...dockerRow, Service}));
  const first = serviceChecks(stack(''));
  assert.equal(first.step, 'guide');
  assert.match(first.advice, /keyring/i);
  assert.match(first.advice, /8787/);
  const stopped = serviceChecks(stack(JSON.stringify(base.map(row => ({...row, State:'exited', Health:''})))));
  assert.equal(stopped.step, 'guide');
  assert.match(stopped.title, /stopped/i);
  const afterStop = [...base, {...dockerRow, Service:'worker'}].map(row => ({...row, State:'exited', Health:''}));
  const withWorker = serviceChecks(privateServices(JSON.stringify(afterStop), 'local', false, true));
  assert.equal(withWorker.title, 'Private stack stopped');
  assert.equal(withWorker.flagged.some(row => row.id === 'worker'), false);
  const withController = serviceChecks(privateServices(JSON.stringify(afterStop), 'local', true, true));
  assert.equal(withController.flagged[0].id, 'edge');
  assert.equal(withController.flagged.some(row => row.id === 'worker'), false);
  const workerOnly = serviceChecks(privateServices(JSON.stringify([...base, afterStop.at(-1)]), 'local', false, true));
  assert.deepEqual(workerOnly.flagged.map(row => row.id), ['worker']);
  const ready = serviceChecks(stack(JSON.stringify(base)));
  assert.equal(ready.step, 'account');
  assert.match(ready.title, /5 of 5.*healthy/);
  assert.match(ready.advice, /http:\/\/127\.0\.0\.1:8787/);
  assert.deepEqual(ready.flagged, [], 'unconfigured controller and worker do not block the stack');
  const missing = serviceChecks({...stack(JSON.stringify(base)), components:[]});
  assert.notEqual(missing.step, 'account', 'an incomplete inspection cannot assert readiness');
  const configured = serviceChecks(privateServices(JSON.stringify(base), 'local', true, true));
  assert.equal(configured.step, 'review');
  assert.deepEqual(configured.flagged.map(item => item.id), ['edge']);
  assert.match(configured.title, /5 of 5.*healthy/);
  assert.match(configured.advice, /lighting/i);
  const hosted = serviceChecks(privateServices('', 'local', true, false));
  assert.equal(hosted.step, 'review');
  assert.equal(hosted.flagged[0].id, 'edge', 'a stopped private stack cannot hide a configured controller');
});
test('stack checks prioritize storage before downstream failures, even with five containers running', () => {
  const list = stack(JSON.stringify([
    {...dockerRow, Health:''}, {...dockerRow, Service:'gateway', Health:'unhealthy'},
    {...dockerRow, Service:'postgres', Health:'starting'}, {...dockerRow, Service:'redis', Health:'unhealthy'},
    {...dockerRow, Service:'minio'},
  ]));
  assert.equal(list.components[0].status, '5 of 5 running');
  const plan = serviceChecks(list);
  assert.equal(plan.step, 'review');
  assert.match(plan.title, /1 of 5.*healthy/);
  assert.deepEqual(plan.flagged.map(item => item.id), ['redis','postgres','coordinator','gateway']);
  assert.match(plan.advice, /Redis/);
  assert.equal(list.components[1].id, 'coordinator', 'review order must not reorder the inspected inventory');
  const pending = serviceChecks(stack(JSON.stringify([{...dockerRow, Service:'postgres', Health:'starting'},
    {...dockerRow, Service:'redis'}, {...dockerRow, Service:'minio'}])));
  assert.match(pending.advice, /starting.*refresh/i);
  const missingHealth = serviceChecks(stack(JSON.stringify(['postgres','redis','minio','coordinator','gateway']
    .map(Service => ({...dockerRow, Service, Health:Service === 'gateway' ? '' : 'healthy'})))));
  assert.match(missingHealth.advice, /did not report health/);
  assert.equal(missingHealth.step, 'review');
});
test('Railway checks foreground failed deployments without implying health or exposing identities', async () => {
  const list = await connection().railway.inspect();
  const checks = statuses => serviceChecks({...list, components:statuses.map((status,i) => ({
    ...list.components[0], status, id:String(i), name:'Service ' + i,
  }))});
  const plan = checks(['BUILDING','SUCCESS','FAILED','CRASHED','not deployed']);
  assert.equal(plan.step, 'review');
  assert.deepEqual(plan.flagged.map(item => item.status), ['FAILED','CRASHED','BUILDING','not deployed']);
  assert.match(plan.advice, /Service 2.*Build Logs/);
  assert.match(checks(['CRASHED']).advice, /Deploy Logs/);
  assert.match(checks(['not deployed']).advice, /Railway/);
  assert.match(checks(['BUILDING']).advice, /refresh/i);
  assert.doesNotMatch(plan.title + plan.advice, /healthy|project-env|deployment-v1|session-only-token/);
  assert.notEqual(checks([]).step, 'account');
  assert.equal(checks(['SUCCESS']).step, 'account');
  assert.doesNotMatch(checks(['SUCCESS']).title, /healthy/i);
});
test('activity keeps last confirmed readings and bounded changes within one environment', () => {
  const list = stack(JSON.stringify(dockerRow));
  const first = inspected(undefined, list, 1);
  const failed = inspectionFailed(first, 'sensitive upstream information', 2, 'Restart · Coordinator');
  assert.equal(failed.list, list);
  assert.equal(failed.checkedAt, 1);
  assert.doesNotMatch(JSON.stringify(failed.activity), /sensitive|machine|engine/);
  const accepted = inspectionFailed(first, 'Restart was accepted, but the status check failed. Refresh Services.',
    2, 'Restart · Coordinator');
  assert.match(accepted.activity[0].detail, /Accepted.*Status check failed/);
  assert.doesNotMatch(failed.activity[0].detail, /accepted/i);
  const cancelled = inspectionFailed(first, 'Service change cancelled.', 2, 'Restart · Coordinator');
  assert.equal(cancelled.list, list);
  assert.equal(cancelled.checkedAt, first.checkedAt);
  assert.equal(cancelled.error, '', 'explicit cancellation does not require a repair or retry');
  assert.match(cancelled.outcome, /cancelled/);
  assert.match(cancelled.activity[0].detail, /No change was sent/);
  assert.ok(inspectionFailed(first, 'The connection was cancelled.', 2, 'Restart · Coordinator').error);
  const updated = stack(JSON.stringify({...dockerRow, Health:'unhealthy'}));
  let current = inspected(failed, updated, 3);
  assert.equal(current.checkedAt, 3);
  assert.equal(current.error, '');
  assert.match(current.activity[0].detail, /Coordinator.*healthy → running · unhealthy/);
  current = inspected(current, updated, 4, 'Restart · Coordinator');
  assert.match(current.outcome, /accepted/);
  assert.match(current.activity[0].detail, /No changes/);
  for (let i = 5; i <= 40; i++) current = inspected(current, updated, i);
  assert.equal(current.activity.length, 20);
  assert.equal(current.activity.at(-1).at, 21);
  const other = inspected(current, {...updated, identity:'other'}, 41);
  assert.equal(other.activity.length, 1);
  const remote = inspected(other, {...updated, provider:'railway', identity:'other'}, 42);
  assert.equal(remote.activity.length, 1, 'provider changes cannot mix actions');
  assert.equal(inspected(remote, {...remote.list, connected:false, components:[]}, 43).activity.length, 0);
});
test('deployment changes with the same status and disappearing services remain visible in the log', async () => {
  const list = await connection('SUCCESS').railway.inspect();
  const first = inspected(undefined, list, 10);
  const next = inspected(first, {...list, components: [{...list.components[0], revision:'replacement'}]}, 11);
  assert.match(next.activity[0].detail, /new deployment/);
  const empty = inspected(next, {...list, components: []}, 12);
  assert.match(empty.activity[0].detail, /no longer listed/);
  assert.doesNotMatch(JSON.stringify(empty.activity), /session-only-token|deployment-v1|replacement|project-env/);
  const many = inspected(empty, {...list, components: Array.from({length: 100}, (_, i) =>
    ({...list.components[0], id:String(i), name:'API ' + i}))}, 13);
  assert.equal(many.activity[0].detail.split('\n').length, 4);
  assert.match(many.activity[0].detail, /\+97 more/);
});

test('a pinned check survives repairs, repeat checks and failed reads without becoming the current status', () => {
  const initial = stack(JSON.stringify({...dockerRow, Health:'unhealthy'}));
  const healthy = stack(JSON.stringify(dockerRow));
  const first = inspected(undefined, initial, 0);
  const pin = toggleServicePin(first);
  assert.equal(pin.pinned.checkedAt, 0);
  assert.equal(pin.pinned.list, initial);
  assert.equal(first.pinned, undefined);
  assert.equal(pin.activity, first.activity, 'pinning does not run an inspection or record a service operation');
  const accepted = inspectionFailed(pin, 'Restart was accepted, but the status check failed.', 1, 'Restart · Coordinator');
  assert.equal(accepted.pinned, pin.pinned);
  assert.equal(accepted.checkedAt, 0);
  const repaired = inspected(accepted, healthy, 2);
  const again = inspected(repaired, healthy, 3);
  assert.equal(again.pinned, pin.pinned);
  assert.equal(again.list, healthy);
  assert.match(again.activity[0].detail, /No changes/);
  const changes = compareServices(again.pinned.list, again.list);
  assert.deepEqual([...changes.keys()], ['coordinator'], 'exclude the aggregate stack and unchanged services');
  assert.equal(changeCounts(changes), '1 changed');
  assert.equal(changeDescription('local', changes.get('coordinator')), 'running · unhealthy → running · healthy');
  assert.equal(changes.get('coordinator').previous.health, 'unhealthy');
  assert.equal(changes.get('coordinator').service.health, 'healthy');
  assert.equal(compareServices(healthy, initial).get('coordinator').service.health, 'unhealthy');
  const recovered = inspected(again, initial, 4);
  assert.equal(compareServices(recovered.pinned.list, recovered.list).size, 0);
  const failed = inspectionFailed(recovered, 'offline', 5, 'Checking services');
  const cleared = toggleServicePin(failed);
  assert.equal(cleared.pinned, undefined, 'a pin can be cleared while offline');
  assert.equal(cleared.error, 'offline');
  assert.equal(toggleServicePin(cleared).pinned, undefined, 'last known data cannot replace a verified check');
  assert.equal(toggleServicePin(inspectionFailed(undefined, 'offline', 1, 'Checking services')).pinned, undefined);
});

test('pins are bounded to a connected environment and retire on disconnect or a change of identity', async () => {
  const list = await connection().railway.inspect();
  const first = toggleServicePin(inspected(undefined, list, 1));
  const other = {...list, identity:'other/environment'};
  const disconnected = {...list, connected:false, identity:'', components:[]};
  for (const next of [other, {...list, provider:'local'}, disconnected]) {
    assert.equal(inspected(first, next, 2).pinned, undefined);
    assert.equal(compareServices(list, next).size, 0);
  }
  const gone = inspected(first, disconnected, 3);
  assert.equal(toggleServicePin(gone).pinned, undefined);
  assert.equal(inspected(gone, list, 4).pinned, undefined, 'reconnecting the same environment starts without a pin');
  const unpinned = toggleServicePin(first);
  assert.equal(unpinned.pinned, undefined);
  assert.equal(toggleServicePin(inspected(unpinned, list, 5)).pinned.checkedAt, 5);
});

test('comparison follows service IDs across renames, equal-status deployments, additions and disappearances', async () => {
  const list = await connection().railway.inspect();
  const rows = Array.from({length:31}, (_, i) => ({...list.components[0], id:'id-' + i, name:'Worker ' + i}));
  const before = {...list, components:rows};
  const reordered = {...list, components:[...rows].reverse()};
  assert.equal(compareServices(before, reordered).size, 0);
  const after = {...list, components:[
    {...rows[1], revision:'other'}, {...rows[2], name:'Replacement', status:'CRASHED'},
    {...rows[0], id:'new'}, rows[3],
  ]};
  const changes = compareServices(before, after);
  assert.equal(changes.size, 31, 'the comparison is independent of the three-line activity summary and page size');
  assert.equal(changeCounts(changes), '2 changed · 1 newly listed · 28 no longer listed');
  assert.equal(changes.get('id-1').kind, 'changed');
  assert.equal(changeDescription('railway', changes.get('id-1')), 'new deployment');
  assert.equal(changes.get('id-1').service, after.components[0]);
  assert.equal(changes.get('id-2').previous.name, 'Worker 2');
  assert.equal(changeDescription('railway', changes.get('id-2')), 'was Worker 2 · success → crashed');
  assert.equal(changes.get('id-2').service.name, 'Replacement');
  assert.equal(changes.get('new').kind, 'added');
  assert.equal(changes.get('id-0').kind, 'missing', 'a matching name cannot transfer the identity or actions');
  assert.equal(changes.has('id-3'), false);
  assert.equal(compareServices(before, {...list, components:[]}).size, rows.length);
  assert.equal(compareServices({...list, components:[]}, after).size, after.components.length);
  const replacement = compareServices(stack(JSON.stringify(dockerRow)), stack(JSON.stringify({...dockerRow, ID:'two'})));
  assert.equal(changeDescription('local', replacement.get('coordinator')), 'container changed');
  const local = stack(JSON.stringify(dockerRow));
  const created = compareServices(stack(''), local);
  const missing = compareServices(local, stack(''));
  assert.match(changeDescription('local', created.get('coordinator')), /container now listed/);
  assert.match(changeDescription('local', missing.get('coordinator')), /container absent/);
  const deployment = {...list, components:[{...list.components[0], revision:'absent', status:'not deployed'}]};
  assert.match(changeDescription('railway', compareServices(deployment, list).get('service')), /deployment now listed/);
  assert.match(changeDescription('railway', compareServices(list, deployment).get('service')), /no deployment listed/);
  const receipt = inspected(inspected(undefined, before, 1), after, 2);
  assert.doesNotMatch(JSON.stringify(receipt.activity), /deployment-v1|project-env|other|session-only-token/);
  assert.match(receipt.activity[0].detail, /\+28 more/);
});
test('an approval cannot move between environments, drifted services or operations', () => {
  const list = stack(JSON.stringify(dockerRow));
  const revision = list.components.find(c=>c.id === 'coordinator').revision;
  assert.equal(verifyTarget(list,list.identity,'coordinator',revision,'stop').item.id,'coordinator');
  for (const [identity, id, expected, action] of [
    ['other', 'coordinator',revision,'stop'], [list.identity,'--other',revision,'start'],
    [list.identity,'coordinator','newer','stop'], [list.identity,'coordinator',revision,'start'],
    [list.identity,'edge','absent','start'], [list.identity,'coordinator',revision,'destroy'],
  ]) assert.throws(()=>verifyTarget(list,identity,id,expected,action),/review/);
  const next = stack(JSON.stringify({...dockerRow,ID:'replacement'}));
  assert.throws(()=>verifyTarget(next,next.identity,'coordinator',revision,'stop'),/review/);
  assert.notEqual(next.components[0].revision,list.components[0].revision);
});
test('local actions use fixed services and preserve controller operation across cloud maintenance', () => {
  for (const op of ['start','stop']) {
    const command = localCommand('stack',op,true);
    assert.ok(!command.includes('edge'));
    assert.ok(!command.includes('down'));
    assert.ok(!command.includes('--volumes'));
  }
  assert.deepEqual(localCommand('postgres','restart',false),['restart','--no-deps','postgres']);
  assert.deepEqual(localCommand('minio','stop',false),['stop','minio']);
  assert.equal(localCommand('edge','start',true).includes('gateway'),true);
  assert.equal(localCommand('edge','start',false).includes('gateway'),false);
  assert.equal(localCommand('worker','update',true).includes('always'),true);
  assert.throws(()=>localCommand('--host','update',true));
});

function connection(status='SUCCESS', override) {
  const requests=[];
  const railway = new Railway('session-only-token', async (url, init) => {
    assert.equal(url,'https://backboard.railway.com/graphql/v2');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers['Project-Access-Token'],'session-only-token');
    const {query,variables} = JSON.parse(init.body);
    requests.push({query,variables});
    if (override) return override(requests.length);
    if (query.includes('projectToken')) return Response.json({data:{projectToken:{environmentId:'project-env',projectId:'project'}}});
    if (query.includes('Environment')) return Response.json({data:{environment:{id:variables.id,name:'Private tenant',
      serviceInstances:{edges:[{node:{id:'service',serviceName:'Coordinator',
        latestDeployment:status ? {id:'deployment-v1',status} : null}}]}}}});
    if (query.includes('deploymentStop')) return Response.json({data:{deploymentStop:true}});
    if (query.includes('deploymentRestart')) return Response.json({data:{deploymentRestart:true}});
    return Response.json({data:{deploymentRedeploy:{id:'v2',status:'BUILDING'}}});
  });
  return {requests,railway};
}
test('Railway actions select the reviewed deployment with no token in renderer data', async () => {
  const {requests,railway}=connection();
  const list=await railway.inspect();
  assert.equal(list.identity,'project/project-env');
  assert.equal(JSON.stringify(list).includes('session-only-token'),false);
  assert.deepEqual(list.components[0].operations,['restart','stop','update']);
  for (const operation of list.components[0].operations) await railway.operate(list.components[0].revision,operation);
  assert.deepEqual(requests.slice(2).map(r=>r.variables.id),Array(3).fill('deployment-v1'));
  assert.match(requests[2].query,/deploymentRestart/);
  assert.match(requests[3].query,/deploymentStop/);
  assert.match(requests[4].query,/deploymentRedeploy/);
  assert.equal(JSON.stringify(requests).includes('session-only-token'),false);
});
test('Railway starting and failed states do not imply service health', async () => {
  for (const [state,expected] of [['STOPPED',['start']],['FAILED',['start']],['BUILDING',[]],[null,[]]]) {
    const list=await connection(state).railway.inspect();
    assert.deepEqual(list.components[0].operations,expected);
  }
});
test('provider failures never expose upstream secrets or silently acknowledge a change', async () => {
  const graphqlError=connection('',()=>Response.json({errors:[{message:'private detail'}]})).railway;
  await assert.rejects(graphqlError.inspect(),e=>/Railway refused/.test(e.message)&&!e.message.includes('private detail'));
  await assert.rejects(connection('',()=>new Response('no',{status:401})).railway.inspect(), /unavailable/);
  await assert.rejects(connection('',()=>new Response('x'.repeat(1048577))).railway.inspect(), /too large/);
  await assert.rejects(connection('',()=>Response.json({data:{deploymentStop:false}})).railway.operate('edge','stop'), /acknowledge/);
});

test('interrupted Railway replies are safe to display and duplicate service IDs block inspection', async () => {
  const interrupted = connection('', () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('private stream details')); },
  }))).railway;
  await assert.rejects(interrupted.inspect(), error => /Railway/.test(error.message) &&
    !error.message.includes('private stream details'));
  const duplicate = connection('', n => Response.json({data: n === 1
    ? {projectToken: {projectId:'project', environmentId:'environ'}}
    : {environment: {id:'environ', name:'Production', serviceInstances: {edges:['A','B'].map(serviceName =>
      ({node: {id:'duplicate', serviceName, latestDeployment:null}}))}}}})).railway;
  await assert.rejects(duplicate.inspect(), /duplicate/i);
});

test('disconnecting Railway retires pending reads and prevents further use of a forgotten token', async () => {
  const wait = Promise.withResolvers();
  const {requests, railway} = connection('', () => wait.promise);
  const pending = assert.rejects(railway.inspect(), /session has ended/);
  railway.disconnect();
  wait.resolve(Response.json({data: {projectToken: {projectId: 'a', environmentId: 'b'}}}));
  await pending;
  await assert.rejects(railway.inspect(), /session has ended/);
  assert.equal(requests.length, 1, 'no second inspection query after disconnect');
  const malformed = connection('', () => new Response('private provider details')).railway;
  await assert.rejects(malformed.inspect(), error =>
    /invalid response/.test(error.message) && !error.message.includes('private provider details'));
});
