import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import {DeviceIdentity} from '../services/device-identity.js';
import {MobilePairingAuthority} from '../services/mobile-pairing.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

async function localApi(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-alignment-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const captures = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 7).toString('base64'));
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
  runtime.upsertHome({id: 'home', name: 'New home'});
  runtime.setActiveLease(true);
  const pairing = new MobilePairingAuthority(store, identity);
  pairing.authorize = token => token === 'capture-only' ? 'home' : undefined;
  const api = new EdgeApi({runtime, captures, identity, pairing, bearerToken: 'admin', port: 0});
  const address = await api.listen();
  t.after(async () => {
    await api.close();
    runtime.stop();
    captures.close();
    store.close();
    await rm(directory, {recursive: true, force: true});
  });
  const url = `http://127.0.0.1:${address.port}/api/v2/homes/`;
  const request = (path: string, token = 'admin', home = 'home') => fetch(url + home + '/' + path, {
    headers: {authorization: 'Bearer ' + token},
  });
  return {runtime, request, url};
}

const frame = () => ({width: 640, height: 640, rgb: new Uint8Array(640 * 640 * 3).fill(31)});
const preview = 'cameras/hall/calibration-frame';

test('the reference frame and sight data stay within the bound local admin session', async t => {
  const {runtime, request} = await localApi(t);
  const calls: string[][] = [];
  runtime.calibrationFrame = async (home, id) => {
    calls.push([home, id]);
    return frame();
  };
  for (const path of [preview, 'sight', 'readiness']) {
    assert.equal((await request(path, 'random')).status, 401);
    assert.equal((await request(path, 'capture-only')).status, 403);
    assert.notEqual((await request(path, 'admin', 'foreign')).status, 200);
  }
  assert.deepEqual(calls, []);
  const response = await request(preview);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-lumen-image-space'), 'rtmo_640');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), frame().rgb);
  assert.deepEqual(calls, [['home', 'hall']]);
  const sight = await request('sight');
  assert.deepEqual(await sight.json(), {home_id: 'home', world_revision: 0, age_ms: null, zones: []});
  const readiness = await request('readiness');
  assert.equal(readiness.status, 200);
  assert.match(await readiness.text(), /schema_v3_world_required/);
});

test('readiness names model records, keeps private bindings local and drops repaired examples', async t => {
  const {runtime, request} = await localApi(t);
  const world = {
    schemaVersion: 3 as const, propertyBoundaryConfirmed: true, portals: [], zones: [],
    cameras: [{id: 'wall', sourceBindingId: 'private-source', calibration: 'uncalibrated'}],
    fixtures: [{id: 'lamp', entityBindingId: 'light.private', location: 'indoor', managed: true, zoneIds: []}],
    sections: [{id: 'hall', confirmed: false, coverage: 'blind', occupancyPolicy: 'infer_from_portals'}],
  };
  runtime.setWorldConfiguration('home', world);
  const read = async () => {
    const response = await request('readiness');
    assert.equal(response.status, 200);
    const report: unknown = await response.json();
    assert.ok(report && typeof report === 'object' && 'blockers' in report);
    assert.doesNotMatch(JSON.stringify(report), /private/);
    assert.deepEqual(report.blockers, runtime.activationBlockers('home'));
    return 'affected' in report ? report.affected : undefined;
  };
  assert.deepEqual(await read(), [
    {code: 'camera_calibration_incomplete', kind: 'model_camera', id: 'wall'},
    {code: 'inferred_section_portal_coverage_incomplete', kind: 'section', id: 'hall'},
    {code: 'managed_fixture_not_selected', kind: 'model_fixture', id: 'lamp'},
    {code: 'section_confirmation_incomplete', kind: 'section', id: 'hall'},
  ]);
  runtime.setWorldConfiguration('home', {...world, sections: [], cameras: [], fixtures: []});
  assert.equal(await read(), undefined);
});

test('the edge rejects incomplete frames and discards a pending preview when released', async t => {
  const {runtime, request} = await localApi(t);
  runtime.calibrationFrame = async () => ({...frame(), rgb: new Uint8Array(10)});
  assert.equal((await request(preview)).status, 502);
  let calls = 0;
  runtime.calibrationFrame = async () => {
    calls++;
    runtime.releaseAuthority('home');
    return frame();
  };
  assert.equal((await request(preview)).status, 409);
  runtime.setActiveLease(true);
  assert.equal((await request(preview)).status, 409);
  assert.equal(calls, 1);
});

test('calibration uses explicit pixel coordinates and preserves measured heights', async t => {
  const {runtime, url} = await localApi(t);
  const measurements: Parameters<EdgeRuntime['calibrateCamera']>[] = [];
  runtime.calibrateCamera = async (...args) => {
    measurements.push(args);
    return {homeId: args[0], id: args[1], name: 'Hall', sourceKind: 'rtsp',
      sourceAddress: 'local', secretRef: 'local', state: 'online', calibrated: true,
      cloudFallbackActive: false, cloudFallbackAllowed: false, sampleFps: 5, observedAt: 0};
  };
  const correspondences = [0, 0, 0, 0, 1.1, 1.7, 2.2].map((y, i) => ({
    image_x: 10 * i, image_y: 30, world_x: i, world_z: 2, ...(y ? {world_y: y} : {}),
  }));
  const post = (extra: object) => fetch(url + 'home/cameras/hall/calibrate', {
    method: 'POST',
    headers: {authorization: 'Bearer admin', 'content-type': 'application/json',
      'idempotency-key': 'session-1', 'if-config-revision': '1'},
    body: JSON.stringify({correspondences, floor_y: 0, forward_world: [1, 0, 0], ...extra}),
  });
  for (const bad of [{image_space: 'source'}, {image_width: 5}, {sight_policy: 'arbitrary'},
    {forward_world: ['1', 0, 0]}, {correspondences: []}, {correspondences: Array(257).fill({})}]) {
    assert.equal((await post(bad)).status, 400);
  }
  assert.equal(measurements.length, 0);
  assert.equal((await post({image_space: 'source', image_width: 1920,
    image_height: 1080, sight_policy: 'in_view'})).status, 200);
  const args = measurements[0];
  assert.ok(args);
  assert.deepEqual(args.slice(0, 2), ['home', 'hall']);
  assert.deepEqual(args[2][0], {imageX: 0, imageY: 30, worldX: 0, worldZ: 2});
  assert.equal(args[2][4]?.worldY, 1.1);
  assert.deepEqual(args[7], {imageSpace: 'source', imageWidth: 1920, imageHeight: 1080, sightPolicy: 'in_view'});
});
