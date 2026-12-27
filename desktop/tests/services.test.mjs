import assert from 'node:assert/strict';
import {test} from 'node:test';
import {localCommand, privateServices, Railway, verifyTarget} from '../src/service-model.ts';
import {
  dockerLogCommand, inspected, inspectionFailed, matchesService, serviceCondition, servicesIn,
} from '../src/service-inspection.ts';

const dockerRow = {Service:'coordinator', State:'running', Health:'healthy', ID:'one', CreatedAt:'2026-01-01'};
const stack = rows => privateServices(rows, 'machine/engine', false, false);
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
