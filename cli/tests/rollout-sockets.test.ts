import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import WebSocket, {WebSocketServer} from 'ws';
import {closeSocket, waitForSocketOpen} from '../../e2e/rollout/socket-lifecycle.js';

test('rollout socket helpers release temporary listeners on success and handshake timeout', async () => {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const onError = () => {};
  socket.on('error', onError);
  try {
    await waitForSocketOpen(socket);
    assert.equal(socket.listenerCount('open'), 0);
    assert.equal(socket.listenerCount('error'), 1);
    await closeSocket(socket, 'test done');
    assert.equal(socket.listenerCount('close'), 0);
    await closeSocket(socket, 'already closed');
  } finally {
    socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  const stalled = createServer();
  const accepted = once(stalled, 'connection');
  stalled.listen(0, '127.0.0.1');
  await once(stalled, 'listening');
  const stalledAddress = stalled.address();
  assert.ok(stalledAddress && typeof stalledAddress === 'object');
  const waiting = new WebSocket(`ws://127.0.0.1:${stalledAddress.port}`);
  waiting.on('error', onError);
  const [peer] = await accepted;
  try {
    await assert.rejects(waitForSocketOpen(waiting, 30), /Timed out/);
    assert.equal(waiting.listenerCount('open'), 0);
    assert.equal(waiting.listenerCount('close'), 0);
    assert.equal(waiting.listenerCount('error'), 1);
  } finally {
    waiting.terminate();
    peer.destroy();
    await new Promise<void>(resolve => stalled.close(() => resolve()));
  }
});

for (const scenario of ['immediate', 'delayed', 'early-close', 'refused']) {
  test(`actual rollout transport classes handle ${scenario} and let the process exit promptly`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumen-rollout-sockets-'));
    try {
      const source = await readFile(new URL('../../../e2e/rollout/runner.ts', import.meta.url), 'utf8');
      const begin = source.indexOf('class SimulatedPropertyEdge');
      const end = source.indexOf('function nextEvent(');
      assert.ok(begin > 0 && end > begin, 'actual runner class boundaries must exist');
      // Preserve the real class implementation; isolate only the phase runner
      // and its required environment. The schema and lifecycle helper are real.
      const schema = new URL('../../shared/generated/lumen_v2.js', import.meta.url).href;
      const protocol = new URL('../../shared/protocol-v2.js', import.meta.url).href;
      const lifecycle = new URL('../../e2e/rollout/socket-lifecycle.js', import.meta.url).href;
      const ws = import.meta.resolve('ws');
      const fixture = `
        import assert from 'node:assert/strict';import {once} from 'node:events';
        import WebSocket,{WebSocketServer} from ${JSON.stringify(ws)};
        import {EdgeEnvelope,LiveEnvelope} from ${JSON.stringify(schema)};
        import {EDGE_PROTOBUF_SUBPROTOCOL,LIVE_PROTOBUF_SUBPROTOCOL} from ${JSON.stringify(protocol)};
        import {closeSocket,waitForSocketOpen} from ${JSON.stringify(lifecycle)};
        let CONTROL_URL;const API_PREFIX='/api/v2';
        ${source.slice(begin, end)}
        const scenario=${JSON.stringify(scenario)};
        const server=new WebSocketServer({host:'127.0.0.1',port:0});
        await once(server,'listening');CONTROL_URL='http://127.0.0.1:'+server.address().port;
        server.on('connection',socket=>{
          if(scenario==='early-close'){socket.close();return;}
          if(socket.protocol===EDGE_PROTOBUF_SUBPROTOCOL)socket.on('message',()=>socket.send(EdgeEnvelope.encode(EdgeEnvelope.fromPartial({payload:{$case:'ready',value:{homes:[{homeId:'home',expectedSequence:1}]}}})).finish()));
          else {const ready=()=>socket.send(LiveEnvelope.encode(LiveEnvelope.fromPartial({payload:{$case:'ready',value:{homeId:'home'}}})).finish());if(scenario==='delayed')setTimeout(ready,20);else ready();}
        });
        if(scenario==='refused')await new Promise(resolve=>server.close(resolve));
        try {
          const state={homeId:'home',edgeId:'edge',edgeSequence:0,edgeCredential:'fixture',worldRevision:0,configRevision:0};
          if(scenario==='early-close'||scenario==='refused'){
            await assert.rejects(SimulatedPropertyEdge.connect(state));
            await assert.rejects(LiveProtocolClient.connect('home','fixture',0));
          } else {
            const edge=await SimulatedPropertyEdge.connect(state);
            const live=await LiveProtocolClient.connect('home','fixture',0);
            await Promise.all([edge.close(),live.close()]);
          }
        } finally {if(scenario!=='refused')await new Promise(resolve=>server.close(resolve));}
        console.log('transport fixture passed');
      `;
      const script = join(root, 'transport.mjs');
      await writeFile(script, ts.transpileModule(fixture, {compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022,
      }}).outputText);
      const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8', timeout: 5_000, windowsHide: true,
      });
      assert.equal(result.error, undefined, 'successful/failed connections must not retain ten-second timers or sockets');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /transport fixture passed/);
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
}
