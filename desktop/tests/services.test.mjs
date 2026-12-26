import assert from 'node:assert/strict';
import {test} from 'node:test';
import {localCommand, privateServices, Railway, verifyTarget} from '../src/service-model.ts';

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
