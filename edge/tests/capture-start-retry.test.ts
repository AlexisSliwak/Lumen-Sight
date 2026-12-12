import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeApi} from '../server.js';
import type {EdgeRuntime} from '../runtime.js';
import type {DeviceIdentity} from '../services/device-identity.js';
import {CaptureSpool} from '../services/capture.js';
import {EdgeStore} from '../services/store.js';
import {MappingReconstructionService} from '../services/reconstruction.js';

test('named start resumes a failed complete upload without reopening and lets mobile finish retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-capture-retry-'));
  const captures = new CaptureSpool(join(root, 'capture.sqlite'), join(root, 'frames'));
  const store = new EdgeStore(join(root, 'edge.sqlite'));
  const service = new MappingReconstructionService({captures, store, executable: process.execPath,
    executableArguments: [join(root, 'native.mjs')], workingDirectory: join(root, 'work')});
  const api = new EdgeApi({runtime: {} as EdgeRuntime, identity: {} as DeviceIdentity,
    captures, captureProcessor: service, bearerToken: 'test-admin', host: '127.0.0.1', port: 0});
  try {
    store.setActiveLease(true);
    store.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow', worldRevision: 0, configRevision: 0, eventSequence: 0});
    const address = await api.listen();
    const send = (id: string, action: string, home = 'home', bodyId = id) =>
      fetch(`http://${address.host}:${address.port}/api/v2/homes/${home}/captures/${id}/${action}`, {
        method: 'POST', headers: {authorization: 'Bearer test-admin', 'content-type': 'application/json'},
        body: JSON.stringify({capture_id: bodyId}),
      });
    assert.equal((await send('pass', 'start')).status, 201);
    assert.equal((await send('pass', 'start')).status, 201);
    assert.equal((await send('pass', 'start', 'home', 'different')).status, 400);
    const data = Buffer.alloc(12); data.writeUInt32BE(4, 4); data.writeFloatLE(1, 8);
    const hash = createHash('sha256').update(data).digest('hex');
    captures.acceptChunk({captureId: 'pass', frameId: 'frame', frameSequence: 0, chunkIndex: 0, chunkCount: 1, sha256: hash, data});
    captures.completeFrame({captureId: 'pass', frameId: 'frame', frameSequence: 0, chunkSha256: [hash], metadata: {
      metric_depth: true, depth_format: 'float32_meters', depth_width: 1, depth_height: 1, depth_bytes_per_row: 4,
      depth_bytes: 4, width: 1, height: 1, timestamp_ns: 1, pose_confidence: 1,
      pose_transform_column_major: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      intrinsics_column_major: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    }});
    assert.equal((await send('pass', 'finish')).status, 400);
    assert.equal(service.completedResult('home', 'pass'), undefined);
    assert.equal(captures.session('pass').state, 'complete');
    const before = captures.resume('pass');
    const resumed = await send('pass', 'start');
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json() as {state: string}).state, 'complete');
    assert.deepEqual(captures.resume('pass'), before);
    assert.equal((await send('pass', 'start', 'foreign')).status, 404);
    assert.throws(() => captures.start('pass', 'home'), /complete/u);
    assert.throws(() => captures.acceptChunk({captureId: 'pass', frameId: 'new', frameSequence: 1,
      chunkIndex: 0, chunkCount: 1, sha256: hash, data}), /complete|finished|open/iu);
    mkdirSync(join(root, 'world')); service.setWorld('home', join(root, 'world'));
    writeFileSync(join(root, 'native.mjs'), `console.log(JSON.stringify({decision:'pending',world_revision:0,qualified_frames:1,voxel_count:0,preview_revision:0,reasons:[],preview_points:[]}));`);
    assert.equal((await send('pass', 'finish')).status, 200);
    assert.equal(service.completedResult('home', 'pass')?.qualifiedFrames, 1);
    assert.equal(captures.findSession('pass'), undefined);
    assert.equal((await send('pass', 'start')).status, 200);
    assert.equal((await send('pass', 'finish')).status, 200);
    captures.start('cancelled', 'home'); captures.cancel('cancelled');
    assert.equal((await send('cancelled', 'start')).status, 400);
    assert.equal(captures.session('cancelled').state, 'cancelled');
  } finally {await api.close(); captures.close(); store.close(); rmSync(root, {recursive: true, force: true});}
});
