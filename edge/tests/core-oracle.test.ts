import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EventEmitter} from 'node:events';
import {SecretStore} from '../services/secret-store.js';
import {NativeCoreOracle} from '../services/core-oracle.js';
import {EdgeStore} from '../services/store.js';
import type {CoreObservationFrame} from '../services/camera-supervisor.js';

test('the edge negotiates partial and compact frames independently on each startup', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-coverage-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const adapter = join(directory, 'oracle.mjs');
  const trace = join(directory, 'frames.txt');
  const runtime = new EdgeRuntime({edgeId: 'edge', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  runtime.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow'});
  const observations: CoreObservationFrame['observations'] = [{
    cameraId: 'camera', actorHint: 'track', position: [2, 0, 1], gaze: [0, 0, 0],
    confidence: 0.9, posture: 'standing', sight: {mode: 'reachable', eye: [2, 1.5, 1], errorM: 0.05},
  }];
  const oracle = new NativeCoreOracle({homeId: 'home', executable: process.execPath,
    executableArguments: [adapter], worldPath: directory, store, runtime, requestTimeoutMs: 2000});
  try {
    for (const [supported, compact] of [[false, false], [true, true], [true, false]]) {
      writeFileSync(trace, '');
      writeFileSync(adapter, `
        import {appendFileSync} from 'node:fs';
        import {createInterface} from 'node:readline';
        createInterface({input: process.stdin}).on('line', line => {
          if (line === 'PING' || line.startsWith('RESTORE ')) {
            console.log(JSON.stringify({type: 'ok', eye_observation_version: 1,
              partial_frames: ${supported}, compact_frames: ${compact ? 'true' : 'undefined'}}));
            return;
          }
          appendFileSync(${JSON.stringify(trace)}, line + '\\n');
          if (line.startsWith('FRAME_PARTIAL ')) return;
          const at = line.startsWith('OBS2 ') ? 2 : 3;
          console.log(JSON.stringify({type: 'runtime', at_ms: at, occupancy: [], zones: [],
            checkpoint: {captured_at_ms: at, tokens: []}}));
        });
      `);
      await oracle.start();
      const partial: CoreObservationFrame = {homeId: 'home', coverage: 'partial', monotonicMs: 2, observations};
      if (!supported) {
        await assert.rejects(oracle.submit(partial), /does not support partial frames/u);
        oracle.stop();
        continue;
      }
      await assert.rejects(oracle.submit({...partial, coverage: 'missing'}), /cannot contain/u);
      await assert.rejects(oracle.submit({...partial, observations: []}), /require observations/u);
      await oracle.submit(partial);
      await oracle.submit({homeId: 'home', coverage: 'missing', monotonicMs: 3, observations: []});
      await oracle.submit({homeId: 'home', monotonicMs: 4, observations: []});
      const suffix = compact ? ' COMPACT' : '';
      assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), [
        `FRAME_PARTIAL 2 1${suffix}`,
        'OBS2 "camera" "track" 2 0 1 0 0 0 0.9 standing reachable 2 1.5 1 0.05',
        `FRAME_UNKNOWN 3 0${suffix}`,
        `FRAME 4 0${suffix}`,
      ]);
      oracle.stop();
    }
  } finally {
    oracle.stop(); runtime.stop(); store.close(); rmSync(directory, {recursive: true, force: true});
  }
});

test('empty checkpoints are reused only within one frame source and native session', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-oracle-missing-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const adapter = join(directory, 'oracle.mjs');
  const trace = join(directory, 'commands.txt');
  writeFileSync(adapter, `
    import {appendFileSync} from 'node:fs';
    import {createInterface} from 'node:readline';
    createInterface({input: process.stdin}).on('line', line => {
      const parts = line.split(' ');
      if (parts[0] === 'PING' || parts[0] === 'RESTORE') {
        console.log(JSON.stringify({type: 'ok', eye_observation_version: 1}));
        return;
      }
      appendFileSync(${JSON.stringify(trace)}, parts[0] + '\\n');
      const at = Number(parts[0] === 'RECONCILE' ? parts[3] : parts[1]);
      console.log(JSON.stringify({type: 'runtime', at_ms: at, occupancy: [], zones: [],
        checkpoint: {captured_at_ms: at, tokens: []}}));
    });
  `);
  const runtime = new EdgeRuntime({edgeId: 'writer', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  runtime.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow'});
  const oracle = new NativeCoreOracle({homeId: 'home', executable: process.execPath,
    executableArguments: [adapter], worldPath: directory, store, runtime, requestTimeoutMs: 2000});
  t.after(() => {
    oracle.stop(); runtime.stop(); store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  const missing = async (monotonicMs: number) => await oracle.submit({
    homeId: 'home', coverage: 'missing', observations: [], monotonicMs,
  });
  const persisted = (at: number) =>
    assert.deepEqual(store.coreCheckpoint('home')?.value, {captured_at_ms: at, tokens: []});
  await oracle.start();
  await missing(10);
  await missing(20);
  persisted(10);
  await oracle.reconcile('hall', 0, 30);
  persisted(30);
  await missing(40);
  persisted(40);
  await oracle.submit({homeId: 'home', observations: [], monotonicMs: 50});
  persisted(50);
  await oracle.submit({homeId: 'home', observations: [], monotonicMs: 55});
  persisted(50);
  await missing(60);
  persisted(60);
  oracle.stop();
  await oracle.start();
  await missing(70);
  await missing(80);
  persisted(70);
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), [
    'FRAME_UNKNOWN', 'FRAME_UNKNOWN', 'RECONCILE', 'FRAME_UNKNOWN',
    'FRAME', 'FRAME', 'FRAME_UNKNOWN', 'FRAME_UNKNOWN', 'FRAME_UNKNOWN',
  ]);
});

test('idle frames retain evidence times and publish occupancy only when it changes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-oracle-idle-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const adapter = join(directory, 'oracle.mjs');
  writeFileSync(adapter, `
    import {createInterface} from 'node:readline';
    createInterface({input: process.stdin}).on('line', (line) => {
      if (line === 'PING' || line.startsWith('RESTORE ')) return process.stdout.write('{"type":"ok"}\\n');
      if (!line.startsWith('FRAME ')) return;
      const at = Number(line.split(' ')[1]);
      const occupied = at >= 1001 && at <= 1003;
      process.stdout.write(JSON.stringify({type:'runtime',at_ms:at,zones:[],
        occupancy:[{section_id:'room',name:'Room',count:occupied?1:0,
          uncertain:at>=1007,outdoor:false,uncertain_count:0,coverage_uncertain:at>=1007,
          coverage:'blind',inferred_occupancy_enabled:true,expires_at_ms:occupied?2000:0}],
        checkpoint:{captured_at_ms:at,tokens:occupied?[{id:'token',section_id:'room',track_id:'person',
          entered_at_ms:1001,last_observed_at_ms:at===1003?1003:1001,expires_at_ms:2000,uncertain:false}]:[]}
      }) + '\\n');
    });
  `);
  const runtime = new EdgeRuntime({edgeId:'edge-idle',store,
    secrets:new SecretStore(join(directory,'secrets'),Buffer.alloc(32,7).toString('base64')),
    homeAssistant:Object.assign(new EventEmitter(),{connected:false,disconnect(){},
      async lightCandidates(){return [];},async setLight(){}})});
  runtime.upsertHome({id:'home-idle',name:'Idle',lifecycle:'shadow'});
  const oracle = new NativeCoreOracle({homeId:'home-idle',executable:process.execPath,
    executableArguments:[adapter],worldPath:directory,store,runtime,requestTimeoutMs:2000});
  const events = () => store.pendingEvents(10000).filter((event) => event.kind === 'section_occupancy');
  try {
    await oracle.start();
    for(let at=1;at<=1000;at++) await oracle.submit({homeId:'home-idle',monotonicMs:at,observations:[]});
    assert.equal(events().length,1,'1000 idle frames must produce one initial section observation');
    assert.equal(store.occupancy('home-idle')[0]?.lastEvidenceMonotonicMs,0);
    for(let at=1001;at<=1004;at++) await oracle.submit({homeId:'home-idle',monotonicMs:at,observations:[]});
    assert.deepEqual(events().map(event => JSON.parse(event.payload).lastEvidenceMonotonicMs),[0,1001,1003,0]);
    assert.deepEqual(events().map(event => JSON.parse(event.payload).count),[0,1,1,0]);
    oracle.stop();
    await oracle.start();
    await oracle.submit({homeId:'home-idle',monotonicMs:1005,observations:[]});
    assert.equal(events().length,4,'restart must retain persisted duplicate suppression');
    await runtime.clearOccupancy('home-idle','room');
    assert.equal(store.pendingEvents(10000).filter(event=>event.kind==='occupancy_reconciled').length,1);
    await oracle.submit({homeId:'home-idle',monotonicMs:1006,observations:[]});
    assert.equal(events().length,5,'explicit clear must allow the next initial state');
    await oracle.submit({homeId:'home-idle',monotonicMs:1007,observations:[]});
    const room = store.occupancy('home-idle')[0];
    assert.equal(room?.count, 0);
    assert.equal(room?.uncertainCount, 0);
    assert.equal(room?.coverageUncertain, true);
    assert.equal(room?.coverage, 'blind');
    assert.equal(room?.inferredOccupancyEnabled, true);
    assert.equal(events().length, 6);
  } finally {oracle.stop();runtime.stop();store.close();rmSync(directory,{recursive:true,force:true});}
});

test('native oracle retains outdoor occupancy provenance through runtime dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-oracle-outdoor-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const adapter = join(directory, 'oracle.mjs');
  writeFileSync(adapter, `
    import {createInterface} from 'node:readline';
    createInterface({input: process.stdin}).on('line', (line) => {
      if (line === 'PING' || line.startsWith('RESTORE ')) return process.stdout.write('{"type":"ok"}\\n');
      if (!line.startsWith('FRAME ')) return;
      const at = Number(line.split(' ')[1]);
      process.stdout.write(JSON.stringify({type:'runtime',at_ms:at,occupancy:[],
        zones:[{zone_id:'yard',active:true,transition:'on',reason:at===2?'direct_visibility':'blind_occupancy',...(at===4?{}:{outdoor_occupancy:at!==2})}],
        checkpoint:{captured_at_ms:at,tokens:[]}}) + '\\n');
    });
  `);
  const runtime = new EdgeRuntime({edgeId: 'edge', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
  runtime.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow'});
  store.upsertLight({homeId: 'home', id: 'indoor', name: 'Indoor', entityId: 'light.indoor',
    zoneIds: ['yard'], outside: false, allowInferredOccupancy: false, managed: true,
    desiredOn: false, reportedState: 'off', overrideMode: 'auto', connected: true,
    lastReason: 'none', observedAt: 0});
  const oracle = new NativeCoreOracle({homeId: 'home', executable: process.execPath,
    executableArguments: [adapter], worldPath: directory, store, runtime, requestTimeoutMs: 2000});
  try {
    await oracle.start();
    await oracle.submit({homeId: 'home', monotonicMs: 1, observations: []});
    assert.equal(store.lights('home')[0]?.desiredOn, false);
    await oracle.submit({homeId: 'home', monotonicMs: 2, observations: []});
    assert.equal(store.lights('home')[0]?.desiredOn, true);
    await oracle.submit({homeId: 'home', monotonicMs: 3, observations: []});
    assert.equal(store.lights('home')[0]?.desiredOn, false);
    await assert.rejects(
      oracle.submit({homeId: 'home', monotonicMs: 4, observations: []}),
      /missing outdoor occupancy provenance/u,
    );
    assert.equal(store.lights('home')[0]?.desiredOn, false);
  } finally {
    oracle.stop(); runtime.stop(); store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('native oracle startup awaits world readiness even without a stored checkpoint', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-oracle-ready-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const adapter = join(directory, 'oracle.mjs');
  writeFileSync(adapter, `
    import {createInterface} from 'node:readline';
    createInterface({input: process.stdin}).on('line', (line) => {
      if (line !== 'PING') process.exit(3);
      setTimeout(() => process.stdout.write('{"type":"ok"}\\n'), 30);
    });
  `);
  const oracle = new NativeCoreOracle({
    homeId: 'home-ready', executable: process.execPath,
    executableArguments: [adapter], worldPath: directory,
    store, runtime: {} as EdgeRuntime, requestTimeoutMs: 2_000,
  });
  try {
    let ready = false;
    const first = oracle.start().then(() => { ready = true; });
    const second = oracle.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ready, false);
    await Promise.all([first, second]);
    assert.equal(ready, true);
  } finally {
    oracle.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('native oracle rejects failed world loading and a stalled readiness handshake', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-oracle-failed-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  try {
    for (const [name, script, message] of [
      ['invalid', "process.stderr.write('Invalid world'); process.exit(1);", /Invalid world/u],
      ['stalled', 'process.stdin.resume();', /timed out/u],
    ] as const) {
      const adapter = join(directory, `${name}.mjs`);
      writeFileSync(adapter, script);
      const oracle = new NativeCoreOracle({
        homeId: 'home-failed', executable: process.execPath,
        executableArguments: [adapter], worldPath: directory,
        store, runtime: {} as EdgeRuntime, requestTimeoutMs: 500,
      });
      try {
        await assert.rejects(oracle.start(), message);
        await assert.rejects(oracle.mode('light-1', 'auto'), /not running/u);
      } finally {
        oracle.stop();
      }
    }
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

for (const failure of ['exit', 'timeout'] as const) {
  test(`native oracle recovers from ${failure} with checkpoint restore and honors explicit stop`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-oracle-recover-'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const adapter = join(directory, 'oracle.mjs');
    const marker = join(directory, 'starts');
    const restored = join(directory, 'restored');
    writeFileSync(adapter, `
      import {createInterface} from 'node:readline';
      import {existsSync, readFileSync, writeFileSync, appendFileSync} from 'node:fs';
      const marker = ${JSON.stringify(marker)};
      const generation = existsSync(marker) ? Number(readFileSync(marker, 'utf8')) + 1 : 1;
      writeFileSync(marker, String(generation));
      createInterface({input: process.stdin}).on('line', (line) => {
        if (line === 'PING') process.stdout.write('{"type":"ok"}\\n');
        else if (line.startsWith('RESTORE ')) {
          appendFileSync(${JSON.stringify(restored)}, String(generation));
          process.stdout.write('{"type":"ok"}\\n');
        } else if (line.startsWith('FRAME ')) {
          if (generation === 1) { ${failure === 'exit' ? 'process.exit(1);' : 'return;'} }
          const at = Number(line.split(' ')[1]);
          process.stdout.write(JSON.stringify({type:'runtime',at_ms:at,occupancy:[],zones:[],
            checkpoint:{captured_at_ms:at,tokens:[]}}) + '\\n');
        }
      });
    `);
    store.upsertHome({id: 'home-1', name: 'Home', lifecycle: 'shadow', worldRevision: 0, configRevision: 0, eventSequence: 0});
    store.saveCoreCheckpoint('home-1', {captured_at_ms: 1, tokens: []});
    const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
      secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'))});
    const oracle = new NativeCoreOracle({homeId: 'home-1', executable: process.execPath,
      executableArguments: [adapter], worldPath: directory, store, runtime,
      requestTimeoutMs: 500, restartMinimumMs: 1});
    try {
      await oracle.start();
      await assert.rejects(oracle.submit({homeId: 'home-1', monotonicMs: 2, observations: []}),
        failure === 'exit' ? /stopped/u : /timed out/u);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await oracle.submit({homeId: 'home-1', monotonicMs: 3, observations: []});
      const {readFileSync} = await import('node:fs');
      assert.equal(readFileSync(marker, 'utf8'), '2');
      assert.equal(readFileSync(restored, 'utf8'), '12');
      assert.deepEqual(store.coreCheckpoint('home-1')?.value, {captured_at_ms: 3, tokens: []});
      oracle.stop();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await assert.rejects(oracle.submit({homeId: 'home-1', monotonicMs: 4, observations: []}), /not running/u);
      assert.equal(readFileSync(marker, 'utf8'), '2');
    } finally {
      oracle.stop(); runtime.stop(); store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}
