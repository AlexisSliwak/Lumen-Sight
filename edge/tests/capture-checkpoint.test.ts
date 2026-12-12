import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import {prepareWorldReplacement} from '../services/active-world.js';
import {DeviceIdentity} from '../services/device-identity.js';
import {MobilePairingAuthority} from '../services/mobile-pairing.js';
import {MappingReconstructionService} from '../services/reconstruction.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

async function fixture(t: TestContext, beforeInstall?: (store: EdgeStore) => void) {
  const root = mkdtempSync(join(tmpdir(), 'lumen-upload-prefix-'));
  const captures = new CaptureSpool(join(root, 'captures.sqlite'), join(root, 'frames'));
  const store = new EdgeStore(join(root, 'home.sqlite'));
  const secrets = new SecretStore(join(root, 'secrets'), Buffer.alloc(32, 1).toString('base64'));
  const runtime = new EdgeRuntime({store, secrets, edgeId: 'synthetic'});
  runtime.syncHome({id: 'home', name: 'Home', worldRevision: 0, configRevision: 0,
    eventSequence: 0, lifecycle: 'draft'});
  runtime.setActiveLease(true);
  const adapter = join(root, 'native.mjs');
  const world = join(root, 'world');
  mkdirSync(world);
  writeFileSync(join(world, 'scene'), 'original');
  writeFileSync(adapter, `
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    const world = process.argv[process.argv.indexOf('--world') + 1];
    writeFileSync(join(world, 'scene'), 'candidate');
    console.log(JSON.stringify({decision: 'commit', world_revision: 1, qualified_frames: 1,
      voxel_count: 4, preview_revision: 1, reasons: [], preview_points: [[0, 1, 2]]}));
  `);
  const service = new MappingReconstructionService({captures, store, executable: process.execPath,
    executableArguments: [adapter], workingDirectory: join(root, 'work'),
    ...(beforeInstall ? {onWorldUpdated: async (_homeId: string, candidate: string) => {
      const activation = await prepareWorldReplacement(world, candidate);
      beforeInstall(store);
      return activation;
    }} : {}),
  });
  service.setWorld('home', world);
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const pairing = new MobilePairingAuthority(store, identity);
  const api = new EdgeApi({runtime, identity, pairing,
    captures, captureProcessor: service, bearerToken: 'local-test', port: 0, host: '127.0.0.1'});
  const {host, port} = await api.listen();
  const base = `http://${host}:${port}/api/v2/homes/home/captures`;
  const headers = {authorization: 'Bearer local-test', 'content-type': 'application/json'};
  const send = (id: string, action: string, body: Record<string, unknown> = {}) =>
    fetch(`${base}/${id}/${action}`, {method: 'POST', headers,
      body: JSON.stringify({capture_id: id, ...body})});
  t.after(async () => {
    await api.close();
    runtime.stop();
    store.close();
    captures.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {captures, store, send, base, headers, world, pairing};
}

function frame(captures: CaptureSpool, captureId: string, frameSequence: number, final = true) {
  const data = Buffer.alloc(12);
  data.writeUInt32BE(4, 4);
  data.writeFloatLE(1, 8);
  const hash = createHash('sha256').update(data).digest('hex');
  const id = {captureId, frameSequence, frameId: 'f' + frameSequence};
  captures.acceptChunk({...id, chunkIndex: 0, chunkCount: 1, sha256: hash, data});
  if (final) captures.completeFrame({...id, chunkSha256: [hash], metadata: {
    metric_depth: true, depth_format: 'float32_meters', depth_width: 1, depth_height: 1,
    depth_bytes_per_row: 4, depth_bytes: 4, width: 1, height: 1, timestamp_ns: 1,
    pose_confidence: 1, pose_transform_column_major: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    intrinsics_column_major: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  }});
}

test('named start refuses expired prefixes and finish checks every frame even for a legacy restart', async t => {
  const {send, captures, store} = await fixture(t);
  captures.start('pass', 'home');
  frame(captures, 'pass', 0);
  const resumed = await send('pass', 'start', {acknowledged_frames: 1});
  assert.deepEqual(await resumed.json(), {capture_id: 'pass', home_id: 'home', state: 'open',
    next_sequence: 1, frame_count: 1});
  captures.prune(Date.now() + 8 * 86_400_000);
  assert.equal((await send('pass', 'start', {acknowledged_frames: 1})).status, 410);
  assert.equal(captures.findSession('pass'), undefined);
  assert.equal((await send('pass', 'start', {first_sequence: 0})).status, 201);
  assert.equal((await send('pass', 'finish', {final_sequence: 0})).status, 400);
  frame(captures, 'pass', 1);
  assert.equal((await send('pass', 'finish', {final_sequence: 2})).status, 409);
  assert.equal(captures.checkpoint('pass').nextSequence, 0);
  frame(captures, 'pass', 0, false);
  assert.equal((await send('pass', 'finish', {final_sequence: 2})).status, 409);
  frame(captures, 'pass', 0);
  assert.equal(captures.checkpoint('pass').nextSequence, 2);
  for (const expected of [1, 3]) {
    assert.equal((await send('pass', 'finish', {final_sequence: expected})).status, 409);
    assert.equal(captures.session('pass').state, 'open');
  }
  assert.equal(store.home('home')?.worldRevision, 0);
});

test('capabilities and a candidate preview leave the world untouched until the exact review is approved', async t => {
  const {send, captures, base, headers, world, store} = await fixture(t);
  assert.deepEqual(await (await fetch(base, {headers})).json(), {
    home_id: 'home', world_revision: 0, registration_required: false, rgb_depth_fallback: false, active_lease: true,
  });
  captures.start('preview', 'home');
  frame(captures, 'preview', 0);
  const finish = (digest?: string) =>
    send('preview', 'finish', {final_sequence: 1, review: true, review_digest: digest});
  assert.equal((await finish('not-a-digest')).status, 400);
  assert.equal(captures.session('preview').state, 'open');
  const preview = await (await finish()).json();
  assert.equal(preview.state, 'review');
  assert.equal(preview.reconstruction.decision, 'pending');
  assert.equal(preview.reconstruction.voxel_count, 4);
  assert.deepEqual(preview.reconstruction.preview_points, [[0, 1, 2]]);
  const digest = preview.reconstruction.review_digest;
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(await (await finish('0'.repeat(64))).json(), preview);
  assert.equal(readFileSync(join(world, 'scene'), 'utf8'), 'original');
  assert.equal(store.home('home')?.worldRevision, 0);
  const committed = await (await finish(digest)).json();
  assert.equal(committed.state, 'complete');
  assert.equal(committed.reconstruction.decision, 'commit');
  assert.equal(readFileSync(join(world, 'scene'), 'utf8'), 'candidate');
  assert.equal(store.home('home')?.worldRevision, 1);
  assert.deepEqual((await (await finish(digest)).json()).reconstruction, committed.reconstruction);
  assert.equal((await send('preview', 'finish', {final_sequence: 2})).status, 409);
  assert.equal((await (await send('preview', 'start', {acknowledged_frames: 1})).json()).next_sequence, 1);

  captures.start('new-pass', 'home');
  frame(captures, 'new-pass', 0);
  const pending = await (await send('new-pass', 'finish', {final_sequence: 1})).json();
  assert.equal(pending.reconstruction.decision, 'pending');
  assert.deepEqual(pending.reconstruction.reasons, ['survey_anchors_required']);
  assert.equal(store.home('home')?.worldRevision, 1);
});

test('a discarded preview cannot be approved after its payload is released', async t => {
  const {send, captures, store} = await fixture(t);
  captures.start('discard', 'home');
  frame(captures, 'discard', 0);
  const preview = await send('discard', 'finish', {final_sequence: 1, review: true});
  const {reconstruction} = await preview.json();
  assert.equal((await send('discard', 'discard')).status, 200);
  assert.equal((await send('discard', 'finish', {final_sequence: 1, review: true,
    review_digest: reconstruction.review_digest})).status, 404);
  assert.equal(store.home('home')?.worldRevision, 0);
});

test('a configuration change during activation rolls files back and forces review of the new candidate', async t => {
  let change = true;
  const {send, captures, world, store} = await fixture(t, current => {
    if (!change) return;
    const home = current.home('home');
    assert.ok(home);
    current.upsertHome({...home, configRevision: home.configRevision + 1});
    change = false;
  });
  captures.start('race', 'home');
  frame(captures, 'race', 0);
  const finish = (review_digest?: string) =>
    send('race', 'finish', {final_sequence: 1, review: true, review_digest});
  const {reconstruction: first} = await (await finish()).json();
  const conflict = await finish(first.review_digest);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'revision_conflict');
  assert.equal(readFileSync(join(world, 'scene'), 'utf8'), 'original');
  assert.equal(store.home('home')?.worldRevision, 0);
  assert.equal(store.home('home')?.configRevision, 1);
  const {reconstruction: updated} = await (await finish(first.review_digest)).json();
  assert.notEqual(updated.review_digest, first.review_digest);
  assert.equal((await (await finish(updated.review_digest)).json()).reconstruction.decision, 'commit');
  assert.equal(store.home('home')?.worldRevision, 1);
});

test('a phone grant always requires a complete reviewed pass and cannot approve after revocation', async t => {
  const {captures, store, pairing, base} = await fixture(t);
  const pairingCode = pairing.create('home', 'https://controller.example.test').pairingCode;
  const device = generateKeyPairSync('ed25519');
  const devicePublicKey = device.publicKey.export({type: 'spki', format: 'der'}).subarray(-32).toString('base64url');
  const challenge = pairing.challenge('home', pairingCode, devicePublicKey);
  const proof = Buffer.from(['lumensight-mobile-pair-v2', challenge.pairingId, 'home', challenge.challenge].join('\0'));
  const phone = pairing.claim({homeId: 'home', pairingId: challenge.pairingId, devicePublicKey,
    signature: sign(null, proof, device.privateKey).toString('base64url')});
  const headers = {authorization: 'Bearer ' + phone.accessToken, 'content-type': 'application/json'};
  assert.equal((await fetch(base, {headers})).status, 200);
  assert.equal((await fetch(base.replace('/home/', '/other/'), {headers})).status, 403);
  const finish = (fields: Record<string, unknown>) =>
    fetch(base + '/phone/finish', {method: 'POST', headers, body: JSON.stringify({capture_id:'phone', ...fields})});
  captures.open('phone', 'home');
  frame(captures, 'phone', 0);
  assert.equal((await finish({})).status, 400);
  assert.equal(captures.session('phone').state, 'open');
  const preview = await (await finish({final_sequence: 1, review: false})).json();
  assert.equal(preview.state, 'review');
  assert.equal(store.home('home')?.worldRevision, 0);
  const session = pairing.sessions('home')[0];
  assert.ok(session);
  pairing.revoke('home', session.sessionId);
  assert.equal((await finish({final_sequence: 1, review_digest: preview.reconstruction.review_digest})).status, 401);
  assert.equal(store.home('home')?.worldRevision, 0);
});
