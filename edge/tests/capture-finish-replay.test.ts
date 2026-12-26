import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';
import {MappingReconstructionService} from '../services/reconstruction.js';
import {EdgeStore} from '../services/store.js';
import {EdgeApi} from '../server.js';
import type {EdgeRuntime} from '../runtime.js';
import type {DeviceIdentity} from '../services/device-identity.js';

function metricPass(captures: CaptureSpool, captureId: string): void {
  captures.start(captureId, 'home-a');
  const payload = Buffer.alloc(12);
  payload.writeUInt32BE(4, 4);
  payload.writeFloatLE(1, 8);
  const hash = createHash('sha256').update(payload).digest('hex');
  captures.acceptChunk({captureId,frameId:'frame-a',frameSequence:0,
    chunkIndex:0,chunkCount:1,sha256:hash,data:payload});
  captures.completeFrame({captureId,frameId:'frame-a',frameSequence:0,
    chunkSha256:[hash],metadata:{metric_depth:true,depth_format:'float32_meters',
      depth_width:1,depth_height:1,depth_bytes_per_row:4,depth_bytes:4,width:1,height:1,
      timestamp_ns:1,pose_confidence:1,
      pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],
      intrinsics_column_major:[1,0,0,0,1,0,0,0,1]}});
  captures.finish(captureId);
}

for (const decision of ['empty', 'pending', 'reject'] as const) {
  test(`capture ${decision} result replays after notification failure and restart without another pass`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'lumen-finish-decision-'));
    const captures = new CaptureSpool(join(root,'capture.sqlite'),join(root,'frames'));
    let store = new EdgeStore(join(root,'edge.sqlite'));
    try {
      store.setActiveLease(true);
      store.upsertHome({id:'home-a',name:'A',lifecycle:'shadow',worldRevision:0,configRevision:0,eventSequence:0});
      const world=join(root,'world'); mkdirSync(world);
      const adapter=join(root,'native.mjs');
      writeFileSync(adapter, `process.stdout.write(JSON.stringify({decision:${JSON.stringify(decision === 'empty' ? 'pending' : decision)},
        world_revision:0,qualified_frames:0,voxel_count:0,preview_revision:7,reasons:['insufficient_support'],preview_points:[]}));`);
      if (decision === 'empty') { captures.start('pass-a','home-a'); captures.finish('pass-a'); }
      else metricPass(captures,'pass-a');
      const service = new MappingReconstructionService({executable:process.execPath,executableArguments:[adapter],
        workingDirectory:join(root,'work'),captures,store,onResult:()=>{throw Error('lost notification');}});
      service.setWorld('home-a',world);
      await assert.rejects(service.finish('home-a','pass-a'),/lost notification/);
      const receipt=service.completedResult('home-a','pass-a');
      assert.ok(receipt);
      assert.equal(receipt.decision,decision==='empty'?'pending':decision);
      assert.equal(store.home('home-a')?.worldRevision,0);
      assert.equal(store.pendingWorldCommits().length,0);
      assert.equal(captures.resume('pass-a').state,'complete');
      store.close(); store=new EdgeStore(join(root,'edge.sqlite')); store.setActiveLease(false);
      const restarted=new MappingReconstructionService({executable:'must-not-run',workingDirectory:join(root,'work'),captures,store});
      assert.deepEqual(await restarted.finish('home-a','pass-a'),receipt);
      assert.throws(()=>captures.resume('pass-a'),/Unknown capture/);
      assert.equal(restarted.completedResult('home-b','pass-a'),undefined);
    } finally {captures.close();store.close();rmSync(root,{recursive:true,force:true});}
  });
}

test('rolled back world commit leaves no completion receipt and the same pass can retry', async () => {
  const root=mkdtempSync(join(tmpdir(),'lumen-finish-rollback-'));
  const captures=new CaptureSpool(join(root,'capture.sqlite'),join(root,'frames'));
  const store=new EdgeStore(join(root,'edge.sqlite'));
  try {
    store.setActiveLease(true);
    store.upsertHome({id:'home-a',name:'A',lifecycle:'shadow',worldRevision:0,configRevision:0,eventSequence:0});
    const world=join(root,'world');mkdirSync(world);
    const adapter=join(root,'native.mjs');
    writeFileSync(adapter, `process.stdout.write(JSON.stringify({decision:'commit',world_revision:1,
      qualified_frames:1,voxel_count:1,preview_revision:1,reasons:[],preview_points:[]}));`);
    metricPass(captures,'pass-a');
    let revoked=false;let rolledBack=0;let committed=0;
    const service=new MappingReconstructionService({executable:process.execPath,executableArguments:[adapter],
      workingDirectory:join(root,'work'),captures,store,onWorldUpdated:async()=>{
        if(!revoked){revoked=true;store.setActiveLease(false);}
        return {commit:async()=>{committed++;},rollback:async()=>{rolledBack++;}};
      }});
    service.setWorld('home-a',world);
    await assert.rejects(service.finish('home-a','pass-a'),/lease/i);
    assert.equal(rolledBack,1);assert.equal(committed,0);
    assert.equal(service.completedResult('home-a','pass-a'),undefined);
    assert.equal(store.home('home-a')?.worldRevision,0);
    assert.equal(captures.completedFrames('pass-a').length,1);
    store.setActiveLease(true);
    assert.equal((await service.finish('home-a','pass-a')).decision,'commit');
    assert.equal(committed,1);assert.equal(store.home('home-a')?.worldRevision,1);
    assert.ok(service.completedResult('home-a','pass-a'));
  } finally {captures.close();store.close();rmSync(root,{recursive:true,force:true});}
});

test('capture completion survives notification failure, restart, and lost HTTP response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-finish-replay-'));
  const openSpool = () => new CaptureSpool(join(root, 'capture.sqlite'), join(root, 'frames'));
  let captures = openSpool();
  let store = new EdgeStore(join(root, 'edge.sqlite'));
  let api: EdgeApi | undefined;
  try {
    store.setActiveLease(true);
    store.upsertHome({id: 'home-a', name: 'A', lifecycle: 'shadow', worldRevision: 0,
      configRevision: 0, eventSequence: 0});
    const world = join(root, 'world');
    mkdirSync(world);
    const adapter = join(root, 'native.mjs');
    writeFileSync(adapter, `process.stdout.write(JSON.stringify({decision:'commit',world_revision:1,
      qualified_frames:1,voxel_count:1,preview_revision:1,reasons:[],preview_points:[[0,0,1]]}));`);
    captures.start('pass-a', 'home-a');
    const payload = Buffer.alloc(12);
    payload.writeUInt32BE(4, 4);
    payload.writeFloatLE(1, 8);
    const hash = createHash('sha256').update(payload).digest('hex');
    captures.acceptChunk({captureId:'pass-a',frameId:'frame-a',frameSequence:0,
      chunkIndex:0,chunkCount:1,sha256:hash,data:payload});
    captures.completeFrame({captureId:'pass-a',frameId:'frame-a',frameSequence:0,
      chunkSha256:[hash],metadata:{metric_depth:true,depth_format:'float32_meters',
        depth_width:1,depth_height:1,depth_bytes_per_row:4,depth_bytes:4,width:1,height:1,
        timestamp_ns:1,pose_confidence:1,
        pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],
        intrinsics_column_major:[1,0,0,0,1,0,0,0,1]}});
    captures.finish('pass-a');
    let publications = 0;
    const service = new MappingReconstructionService({executable:process.execPath,
      executableArguments:[adapter],workingDirectory:join(root,'work'),captures,store,
      onResult:() => { if (++publications === 1) throw new Error('publication interrupted'); }});
    service.setWorld('home-a',world);
    await assert.rejects(service.finish('home-a','pass-a'), /publication interrupted/);
    assert.equal(store.home('home-a')?.worldRevision,1);
    assert.equal(captures.completedFrames('pass-a').length,1);
    // A rerun would now fail, proving the receipt bypasses native processing.
    writeFileSync(adapter, 'process.exit(1)');
    const original = await service.finish('home-a','pass-a');
    assert.equal(original.decision,'commit');
    assert.equal(store.home('home-a')?.worldRevision,1);
    assert.throws(() => captures.resume('pass-a'), /Unknown capture/);
    store.close();
    captures.close();
    captures = openSpool();
    captures.prune(Date.now() + 8 * 24 * 60 * 60 * 1000);
    store = new EdgeStore(join(root,'edge.sqlite'));
    store.setActiveLease(false);
    const restarted = new MappingReconstructionService({executable:'must-not-run',
      workingDirectory:join(root,'work'),captures,store});
    assert.deepEqual(await restarted.finish('home-a','pass-a'),original);
    assert.equal(restarted.completedResult('home-b','pass-a'),undefined);
    api = new EdgeApi({runtime:{} as EdgeRuntime,identity:{} as DeviceIdentity,
      captures,captureProcessor:restarted,bearerToken:'synthetic-admin',host:'127.0.0.1',port:0});
    const address = await api.listen();
    const origin = `http://${address.host}:${address.port}`;
    const send = (home:string,action:string,finalSequence?:number) => fetch(`${origin}/api/v2/homes/${home}/captures/pass-a/${action}`,
      {method:'POST',headers:{authorization:'Bearer synthetic-admin','content-type':'application/json'},
        body:JSON.stringify({capture_id:'pass-a',final_sequence:finalSequence})});
    const resumed = await send('home-a','start');
    assert.equal(resumed.status,200);
    assert.partialDeepStrictEqual(await resumed.json(), {
      capture_id:'pass-a',home_id:'home-a',state:'complete',next_sequence:1,
    });
    assert.equal((await send('home-a','finish',2)).status,409);
    assert.equal((await send('home-a','cancel')).status,404);
    const finished = await send('home-a','finish',1);
    assert.equal(finished.status,200);
    assert.partialDeepStrictEqual(await finished.json(), {
      capture_id:'pass-a',home_id:'home-a',state:'complete',final_sequence:1,
      reconstruction:{world_revision:1,decision:'commit'},
    });
    assert.equal((await send('home-b','finish')).status,404);
    // A different home's later pass with the same ID is never purged on replay.
    captures.start('pass-a','home-b');
    assert.equal((await send('home-a','finish')).status,200);
    assert.equal(captures.resume('pass-a').homeId,'home-b');
    assert.equal(store.home('home-a')?.worldRevision,1);
  } finally {
    await api?.close();
    captures.close(); store.close(); rmSync(root,{recursive:true,force:true});
  }
});
