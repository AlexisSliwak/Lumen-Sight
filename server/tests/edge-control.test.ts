import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance} from 'fastify';
import WebSocket from 'ws';
import {fnv1a64} from '../../edge/managed-records.js';
import {
  CameraConnectionState, EdgeEnvelope, HomeLifecycle, LightOverrideMode, ReportedLightState,
  SectionClassification, SectionOccupancyConfidence, ZoneTransitionState, type EdgeCommand,
} from '../../shared/generated/lumen_v2.js';
import {decodeLiveEnvelope, edgeEnvelopeToControlMessage, EDGE_PROTOBUF_SUBPROTOCOL, LIVE_PROTOBUF_SUBPROTOCOL,
  encodeLiveRuntimeEvent, encodeLiveSnapshot} from '../../shared/protocol-v2.js';
import type {RuntimeEvent, RuntimeSnapshot} from '../../shared/contracts.js';
import {createControlPlane} from '../app.js';
import {activationReadiness, lightTopologyBlockers} from '../activation.js';
import {EdgeTelemetry} from '../edge-telemetry.js';
import {LiveFrames} from '../live-frames.js';
import {
  EDGE_MESSAGE_BYTES, EdgeSnapshotAssembler, SNAPSHOT_CHUNK_BYTES, SNAPSHOT_LIMIT_BYTES, SNAPSHOT_TIMEOUT_MS,
} from '../edge-snapshot.js';
import {managedHomeTemplateBundle} from '../managed-world-template.js';
import {sha256} from '../security.js';
import {ControlRepository, MemoryEventBus, MemorySnapshotStore, MemoryStatePersistence} from '../store.js';
import {inspectWorldConfiguration} from '../world-configuration.js';
import {
  authenticated, collectBinaryEdgeEnvelopes, edgeClaimProof, edgeReleaseAttestation, registerOwner,
} from './control-fixtures.js';

const writer = {id: 'controller-1', credential: 'control-fixture'};
const api = '/api/v2';

class ControlledSnapshots extends MemorySnapshotStore {
  puts = 0;
  beforePut: (() => Promise<void>) | undefined;
  override async put(content: Uint8Array): Promise<string> {
    this.puts++;
    await this.beforePut?.();
    return super.put(content);
  }
}

async function coordinator(
  t: TestContext,
  persistence = new MemoryStatePersistence(),
  snapshots = new ControlledSnapshots(),
  eventBus = new MemoryEventBus(),
) {
  const repository = new ControlRepository(persistence);
  const app = await createControlPlane({
    repository, snapshots, eventBus,
    config: {
      host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1:8787',
      signingSecret: 'test-signing-secret-with-at-least-32-bytes',
      environment: 'test', allowInMemoryDependencies: true,
    },
  });
  t.after(async () => app.close());
  return {app, repository, persistence, snapshots, eventBus};
}

/** A minimal valid checksummed assignment in an otherwise empty managed archive. */
function authoredBundle(confirmed = true): Buffer {
  const records = Buffer.from([
    'property 1 0 3 1 3 0 0 0 5 0 0 0 0 5',
    'section "entry" "Entry" 0 3 indoor covered direct_visibility_only "floor-1" 1 600000 3 0 0 0 5 0 0 0 0 5',
    'camera "camera-1" 0 2 0 0 0 0 640 480 500 500 320 240 "camera-1" calibrated -1 0 -1 1 3 5 0 0',
    `zone "zone-entry" 0 0 0 5 3 5 general 0 5000 "entry" ${confirmed ? 1 : 0} 1 "fixture-1"`,
    'fixture "fixture-1" "Entry light" "light.entry" indoor 0 1 auto 1 "zone-entry"',
    '',
  ].join('\n'));
  const bundle = managedHomeTemplateBundle();
  const offset = bundle.indexOf(Buffer.from('managed.lmc\0'));
  assert.ok(offset >= 0 && offset % 512 === 0);
  const header = bundle.subarray(offset, offset + 512);
  header.write(records.length.toString(8).padStart(11, '0'), 124, 'ascii');
  header.fill(0x20, 148, 156);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const field = '"managed.lmc": "';
  const checksum = bundle.indexOf(field);
  assert.ok(checksum > 0);
  bundle.write(fnv1a64(records), checksum + field.length, 'ascii');
  return Buffer.concat([bundle.subarray(0, offset + 512), records,
    Buffer.alloc((512 - records.length % 512) % 512), bundle.subarray(offset + 512)]);
}

async function property(t: TestContext, active = false, eventBus = new MemoryEventBus()) {
  const control = await coordinator(t, undefined, undefined, eventBus);
  const {app, repository} = control;
  const {accessToken} = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: `${api}/homes`,
    headers: authenticated(accessToken, randomUUID()), payload: {name: 'Studio'}});
  assert.equal(created.statusCode, 201, created.body);
  const homeId = created.json<{home_id: string}>().home_id;
  const identity = generateKeyPairSync('ed25519');
  const lifecycle = active ? 'active' : 'shadow';
  await repository.mutate((state) => {
    const now = new Date().toISOString();
    state.edgeCredentials.push({
      edgeId: writer.id, homeId, credentialHash: sha256(writer.credential), revokedAt: null,
      publicKey: identity.publicKey.export({format: 'pem', type: 'spki'}).toString(), createdAt: now,
    });
    state.homes = state.homes.map((home) => ({
      ...home,
      summary: {...home.summary, lifecycle, lifecycleStatus: 'applied',
        appliedLifecycle: lifecycle, appliedConfigRevision: home.summary.configRevision},
      edge: {...home.edge, id: writer.id, state: 'online', lastSeenAt: now,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString()},
      worldConfiguration: inspectWorldConfiguration(authoredBundle()),
      cameras: [{
        id: 'camera-1', homeId, name: 'Entry', sourceKind: 'rtsp', profile: 'manual',
        state: 'online', calibrated: true, eyeCalibrated: true, reprojectionError: 0.5, inferenceFps: 5,
        cloudInferenceEnabled: true, cloudInferenceActive: false, lastFrameAt: null, lastHealthAt: now,
      }],
      lights: [{
        id: 'selected-light', homeId, entityId: 'light.entry', displayName: 'Entry',
        classification: 'indoor', zoneIds: ['zone-entry'], managed: true,
        inferredOccupancyEligible: false, overrideMode: 'auto', desiredOn: true,
        connected: true, reportedState: 'on', lastReason: 'direct_visibility', observedAt: now,
      }],
    }));
  });
  const path = `${api}/homes/${homeId}`;
  const post = (suffix: string, payload: Record<string, unknown>, key: string = randomUUID()) =>
    app.inject({method: 'POST', url: path + suffix, headers: authenticated(accessToken, key), payload});
  const upload = (content: Uint8Array, revision: number, key: string, instance = app, edge = writer) =>
    instance.inject({method: 'PUT', url: `${api}/edges/${edge.id}/homes/${homeId}/world`,
      headers: {authorization: `Edge ${edge.credential}`, 'idempotency-key': key},
      payload: {content_base64: Buffer.from(content).toString('base64'), expected_world_revision: revision}});
  const read = async (instance = app) => {
    const result = await instance.inject({url: path + '/runtime', headers: authenticated(accessToken)});
    assert.equal(result.statusCode, 200, result.body);
    return result.json<{
      lifecycle: string; lifecycle_status: string; applied_lifecycle: string | null;
      lifecycle_error: string | null; applied_config_revision: number | null;
      config_revision: number; world_revision: number; event_sequence: number;
      edge: {state: string; lease_expires_at: string | null};
      zones: {id: string; active: boolean}[];
      occupancy: {section_id: string; count: number}[];
      occupancy_corrections?: {correction_id: string; status: string}[];
      cameras: Array<{calibrated: boolean; eye_calibrated: boolean | null; health_issue?: string | null;
        calibration_status: string; calibration_error: string | null;
        cloud_inference_active: boolean | null; cloud_inference_enabled: boolean; state: string;
        last_health_at: string | null; last_frame_at: string | null; reprojection_error: number | null}>;
      lights: Array<{zone_ids: string[]; desired_on: boolean; connected: boolean; reported_state: string;
        last_reason: string | null; override_mode: string; override_id?: string; override_until?: string | number}>;
    }>();
  };
  return {...control, homeId, identity, accessToken, path, post, upload, read};
}

async function beginConnection(
  t: TestContext, app: FastifyInstance, homeId: string, edge = writer, cursor = 0, configRevision = 1,
) {
  if (!app.server.listening) await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `ws://127.0.0.1:${address.port}${api}`;
  const socket = new WebSocket(url + '/events', EDGE_PROTOBUF_SUBPROTOCOL,
    {headers: {'x-lumen-edge-id': edge.id, authorization: `Edge ${edge.credential}`}});
  t.after(() => socket.terminate());
  const next = collectBinaryEdgeEnvelopes(socket);
  const send = (envelope: EdgeEnvelope) => socket.send(EdgeEnvelope.encode(envelope).finish());
  await once(socket, 'open');
  send(EdgeEnvelope.create({edgeId: edge.id, payload: {$case: 'hello', value: {
    protocolVersion: 2, edgeId: edge.id, homes: [{homeId, eventSequence: cursor, configRevision}],
  }}}));
  const command = async (action: string) => {
    const result = (await next()).payload;
    assert.ok(result?.$case === 'command');
    assert.equal(result.value.action, action);
    return result.value;
  };
  const respond = (request: EdgeCommand, ok: boolean, revision: number, result: object, scope = homeId) => {
    const {idempotencyKey} = request;
    send(EdgeEnvelope.create({
      homeId: scope, edgeId: edge.id, idempotencyKey,
      payload: {$case: 'commandResult', value: {
        homeId: scope, idempotencyKey, ok, configRevision: revision, resultJson: Buffer.from(JSON.stringify(result)),
        errorMessage: ok ? '' : 'Local failure at rtsp://PRIVATE_SOURCE_MARKER',
      }},
    }));
  };
  return {socket, url, next, command, send, respond};
}

async function connect(
  t: TestContext, app: FastifyInstance, homeId: string, edge = writer, cursor = 0, configRevision = 1,
) {
  const connection = await beginConnection(t, app, homeId, edge, cursor, configRevision);
  assert.equal((await connection.next()).payload?.$case, 'ready');
  return connection;
}

async function committed(repository: ControlRepository, key: string) {
  for (let i = 0; i < 200; i++) {
    const saved = repository.read((state) => state.edgeCommands.find((row) =>
      row.idempotencyKey === key && row.completedAt !== null));
    if (saved) return saved;
    await delay(5);
  }
  assert.fail('Timed out waiting for a committed edge receipt.');
}

async function withSpareLight(t: TestContext) {
  const f = await property(t);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => {
      const source = home.lights[0];
      assert.ok(source);
      return {...home, lights: [...home.lights, {...source, id: 'old', entityId: 'light.spare',
        managed: false, zoneIds: [], connected: false, reportedState: 'unavailable'}]};
    });
  });
  const review = {expected_config_revision: 1, expected_world_revision: 0, expected_edge_id: writer.id,
    expected_entity_id: 'light.spare'};
  const retire = (body: Record<string, unknown> = review, key?: string) => f.post('/lights/old/retire', body, key);
  return {...f, review, retire};
}

test('retirement syncs only the reviewed catalog change in confirmed Shadow and survives reconnect', async t => {
  const f = await withSpareLight(t);
  const original = await f.read();
  const result = await f.retire(f.review, 'retirement-unique');
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), {home_id: f.homeId, light_id: 'old', entity_id: 'light.spare',
    retired: true, config_revision: 2});
  const changed = await f.read();
  assert.equal(changed.config_revision, 2);
  assert.equal(changed.lifecycle_status, 'queued');
  assert.equal(changed.world_revision, original.world_revision);
  assert.equal(changed.event_sequence, original.event_sequence + 1);
  assert.deepEqual(changed.lights, original.lights.slice(0, 1));
  assert.deepEqual(changed.cameras, original.cameras);
  const replay = await f.retire(f.review, 'retirement-unique');
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), result.json());
  const restarted = await coordinator(t, f.persistence, f.snapshots);
  const edge = await connect(t, restarted.app, f.homeId);
  const sync = await edge.command('home.sync');
  assert.equal(sync.expectedConfigRevision, 2);
  const catalog: {lights: {id: string}[]; home: {lifecycle: string}} =
    JSON.parse(Buffer.from(sync.payloadJson).toString());
  assert.equal(catalog.home.lifecycle, 'shadow');
  assert.deepEqual(catalog.lights.map(row => row.id), ['selected-light']);
  edge.respond(sync, true, 2, {lifecycle: 'shadow', config_revision: 2});
  await committed(restarted.repository, sync.idempotencyKey);
  assert.equal(restarted.repository.read(s => s.edgeCommands.length), 1);
  const settled = await f.read(restarted.app);
  assert.equal(settled.lifecycle_status, 'applied');
  assert.equal(settled.applied_config_revision, 2);
  assert.deepEqual(settled.lights, changed.lights);
  const late = await restarted.app.inject({method: 'POST', url: api + '/edges/' + writer.id + '/runtime',
    headers: {authorization: 'Edge ' + writer.credential, 'idempotency-key': 'late-retired-report'},
    payload: {lights: [{light_id: 'old', reported_state: 'on', connected: true}]}});
  assert.equal(late.statusCode, 200, late.body);
  assert.deepEqual((await f.read(restarted.app)).lights, changed.lights);
});

test('retirement refuses changed reviews, a missing writer, pending work and non-Owners', async t => {
  const f = await withSpareLight(t);
  const original = await f.read();
  for (const field of Object.keys(f.review)) {
    const response = await f.retire({...f.review, [field]: undefined});
    assert.equal(response.statusCode, 428, response.body);
  }
  for (const changed of [{expected_config_revision: 0}, {expected_world_revision: 1},
    {expected_edge_id: 'previous'}, {expected_entity_id: 'light.other'}]) {
    const result = await f.retire({...f.review, ...changed});
    assert.equal(result.statusCode, 409, result.body);
  }
  assert.deepEqual(await f.read(), original);
  const lease = original.edge.lease_expires_at;
  await f.repository.mutate(s => {
    s.homes = s.homes.map(h => ({...h, edge: {...h.edge, leaseExpiresAt: new Date(0).toISOString()}}));
  });
  assert.equal((await f.retire()).statusCode, 409);
  await f.repository.mutate(s => {
    s.homes = s.homes.map(h => ({...h, edge: {...h.edge, leaseExpiresAt: lease}}));
  });
  const pending = await f.post('/lights/selected-light/set', {mode: 'forced_on'});
  assert.equal(pending.statusCode, 200, pending.body);
  const blocked = await f.retire();
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.match(blocked.body, /pending/i);
  await f.repository.mutate(s => {
    s.memberships = s.memberships.map(m => ({...m, role: 'manager'}));
  });
  assert.equal((await f.retire()).statusCode, 403);
  assert.equal((await f.read()).lights.length, 2);
});

test('retirement blocks overrides, assignments, active modes and both authored fixture identities', async t => {
  const f = await withSpareLight(t);
  const home = f.repository.read(s => s.homes[0]);
  assert.ok(home?.worldConfiguration);
  const world = home.worldConfiguration;
  const fixture = world.fixtures[0];
  assert.ok(fixture);
  for (const mutation of [
    {...home, summary: {...home.summary, lifecycle: 'active' as const}},
    {...home, summary: {...home.summary, appliedLifecycle: 'active' as const}},
    {...home, summary: {...home.summary, appliedConfigRevision: 0}},
    {...home, summary: {...home.summary, lifecycleStatus: 'unconfirmed' as const}},
    {...home, worldConfiguration: null},
    ...[{managed: true}, {zoneIds: ['zone-entry']}, {overrideMode: 'forced_off' as const},
      {overrideMode: 'external_override' as const}, {overrideId: 'unsettled'}].map(change =>
      ({...home, lights: home.lights.map(light => light.id === 'old' ? {...light, ...change} : light)})),
    ...[{id: 'old'}, {entityBindingId: 'light.spare'}].map(change =>
      ({...home, worldConfiguration: {...world, fixtures: [{...fixture, ...change}]}})),
    {...home, worldConfiguration: {...world, zones: world.zones.map(zone => ({...zone, fixtureIds: ['old']}))}},
  ]) {
    await f.repository.mutate(s => { s.homes = [mutation]; });
    const result = await f.retire();
    assert.equal(result.statusCode, 409, result.body);
    assert.equal((await f.read()).lights.length, 2);
  }
  assert.equal(f.repository.read(s => s.edgeCommands.length), 0);
  await f.repository.mutate(s => { s.homes = [home]; });
  assert.equal((await f.retire()).statusCode, 200);
});

test('phone and desktop classification use the same documented review, roles and fields', async t => {
  const {app} = await coordinator(t);
  const response = await app.inject({url: api + '/openapi.json'});
  const {paths} = response.json<{paths: Record<string, Record<string, {
    parameters: {$ref: string}[]; description: string;
    requestBody: {content: {'application/json': {schema: {required: string[];
      properties: {classification: {enum: string[]}; inferred_occupancy_eligible: {type: string}}}}}};
    responses: Record<string, unknown>;
  }>>}>();
  const light = api + '/homes/{home_id}/lights/{light_id}/';
  const phone = paths[light + 'classification']?.patch;
  assert.ok(phone);
  assert.deepEqual(phone, paths[light + 'classify']?.post);
  assert.ok(paths[light + 'mode']?.patch);
  assert.match(phone.description, /Manager/i);
  assert.match(phone.description, /Owner/);
  assert.deepEqual(phone.parameters.map(p => p.$ref.split('/').at(-1)), ['HomeId', 'LightId', 'IdempotencyKey']);
  const schema = phone.requestBody.content['application/json'].schema;
  assert.deepEqual(schema.required, ['classification', 'expected_config_revision']);
  assert.deepEqual(schema.properties.classification.enum, ['indoor', 'outdoor_property']);
  assert.equal(schema.properties.inferred_occupancy_eligible.type, 'boolean');
  for (const code of ['200', '400', '403', '409', '428']) assert.ok(phone.responses[code]);
});

test('pairing expires at the last valid offer across quiet reads, replay and reconnect', async t => {
  const {app, repository} = await coordinator(t);
  const {accessToken} = await registerOwner(app);
  const headers = authenticated(accessToken);
  const created = await app.inject({method: 'POST', url: api + '/homes',
    headers: authenticated(accessToken, randomUUID()), payload: {name: 'Home'}});
  const path = api + '/homes/' + created.json<{home_id: string}>().home_id;
  const read = async () => {
    const reply = await app.inject({url: path + '/runtime', headers});
    assert.equal(reply.statusCode, 200, reply.body);
    const runtime = reply.json<{event_sequence: number; config_revision: number;
      edge: {state: string; pairing_expires_at?: string; lease_expires_at: null}}>();
    const status = await app.inject({url: path + '/edge', headers});
    assert.equal(status.statusCode, 200, status.body);
    assert.partialDeepStrictEqual(runtime.edge, status.json());
    return runtime;
  };
  const pair = (revision: number, key = randomUUID()) => app.inject({method: 'POST',
    url: path + '/edge/pair', headers: authenticated(accessToken, key), payload: {expected_config_revision: revision}});
  const start = Date.now();
  t.mock.timers.enable({apis: ['Date'], now: start});
  const first = await pair((await read()).config_revision);
  assert.equal(first.statusCode, 201, first.body);
  const oldDeadline = first.json<{expires_at: string}>().expires_at;
  const pending = await read();
  assert.equal(pending.edge.pairing_expires_at, oldDeadline);
  assert.equal(pending.edge.lease_expires_at, null);
  t.mock.timers.tick(20_000);
  const key = randomUUID();
  const second = await pair(pending.config_revision, key);
  const deadline = second.json<{expires_at: string}>().expires_at;
  assert.notEqual(deadline, oldDeadline);
  t.mock.timers.setTime(Date.parse(oldDeadline));
  assert.equal((await read()).edge.pairing_expires_at, deadline);
  t.mock.timers.setTime(Date.parse(deadline) - 1);
  const last = await read();
  assert.equal(last.edge.state, 'pairing');
  t.mock.timers.tick(1);
  const expired = await read();
  assert.equal(expired.edge.state, 'unpaired');
  assert.equal(expired.edge.pairing_expires_at, undefined);
  assert.equal(expired.config_revision, last.config_revision);
  assert.equal(expired.event_sequence, last.event_sequence);
  assert.equal(repository.read(s => s.edgePairings.length), 2, 'no write required for expiry');
  const retried = await pair(pending.config_revision, key);
  assert.equal(retried.statusCode, 410, retried.body);
  assert.doesNotMatch(retried.body, /pairing_code/);
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const viewer = new WebSocket(`ws://127.0.0.1:${address.port}${path}/events?after_sequence=${last.event_sequence}`,
    LIVE_PROTOBUF_SUBPROTOCOL, {headers});
  t.after(() => viewer.terminate());
  const messages: ReturnType<typeof decodeLiveEnvelope>[] = [];
  viewer.on('message', data => {
    assert.ok(Buffer.isBuffer(data));
    messages.push(decodeLiveEnvelope(data));
  });
  await once(viewer, 'message');
  await received(viewer);
  const live = messages.at(-1)?.payload;
  assert.ok(live?.$case === 'runtimeSnapshot');
  assert.equal(live.value.edge?.diagnostic, 'unpaired');
  assert.equal(live.value.eventSequence, last.event_sequence);
  assert.equal((await pair(last.config_revision)).statusCode, 201);
  assert.equal((await read()).edge.state, 'pairing');
});

test('correction receipts settle independently of reported counts, later edits and reconnect', async t => {
  const f = await property(t);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, ...new EdgeTelemetry(home).replace({
      occupancy: [{sectionId: 'entry', kind: 'indoor', count: 3, confidence: 'confirmed'}],
    })}));
  });
  const submit = (key: string) => f.post('/occupancy/entry/reconcile',
    {count: 2, expected_count: 3, expected_edge_id: writer.id, expected_world_revision: 0}, key);
  const first = await submit('count-first-review');
  assert.equal(first.statusCode, 202, first.body);
  const second = await submit('count-later-review');
  assert.equal(second.statusCode, 202, second.body);
  const ids = [first, second].map(response => response.json<{correction_id: string}>().correction_id);
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1]);
  const check = async (statuses: string[], instance = f.app) => {
    const current = await f.read(instance);
    assert.equal(current.occupancy[0]?.count, 3);
    assert.deepEqual(current.occupancy_corrections?.map(row => row.status), statuses);
    assert.deepEqual(current.occupancy_corrections?.map(row => row.correction_id), ids);
    for (const row of current.occupancy_corrections ?? []) {
      assert.partialDeepStrictEqual(row, {section_id: 'entry', requested_count: 2, world_revision: 0});
    }
    assert.doesNotMatch(JSON.stringify(current), /PRIVATE_SOURCE_MARKER|count-first-review|count-later-review/);
  };
  await check(['queued', 'queued']);
  const edge = await connect(t, f.app, f.homeId);
  const rejected = await edge.command('occupancy.reconcile');
  edge.respond(rejected, false, 1, {});
  await committed(f.repository, rejected.idempotencyKey);
  await check(['rejected', 'queued']);
  const replay = await submit('count-first-review');
  assert.deepEqual(replay.json(), first.json());
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  const accepted = await edge.command('occupancy.reconcile');
  edge.respond(accepted, true, 1, {completed: true});
  await committed(f.repository, accepted.idempotencyKey);
  await check(['rejected', 'applied']);
  assert.equal(f.repository.read(s => s.edgeCommands.length), 2);
  const restarted = await coordinator(t, f.persistence, f.snapshots);
  await check(['rejected', 'applied'], restarted.app);
  const viewer = new WebSocket(edge.url + '/homes/' + f.homeId + '/events',
    LIVE_PROTOBUF_SUBPROTOCOL, {headers: authenticated(f.accessToken)});
  t.after(() => viewer.terminate());
  const messages: ReturnType<typeof decodeLiveEnvelope>[] = [];
  viewer.on('message', data => {
    assert.ok(Buffer.isBuffer(data));
    messages.push(decodeLiveEnvelope(data));
  });
  await once(viewer, 'message');
  await received(viewer);
  const live = messages.at(-1)?.payload;
  assert.ok(live?.$case === 'runtimeSnapshot');
  assert.deepEqual(live.value.occupancyCorrections.map(row => row.correctionId), ids);
  assert.deepEqual(live.value.occupancyCorrections.map(row => row.status), ['rejected', 'applied']);
});

test('a full correction queue protects pending work, rejects ambiguous success and clears on release', async t => {
  const f = await property(t);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, ...new EdgeTelemetry(home).replace({
      occupancy: [{sectionId: 'entry', kind: 'indoor', count: 3, confidence: 'confirmed'}],
    })}));
  });
  const submit = (index: number) => f.post('/occupancy/entry/clear',
    {expected_count: 3, expected_edge_id: writer.id, expected_world_revision: 0}, 'correction-' + index);
  const ids: string[] = [];
  for (let index = 0; index < 32; ++index) {
    const response = await submit(index);
    assert.equal(response.statusCode, 202, response.body);
    ids.push(response.json<{correction_id: string}>().correction_id);
  }
  assert.equal(new Set(ids).size, 32);
  const full = await f.read();
  const refused = await submit(32);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal(refused.json<{error: {code: string}}>().error.code, 'corrections_pending');
  assert.equal((await submit(0)).headers['idempotency-replayed'], 'true');
  assert.deepEqual(await f.read(), full);
  const edge = await connect(t, f.app, f.homeId);
  const command = await edge.command('occupancy.reconcile');
  assert.equal(command.idempotencyKey, 'correction-0');
  edge.respond(command, true, 1, {completed: true, diagnostic: 'PRIVATE_SOURCE_MARKER'});
  await committed(f.repository, command.idempotencyKey);
  const uncertain = await f.read();
  assert.equal(uncertain.occupancy[0]?.count, 3);
  assert.equal(uncertain.occupancy_corrections?.[0]?.status, 'unconfirmed');
  assert.doesNotMatch(JSON.stringify(uncertain), /PRIVATE_SOURCE_MARKER/);
  const replacement = await submit(32);
  assert.equal(replacement.statusCode, 202, replacement.body);
  const expected = [...ids.slice(1), replacement.json<{correction_id: string}>().correction_id];
  const remaining = (await f.read()).occupancy_corrections;
  assert.deepEqual(remaining?.map(row => row.correction_id), expected);
  assert.ok(remaining?.every(row => row.status === 'queued'));
  assert.equal((await submit(0)).headers['idempotency-replayed'], 'true');
  assert.deepEqual((await f.read()).occupancy_corrections, remaining);
  const release = await f.post('/edge/release', {
    release_attestation: edgeReleaseAttestation(f.identity, f.homeId, writer.id),
    expected_config_revision: 1,
  }, 'release-after-corrections');
  assert.equal(release.statusCode, 200, release.body);
  assert.deepEqual((await f.read()).occupancy_corrections ?? [], []);
  const restarted = await coordinator(t, f.persistence, f.snapshots);
  assert.deepEqual((await f.read(restarted.app)).occupancy_corrections ?? [], []);
});

test('activation binds the reviewed world even when configuration has not changed', async t => {
  const f = await property(t);
  const initial = await f.read();
  const body = {lifecycle: 'active', expected_config_revision: initial.config_revision,
    expected_world_revision: initial.world_revision};
  assert.equal((await f.upload(authoredBundle(), 0, 'replacement')).statusCode, 200);
  const current = await f.read();
  assert.equal(current.config_revision, initial.config_revision);
  const stale = await f.post('/lifecycle', body);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json<{error: {code: string}}>().error.code, 'revision_conflict');
  assert.equal((await f.post('/lifecycle', {...body, expected_world_revision: '1'})).statusCode, 400);
  assert.deepEqual(await f.read(), current);
  const fresh = {...body, expected_world_revision: current.world_revision};
  const accepted = await f.post('/lifecycle', fresh, 'confirmed-world');
  assert.equal(accepted.statusCode, 200, accepted.body);
  const retry = await f.post('/lifecycle', fresh, 'confirmed-world');
  assert.equal(retry.headers['idempotency-replayed'], 'true');
  assert.deepEqual(retry.json(), accepted.json());
  const edge = await connect(t, f.app, f.homeId);
  const activation = await edge.command('lifecycle.set');
  assert.deepEqual(JSON.parse(Buffer.from(activation.payloadJson).toString()), {
    lifecycle: 'active', expected_world_revision: current.world_revision,
  });
  edge.respond(activation, false, initial.config_revision, {});
  await committed(f.repository, activation.idempotencyKey);
  assert.equal((await f.read()).lifecycle, 'shadow');
});

test('occupancy writes check the reviewed controller, count and world atomically and preserve accepted retries', async t => {
  const f = await property(t);
  const report = (count: number) => f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, ...new EdgeTelemetry(home).replace({
      occupancy: [{sectionId: 'entry', kind: 'indoor', count, confidence: 'confirmed'}],
    })}));
  });
  await report(2);
  const before = await f.read();
  const review = {expected_edge_id: writer.id, expected_world_revision: before.world_revision, expected_count: 2};
  for (const action of ['clear', 'reconcile']) {
    const path = '/occupancy/entry/' + action;
    const intent = action === 'clear' ? review : {...review, count: 1};
    for (const change of [{expected_count: 0}, {expected_world_revision: 1}, {expected_edge_id: 'replacement'}]) {
      const stale = await f.post(path, {...intent, ...change});
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json<{error: {code: string}}>().error.code, 'revision_conflict');
    }
    for (const change of [{expected_count: -1}, {expected_count: null}, {expected_world_revision: 0.5},
      {expected_edge_id: null}, {expected_edge_id: '  '}, {expected_edge_id: 1}]) {
      assert.equal((await f.post(path, {...intent, ...change})).statusCode, 400);
    }
  }
  assert.deepEqual(await f.read(), before);
  assert.equal(f.repository.read(state => state.edgeCommands.length), 0);
  const clear = () => f.post('/occupancy/entry/clear', review, 'reviewed-clear');
  const accepted = await clear();
  assert.equal(accepted.statusCode, 202);
  await report(3);
  const replay = await clear();
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), accepted.json());
  assert.equal((await f.read()).occupancy[0]?.count, 3);
  assert.equal(f.repository.read(state => state.edgeCommands.length), 1);
  const updated = await f.post('/occupancy/entry/reconcile', {...review, expected_count: 3, count: 2});
  assert.equal(updated.statusCode, 202);
  const edge = await connect(t, f.app, f.homeId);
  for (const [expected_count, count] of [[2, 0], [3, 2]]) {
    const command = await edge.command('occupancy.reconcile');
    assert.deepEqual(JSON.parse(Buffer.from(command.payloadJson).toString()), {
      section_id: 'entry', count, expected_world_revision: before.world_revision, expected_count,
    });
    edge.respond(command, true, before.config_revision, {completed: true});
  }
});

test('a delayed correction cannot follow a controller handoff at the same world and count', async t => {
  const f = await property(t);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, ...new EdgeTelemetry(home).replace({
      occupancy: [{sectionId:'entry',kind:'indoor',count:2,confidence:'confirmed'}],
    })}));
  });
  const before = await f.read();
  const review = {expected_edge_id: writer.id, expected_world_revision: before.world_revision, expected_count: 2, count: 4};
  const path = '/occupancy/entry/reconcile';
  const accepted = await f.post(path, review, 'accepted-before-handoff');
  assert.equal(accepted.statusCode, 202);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, edge: {...home.edge, id: 'replacement'},
      summary: {...home.summary, configRevision: home.summary.configRevision + 2}}));
  });
  const replay = await f.post(path, review, 'accepted-before-handoff');
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), accepted.json());
  const delayed = await f.post(path, review, 'delayed-until-handoff');
  assert.equal(delayed.statusCode, 409);
  assert.equal(delayed.json<{error:{code:string}}>().error.code, 'revision_conflict');
  assert.deepEqual(f.repository.read(state => state.edgeCommands.map(item => item.edgeId)), [writer.id]);
  const renewed = await f.post(path, {...review, expected_edge_id: 'replacement'});
  assert.equal(renewed.statusCode, 202);
  assert.deepEqual(f.repository.read(state => state.edgeCommands.map(item => item.edgeId)), [writer.id, 'replacement']);
});

test('count corrections reject unsupported readings and unconfirmed published sections before queuing', async t => {
  const f = await property(t);
  for (const [coverage, inferred, confirmed] of [
    ['covered', true, true], ['partial', false, true], ['blind', false, true], ['blind', true, false], ['blind', true, true],
  ] as const) {
    await f.repository.mutate(state => {
      const home = state.homes[0];
      const world = home?.worldConfiguration;
      assert.ok(home && world);
      const adjusted = {...home, summary: {...home.summary, worldRevision: 1},
        worldConfiguration: {...world, sections: world.sections.map(section =>
          ({...section, coverage: 'blind', occupancyPolicy: 'infer_from_portals', confirmed}))}};
      state.homes = [{...adjusted, ...new EdgeTelemetry(adjusted).replace({
        occupancy: [{sectionId: 'entry', kind: 'indoor', count: 2, confidence: 'confirmed',
          coverage, inferredOccupancyEnabled: inferred}],
      })}];
    });
    const eligible = coverage === 'blind' && inferred && confirmed;
    for (const key of ['clear','reconcile']) {
      const response = await f.post('/occupancy/entry/' + key, {
        ...(key === 'reconcile' ? {count: 3} : {}), expected_world_revision: 1, expected_count: 2,
      });
      assert.equal(response.statusCode, eligible ? 202 : 422, response.body);
      if (!eligible) assert.equal(response.json<{error: {code: string}}>().error.code, 'invalid_occupancy');
    }
    assert.equal(f.repository.read(state => state.edgeCommands.length), eligible ? 2 : 0);
  }
});

test('active world writes recheck commissioning at publication, including a pause in flight', async (t) => {
  const f = await property(t, true);
  const initial = await f.read();
  const before = f.snapshots.puts;
  for (const content of [managedHomeTemplateBundle(), authoredBundle(false), Buffer.from('uninspectable')]) {
    const response = await f.upload(content, 0, randomUUID());
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json<{error: {code: string}}>().error.code, 'activation_not_ready');
  }
  assert.equal(f.snapshots.puts, before);
  assert.deepEqual(await f.read(), initial);

  const valid = await f.upload(authoredBundle(), 0, 'valid-world');
  assert.equal(valid.statusCode, 200, valid.body);
  assert.equal((await f.read()).lifecycle, 'active');
  const digest = valid.json<{digest: string}>().digest;
  f.snapshots.beforePut = async () => f.repository.mutate((state) => {
    state.homes = state.homes.map((home) => ({...home,
      cameras: home.cameras.map((camera) => ({...camera, calibrated: false}))}));
  });
  const raced = await f.upload(authoredBundle(), 1, 'world-during-rebind');
  assert.equal(raced.statusCode, 409, raced.body);
  assert.equal(f.repository.read((state) => state.homes[0]?.snapshotDigest), digest);
  assert.equal((await f.read()).world_revision, 1);
  f.snapshots.beforePut = undefined;
  const queued = await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1});
  assert.equal(queued.statusCode, 200, queued.body);
  assert.equal((await f.upload(authoredBundle(false), 1, 'while-pausing')).statusCode, 409);
  assert.equal((await f.post('/cameras/camera-1/calibrate', calibration(2))).statusCode, 409);
  const edge = await connect(t, f.app, f.homeId);
  const request = await edge.command('lifecycle.set');
  edge.respond(request, true, 2, {lifecycle: 'shadow', config_revision: 2});
  await committed(f.repository, request.idempotencyKey);
  assert.equal((await f.upload(authoredBundle(false), 1, 'after-pause')).statusCode, 200);
});

test('world publication retires removed readings without fabricating fixture state or changing assignments', async t => {
  const f = await property(t);
  const zones = [{id: 'zone-entry', transition: 'on'}];
  const occupancy = [{sectionId: 'entry', count: 1, confidence: 'confirmed', kind: 'indoor'}];
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, ...new EdgeTelemetry(home).replace({zones, occupancy})}));
  });
  assert.equal((await f.upload(authoredBundle(), 0, 'first-world')).statusCode, 200);
  const before = await f.read();
  assert.equal(before.zones[0]?.active, true);
  assert.equal(before.occupancy[0]?.count, 1);
  assert.equal((await f.upload(managedHomeTemplateBundle(), 1, 'empty-world')).statusCode, 200);
  const after = await f.read();
  assert.deepEqual(after.zones, []);
  assert.deepEqual(after.occupancy, []);
  assert.deepEqual(after.lights, before.lights);
  assert.deepEqual(after.lights[0]?.zone_ids, ['zone-entry']);
  assert.equal(after.config_revision, before.config_revision);
  assert.equal(after.world_revision, 2);
  f.repository.project(f.homeId, state => {
    const home = state.homes[0];
    assert.ok(home);
    const stale = new EdgeTelemetry(home);
    assert.deepEqual(stale.replace({zones, occupancy}).zones, [], 'a delayed snapshot cannot revive a removed zone');
    assert.deepEqual(stale.report({occupancy})?.occupancy, [], 'a delayed HTTP report cannot revive a removed section');
  });
  assert.equal((await f.upload(authoredBundle(), 2, 'restored-world')).statusCode, 200);
  assert.deepEqual((await f.read()).zones, [], 'restoring the layout still needs a fresh reading');
  f.repository.project(f.homeId, state => {
    const home = state.homes[0];
    assert.ok(home);
    const fresh = new EdgeTelemetry(home).replace({zones, occupancy});
    assert.equal(fresh.zones[0]?.active, true);
    assert.equal(fresh.occupancy[0]?.count, 1);
  });
});

test('a committed world survives eviction, heartbeat churn and restart without accepting different content', async (t) => {
  const f = await property(t);
  const bundle = authoredBundle();
  const initial = await f.upload(bundle, 0, 'published-first');
  assert.equal(initial.statusCode, 200, initial.body);
  const puts = f.snapshots.puts;
  await f.repository.mutate((state) => {
    const sample = state.idempotency[0];
    assert.ok(sample);
    while (state.idempotency.length < 10_000) {
      state.idempotency.push({...sample, key: String(state.idempotency.length), scope: 'other'});
    }
  });
  const evict = await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1});
  assert.equal(evict.statusCode, 200);
  assert.ok(!f.repository.edgeReceipt(writer.id, 'unrelated', 'published-first'));
  assert.ok(!f.repository.read((state) => state.idempotency.some((row) => row.key === 'published-first')));
  const reopened = await coordinator(t, f.persistence, f.snapshots);
  const replay = await f.upload(bundle, 0, 'published-first', reopened.app);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), initial.json());
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.equal(f.snapshots.puts, puts);
  const conflict = await f.upload(authoredBundle(false), 0, 'published-first', reopened.app);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(conflict.json<{error: {code: string}}>().error.code, 'idempotency_conflict');
  assert.equal((await f.upload(bundle, 0, 'stale-identity', reopened.app)).statusCode, 409);
  const next = await f.upload(authoredBundle(false), 1, 'published-second', reopened.app);
  assert.equal(next.statusCode, 200, next.body);
  assert.equal(next.json<{world_revision: number}>().world_revision, 2);
  assert.equal(f.snapshots.puts, puts + 1);
});

test('heartbeat deduplication is bounded per writer and independent of the shared receipt budget', async (t) => {
  const f = await property(t);
  const count = f.repository.read((state) => state.idempotency.length);
  const heartbeat = (key: string) => f.app.inject({method: 'POST', url: `${api}/edges/${writer.id}/heartbeat`,
    headers: {authorization: `Edge ${writer.credential}`, 'idempotency-key': key}, payload: {}});
  for (let i = 0; i < 20; i++) {
    assert.equal((await heartbeat(`heartbeat-${i}`)).statusCode, 200);
  }
  const snapshot = await f.read();
  const duplicate = await heartbeat('heartbeat-19');
  assert.equal(duplicate.headers['idempotency-replayed'], 'true');
  assert.deepEqual(await f.read(), snapshot);
  assert.equal(f.repository.read((state) => state.idempotency.length), count);
  assert.equal(f.repository.read((state) => state.homes[0]?.heartbeatReceipts?.length), 16);
});

test('offline lifecycle requests retain effective state across restart and only accept matching proof', async (t) => {
  const f = await property(t, true);
  await f.repository.mutate((state) => {
    state.homes = state.homes.map((home) => ({...home, edge: {...home.edge,
      leaseExpiresAt: new Date(Date.now() - 1).toISOString()}}));
  });
  const queued = await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1}, 'pause-studio');
  assert.equal(queued.statusCode, 200, queued.body);
  assert.equal(queued.json<{lifecycle_status: string}>().lifecycle_status, 'queued');
  const second = await coordinator(t, f.persistence, f.snapshots);
  const offline = await f.read(second.app);
  assert.equal(offline.edge.state, 'offline');
  assert.equal(offline.lifecycle, 'shadow');
  assert.equal(offline.applied_lifecycle, 'active');
  assert.equal(offline.applied_config_revision, 1);
  assert.equal(offline.lifecycle_status, 'queued');
  assert.equal(offline.cameras[0]?.cloud_inference_active, null);

  const edge = await connect(t, second.app, f.homeId);
  const request = await edge.command('lifecycle.set');
  edge.respond(request, true, 2, {lifecycle: 'shadow', config_revision: 2}, 'wrong-home');
  assert.equal((await edge.next()).payload?.$case, 'error');
  assert.equal((await f.read(second.app)).lifecycle_status, 'queued');
  edge.respond(request, true, 1, {lifecycle: 'shadow', config_revision: 2});
  const repair = await edge.command('home.sync');
  const rejected = await f.read(second.app);
  assert.equal(rejected.lifecycle_status, 'rejected');
  assert.equal(rejected.lifecycle_error, 'invalid_edge_receipt');
  assert.equal(rejected.applied_lifecycle, 'active');
  edge.respond(repair, true, 2, {lifecycle: 'shadow', config_revision: 2});
  await committed(second.repository, repair.idempotencyKey);
  const settled = await f.read(second.app);
  assert.equal(settled.lifecycle_status, 'applied');
  assert.equal(settled.applied_lifecycle, 'shadow');
  assert.equal(settled.applied_config_revision, 2);
  const replay = await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1}, 'pause-studio');
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), queued.json());
  assert.deepEqual(await f.read(second.app), settled);
});

test('temporary overrides keep an absolute deadline and a fresh identity across retries and replacements', async t => {
  const f = await property(t, true);
  const url = '/lights/selected-light/';
  const body = {mode: 'forced_on', return_to_auto: '15m', expected_config_revision: 1};
  const start = Date.now();
  const receipt = await f.post(url + 'hold', body, 'temporary-lamp');
  assert.equal(receipt.statusCode, 200, receipt.body);
  const first = receipt.json<{override_id: string; override_until: number}>();
  assert.ok(first.override_id);
  assert.ok(first.override_until >= start + 900_000 && first.override_until <= Date.now() + 900_000);
  const replaced = await f.post(url + 'hold', {...body, return_to_auto: 'when_empty'});
  assert.equal(replaced.statusCode, 200);
  assert.equal(replaced.json().override_until, 'when_empty');
  assert.notEqual(first.override_id, replaced.json().override_id);
  assert.deepEqual((await f.post(url + 'hold', body, 'temporary-lamp')).json(), first);
  assert.equal((await f.post(url + 'resume-auto', {expected_override_mode: 'forced_on',
    expected_override_id: first.override_id})).statusCode, 409);
  for (const invalid of ['manual', null, true, 10, '0m', '30 days']) {
    assert.equal((await f.post(url + 'hold', {...body, return_to_auto: invalid})).statusCode, 400);
  }
  const current = await f.read();
  assert.equal(current.config_revision, 1);
  assert.deepEqual(current.lights[0], {...replaced.json(), light_id: 'selected-light', reported: 'on'});
  const resumed = await f.post(url + 'resume-auto', {expected_override_id: replaced.json().override_id});
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.json().override_until, undefined);
  assert.equal(resumed.json().override_id, undefined);
});

test('wall-switch behavior is revisioned and never changes the hold already in effect', async t => {
  const f = await property(t, true);
  const path = '/lights/selected-light/';
  const force = await f.post(path + 'hold', {mode: 'forced_off', return_to_auto: '4h', expected_config_revision: 1});
  const policy = {return_to_auto: 'when_empty', expected_config_revision: 1};
  assert.equal((await f.post(path + 'wall-switch', {...policy, return_to_auto: 'sometimes'})).statusCode, 400);
  assert.equal((await f.post(path + 'set', {...policy, mode: 'forced_on'})).statusCode, 400);
  const saved = await f.post(path + 'wall-switch', policy, 'switch-settings');
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json(), {...force.json(), wall_switch_return: 'when_empty'});
  assert.deepEqual((await f.post(path + 'wall-switch', policy, 'switch-settings')).json(), saved.json());
  assert.equal((await f.post(path + 'wall-switch', policy)).statusCode, 409);
  assert.equal((await f.read()).config_revision, 2);
  const reset = await f.post(path + 'wall-switch', {return_to_auto: 'manual', expected_config_revision: 2});
  assert.deepEqual(reset.json(), {...force.json(), wall_switch_return: 'manual'});
  assert.equal((await f.read()).config_revision, 3);
});

test('a hold, switch setting and reviewed release round trip through the edge command queue', async t => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  const path = '/lights/selected-light/';
  const wall = await f.post(path + 'wall-switch', {return_to_auto:'1h', expected_config_revision:1}, 'wall-policy');
  assert.equal(wall.statusCode, 200);
  const setting = await edge.command('light.wall_switch');
  assert.equal(setting.expectedConfigRevision, 1);
  assert.partialDeepStrictEqual(JSON.parse(Buffer.from(setting.payloadJson).toString()),
    {light_id:'selected-light',wall_switch_return:'1h'});
  edge.respond(setting, true, 2, {completed:true});
  assert.deepEqual((await committed(f.repository, 'wall-policy')).result, {ok:true});
  const hold = await f.post(path + 'hold', {mode:'forced_off',return_to_auto:'15m',expected_config_revision:2}, 'office-hold');
  assert.equal(hold.statusCode, 200);
  const command = await edge.command('light.hold');
  const active = hold.json<{override_id:string;override_until:number}>();
  assert.partialDeepStrictEqual(JSON.parse(Buffer.from(command.payloadJson).toString()),
    {light_id:'selected-light', override_id:active.override_id, override_until:active.override_until});
  edge.respond(command, true, 2, {completed:true});
  assert.deepEqual((await committed(f.repository, 'office-hold')).result, {ok:true});
  const overrides = [{id:'selected-light',mode:'forced_off',override_id:active.override_id}];
  const review = {expected_config_revision:2,expected_edge_id:writer.id,expected_overrides:overrides};
  assert.equal((await f.post('/lights/resume-all', {...review,expected_edge_id:'other'})).statusCode, 409);
  assert.equal((await f.post('/lights/resume-all',review,'office-release')).statusCode, 200);
  const release = await edge.command('light.resume_all');
  assert.deepEqual(JSON.parse(Buffer.from(release.payloadJson).toString()), {overrides});
  edge.respond(release, true, 2, {completed:true});
  assert.deepEqual((await committed(f.repository, 'office-release')).result, {ok:true});
});

test('withdrawing unsent replacements retains the identity still installed at the controller', async t => {
  const f = await property(t);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, lights:home.lights.map(light =>
      ({...light, overrideMode:'forced_on', overrideId:'installed'}))}));
  });
  const hold = {mode:'forced_off',return_to_auto:'15m',expected_config_revision:1};
  await f.post('/lights/selected-light/hold', hold, 'queued-hold-1');
  const last = await f.post('/lights/selected-light/hold', hold, 'queued-hold-2');
  const review = {id:'selected-light',mode:'forced_off',override_id:last.json().override_id};
  const resumed = await f.post('/lights/resume-all', {expected_config_revision:1, expected_overrides:[review]}, 'queued-release');
  assert.equal(resumed.statusCode, 200);
  const pending = f.repository.edgeDispatch([writer.id]).get(writer.id)?.commands;
  assert.deepEqual(pending?.map(command => command.idempotencyKey), ['queued-release']);
  const edge = await connect(t, f.app, f.homeId);
  const request = await edge.command('light.resume_all');
  assert.deepEqual(JSON.parse(Buffer.from(request.payloadJson).toString()),
    {overrides:[{...review, previous_override_id:'installed'}]});
});

test('Viewers cannot hold, release or configure lights', async t => {
  const f = await property(t, true);
  await f.repository.mutate(state => { state.memberships = state.memberships.map(row => ({...row, role:'viewer'})); });
  const request = {mode:'forced_on',return_to_auto:'15m',expected_config_revision:1};
  const before = await f.read();
  for (const action of ['selected-light/hold','selected-light/wall-switch','resume-all']) {
    assert.equal((await f.post('/lights/' + action, request)).statusCode, 403);
  }
  assert.deepEqual(await f.read(), before);
});

test('Resume all checks the exact reviewed fixtures, clears only holds, and replays without clearing a new one', async t => {
  const f = await property(t, true);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => {
      const [first] = home.lights;
      assert.ok(first);
      return {...home, lights: [first, {...first, id: 'second', entityId: 'light.desk', overrideMode: 'external_override'},
        {...first, id: 'third', entityId: 'light.third'}]};
    });
  });
  const forced = {mode: 'forced_off', expected_config_revision: 1};
  const first = await f.post('/lights/selected-light/set', forced);
  const before = await f.read();
  const overrides = [{id: 'selected-light', mode: 'forced_off', override_id: first.json().override_id},
    {id: 'second', mode: 'external_override'}];
  const review = {expected_config_revision: 1, expected_overrides: overrides};
  const target = '/lights/resume-all';
  for (const stale of [[overrides[0]], [overrides[0], overrides[0]], [...overrides, {id: 'third', mode: 'auto'}]]) {
    assert.equal((await f.post(target, {...review, expected_overrides: stale})).statusCode, 409);
  }
  assert.equal((await f.post(target, {...review, expected_config_revision: 2})).statusCode, 409);
  assert.deepEqual(await f.read(), before);
  const receipt = await f.post(target, review, 'resume-reviewed');
  assert.equal(receipt.statusCode, 200, receipt.body);
  assert.equal(receipt.json().resumed, 2);
  const after = await f.read();
  assert.deepEqual(after.lights.map(l => l.override_mode), ['auto', 'auto', 'auto']);
  assert.equal(after.event_sequence, before.event_sequence + 1);
  assert.equal(after.config_revision, 1);
  assert.deepEqual(after.lights[2], before.lights[2]);
  assert.equal(after.lights[0]?.reported_state, before.lights[0]?.reported_state);
  await f.post('/lights/selected-light/set', forced);
  assert.equal((await f.post(target, review, 'resume-reviewed')).headers['idempotency-replayed'], 'true');
  assert.equal((await f.read()).lights[0]?.override_mode, 'forced_off');
});

test('manual commands reject a newer override without cancelling it or replaying an older action', async t => {
  const f = await property(t, true);
  const target = '/lights/selected-light/';
  const reviewed = {expected_config_revision: 1, expected_override_mode: 'auto', mode: 'forced_on'};
  const first = await f.post(target + 'set', reviewed, 'reviewed-on');
  assert.equal(first.statusCode, 200, first.body);
  const patch = (payload: Record<string, unknown>, key: string) => f.app.inject({
    method: 'PATCH', url: f.path + target + 'mode', headers: authenticated(f.accessToken, key), payload,
  });
  const next = {expected_config_revision: 1, expected_override_mode: 'forced_on'};
  const replacement = await patch({...next, mode: 'forced_off'}, 'reviewed-off');
  assert.equal(replacement.statusCode, 200, replacement.body);
  const latest = await f.read();
  assert.equal(latest.config_revision, 1);
  assert.equal(latest.lights[0]?.override_mode, 'forced_off');
  for (const response of [
    await f.post(target + 'resume-auto', next),
    await f.post(target + 'set', reviewed),
    await patch({...next, mode: 'auto'}, 'stale-mobile'),
  ]) {
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json<{error: {code: string}}>().error.code, 'revision_conflict');
  }
  for (const invalid of [false, null, '', 'on', 1]) {
    const rejected = await f.post(target + 'resume-auto', {...next, expected_override_mode: invalid});
    assert.equal(rejected.statusCode, 400, rejected.body);
  }
  const replay = await f.post(target + 'set', reviewed, 'reviewed-on');
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), first.json());
  assert.deepEqual(await f.read(), latest);
  const pending = f.repository.edgeDispatch([writer.id]).get(writer.id)?.commands;
  assert.deepEqual(pending?.map(command => command.idempotencyKey), ['reviewed-off']);
  const resume = await f.post(target + 'resume-auto', {...next, expected_override_mode: 'forced_off'});
  assert.equal(resume.statusCode, 200, resume.body);
  assert.equal((await f.read()).lights[0]?.override_mode, 'auto');
});

test('withdrawn offline forces never reach the controller and retries preserve the latest choice', async t => {
  const f = await property(t, true);
  await f.repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home,
      edge: {...home.edge, state: 'offline', leaseExpiresAt: null},
      lights: home.lights.flatMap(light => [light, {...light, id: 'other-light', entityId: 'light.other'}]),
    }));
  });
  const force = {mode: 'forced_on', expected_config_revision: 1};
  const target = '/lights/selected-light/';
  const first = await f.post(target + 'set', force, 'withdrawn-force');
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((await f.post('/lights/other-light/set', force, 'keep-other-light')).statusCode, 200);
  const mobile = await f.app.inject({method: 'PATCH', url: f.path + target + 'mode',
    headers: authenticated(f.accessToken, 'replacement-force'),
    payload: {mode: 'forced_off', expected_config_revision: 1}});
  assert.equal(mobile.statusCode, 200, mobile.body);
  assert.equal((await f.post(target + 'resume-auto', {expected_config_revision: 1}, 'resume-offline')).statusCode, 200);
  const replay = await f.post(target + 'set', force, 'withdrawn-force');
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), first.json());
  assert.equal((await f.read()).lights[0]?.override_mode, 'auto');
  const pending = f.repository.edgeDispatch([writer.id]).get(writer.id)?.commands;
  assert.deepEqual(pending?.map(command => command.idempotencyKey), ['keep-other-light', 'resume-offline']);
  const second = await coordinator(t, f.persistence, f.snapshots);
  const edge = await connect(t, second.app, f.homeId);
  for (const key of ['keep-other-light', 'resume-offline']) {
    const request = await edge.command('light.mode');
    assert.equal(request.idempotencyKey, key);
    edge.respond(request, true, 1, {completed: true});
    assert.deepEqual((await committed(second.repository, key)).result, {ok: true});
  }
  assert.equal(second.repository.edgeDispatch([writer.id]).get(writer.id)?.commands.length, 0);
});

test('a withdrawal committed during first dispatch wins the coordinator write race', {timeout: 10_000}, async t => {
  const f = await property(t, true);
  const edge = await connect(t, f.app, f.homeId);
  const second = await coordinator(t, f.persistence, f.snapshots);
  const entering = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const save = f.persistence.save.bind(f.persistence);
  t.mock.method(f.persistence, 'save', async (...args: Parameters<typeof save>) => {
    if (args[0].edgeCommands.some(row => row.idempotencyKey === 'pending-first-send' && row.dispatchStarted)) {
      entering.resolve();
      await resume.promise;
    }
    return save(...args);
  });
  try {
    assert.equal((await f.post('/lights/selected-light/set', {mode: 'forced_on'}, 'pending-first-send')).statusCode, 200);
    await entering.promise;
    const reversal = await second.app.inject({method: 'POST', url: f.path + '/lights/selected-light/resume-auto',
      headers: authenticated(f.accessToken, 'cancel-before-send'), payload: {expected_config_revision: 1}});
    assert.equal(reversal.statusCode, 200, reversal.body);
  } finally {
    resume.resolve();
  }
  const only = await edge.command('light.mode');
  assert.equal(only.idempotencyKey, 'cancel-before-send');
  edge.respond(only, true, 1, {completed: true});
  await committed(f.repository, only.idempotencyKey);
  assert.equal(f.repository.edgeDispatch([writer.id]).get(writer.id)?.commands.length, 0);
});

test('a failed dispatch reservation sends nothing and leaves the choice reversible', {timeout: 10_000}, async t => {
  const f = await property(t, true);
  const edge = await connect(t, f.app, f.homeId);
  let deliveries = 0;
  edge.socket.on('message', () => {deliveries++;});
  const closed = once(edge.socket, 'close');
  const save = f.persistence.save.bind(f.persistence);
  t.mock.method(f.persistence, 'save', async (...args: Parameters<typeof save>) => {
    if (args[0].edgeCommands.some(row => row.idempotencyKey === 'failed-first-send' && row.dispatchStarted)) {
      throw new Error('Synthetic persistence failure');
    }
    return save(...args);
  });
  assert.equal((await f.post('/lights/selected-light/set', {mode: 'forced_on'}, 'failed-first-send')).statusCode, 200);
  assert.equal((await closed)[0], 1011);
  assert.equal(deliveries, 0);
  assert.equal((await f.post('/lights/selected-light/resume-auto', {}, 'undo-after-failure')).statusCode, 200);
  const retry = await connect(t, f.app, f.homeId);
  const only = await retry.command('light.mode');
  assert.equal(only.idempotencyKey, 'undo-after-failure');
  retry.respond(only, true, 1, {completed: true});
  await committed(f.repository, only.idempotencyKey);
});

test('a delivered force survives cross-coordinator reversal and reconnect until its receipt', async t => {
  const f = await property(t, true);
  const edge = await connect(t, f.app, f.homeId);
  const target = '/lights/selected-light/set';
  assert.equal((await f.post(target, {mode: 'forced_on'}, 'in-flight-force')).statusCode, 200);
  const started = await edge.command('light.mode');
  assert.equal(started.idempotencyKey, 'in-flight-force');
  edge.socket.terminate();
  await once(edge.socket, 'close');
  const second = await coordinator(t, f.persistence, f.snapshots);
  const reversal = await second.app.inject({method: 'POST', url: f.path + target,
    headers: authenticated(f.accessToken, 'confirmed-reversal'),
    payload: {mode: 'forced_off', expected_config_revision: 1}});
  assert.equal(reversal.statusCode, 200, reversal.body);
  const resumed = await connect(t, second.app, f.homeId);
  const retry = await resumed.command('light.mode');
  assert.deepEqual(retry, started);
  resumed.respond(retry, true, 1, {completed: true});
  const reverse = await resumed.command('light.mode');
  assert.equal(reverse.idempotencyKey, 'confirmed-reversal');
  resumed.respond(reverse, true, 1, {completed: true});
  await committed(second.repository, reverse.idempotencyKey);
  assert.equal((await f.read(second.app)).lights[0]?.override_mode, 'forced_off');
});

test('mode supersession respects unknown delivery and intervening configuration', async t => {
  const f = await property(t, true);
  const target = '/lights/selected-light/';
  assert.equal((await f.post(target + 'set', {mode: 'forced_on'}, 'old-controller-choice')).statusCode, 200);
  await f.repository.mutate(state => {
    state.edgeCommands = state.edgeCommands.map(({dispatchStarted: _unknown, ...legacy}) => legacy);
  });
  assert.equal((await f.post(target + 'set', {mode: 'forced_off'}, 'pre-config-force')).statusCode, 200);
  assert.equal((await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1}, 'queued-shadow')).statusCode, 200);
  assert.equal((await f.post(target + 'resume-auto', {expected_config_revision: 2}, 'after-config-auto')).statusCode, 200);
  const queued = f.repository.edgeDispatch([writer.id]).get(writer.id)?.commands;
  assert.deepEqual(queued?.map(command => [command.idempotencyKey, command.expectedConfigRevision]),
    [['old-controller-choice', 1], ['pre-config-force', 1], ['queued-shadow', 1], ['after-config-auto', 2]]);
});

test('an earlier controller receipt cannot acknowledge a later lifecycle request', async (t) => {
  const f = await property(t, true);
  const edge = await connect(t, f.app, f.homeId);
  assert.equal((await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1})).statusCode, 200);
  const earlier = await edge.command('lifecycle.set');
  assert.equal((await f.post('/lifecycle', {lifecycle: 'draft', expected_config_revision: 2})).statusCode, 200);
  edge.respond(earlier, true, 2, {lifecycle: 'shadow', config_revision: 2});
  const later = await edge.command('lifecycle.set');
  const pending = await f.read();
  assert.equal(pending.applied_lifecycle, 'shadow');
  assert.equal(pending.lifecycle, 'draft');
  assert.equal(pending.lifecycle_status, 'queued');
  edge.respond(later, true, 3, {lifecycle: 'draft', config_revision: 3});
  await committed(f.repository, later.idempotencyKey);
  const applied = await f.read();
  assert.equal(applied.applied_lifecycle, 'draft');
  assert.equal(applied.lifecycle_status, 'applied');
});

function calibration(revision: number, bad = false) {
  return {
    expected_config_revision: revision, floor_y: 0, forward_world: [0, 0, 1],
    image_space: 'source', image_width: 1280, image_height: 720, sight_policy: 'in_view',
    correspondences: [[0, 0, 0], [1280, 0, 0], [1280, 720, 0], [0, 720, 0],
      [0, 120, 1], [600, 120, 1], [1280, 120, 1]].map(([x, z, y]) =>
      ({image_x: bad ? 0 : x, image_y: bad ? 0 : z, world_x: x, world_y: y, world_z: z})),
  };
}

test('a rejected calibration retains the working fit, serializes repair before correction and replays on restart', async (t) => {
  const f = await property(t);
  const endpoint = '/cameras/camera-1/calibrate';
  const edge = await connect(t, f.app, f.homeId);
  for (const invalid of [
    {image_space: 'source', image_width: 0},
    {image_space: 'rtmo_640'},
    {sight_policy: 'unrecognized'},
    {image_width: 1279},
    {correspondences: calibration(1).correspondences.slice(0, 5)},
    {correspondences: Array(257).fill(calibration(1).correspondences[0])},
  ]) {
    const invalidReply = await f.post(endpoint, {...calibration(1), ...invalid});
    assert.equal(invalidReply.statusCode, 400, invalidReply.body);
  }
  const queued = await f.post(endpoint, calibration(1, true), 'calibrate-degenerate');
  assert.equal(queued.statusCode, 202, queued.body);
  const initial = (await f.read()).cameras[0];
  assert.equal(initial?.calibrated, true);
  assert.equal(initial.calibration_status, 'queued');
  assert.equal(initial.reprojection_error, 0.5);
  const request = await edge.command('camera.calibrate');
  assert.equal(request.expectedConfigRevision, 1);
  const body = JSON.parse(Buffer.from(request.payloadJson).toString()) as Record<string, unknown>;
  assert.equal(body.sight_policy, 'in_view');
  assert.equal(body.image_width, 1280);
  assert.deepEqual(body.correspondences, calibration(1, true).correspondences);
  edge.respond(request, false, 1, {});
  const repair = await edge.command('config.reconcile');
  assert.equal(repair.expectedConfigRevision, 1);
  assert.equal(repair.idempotencyKey,
    'config-reconcile:' + createHash('sha256').update(request.idempotencyKey).digest('hex'));
  assert.deepEqual(JSON.parse(Buffer.from(repair.payloadJson).toString()), {
    reason: 'calibration_rejected', config_revision: 2, rejected_command_key: request.idempotencyKey,
  });
  const rejected = await f.read();
  const camera = rejected.cameras[0];
  assert.equal(rejected.config_revision, 2);
  assert.equal(camera?.calibration_status, 'rejected');
  assert.equal(camera.calibration_error, 'calibration_rejected');
  assert.equal(camera.state, 'online');
  assert.equal(camera.calibrated, true);
  assert.equal(camera.reprojection_error, 0.5);
  assert.equal(camera.last_frame_at, null);
  assert.equal((await f.post(endpoint, calibration(2), 'calibrate-corrected')).statusCode, 202);
  edge.socket.terminate();
  const next = await coordinator(t, f.persistence, f.snapshots);
  const reopened = await connect(t, next.app, f.homeId);
  const duplicate = await reopened.command('config.reconcile');
  assert.deepEqual(duplicate, repair);
  reopened.respond(duplicate, true, 2, {config_revision: 2});
  const correction = await reopened.command('camera.calibrate');
  assert.equal(correction.expectedConfigRevision, 2);
  reopened.respond(correction, true, 3, {calibrated: true, eye_calibrated: true, reprojection_error: 0.2});
  await committed(next.repository, correction.idempotencyKey);
  const resolved = await f.read(next.app);
  assert.equal(resolved.config_revision, 3);
  assert.equal(resolved.applied_config_revision, 3);
  assert.equal(resolved.cameras[0]?.calibration_status, 'applied');
  assert.equal(resolved.cameras[0]?.calibration_error, null);
  assert.equal(resolved.cameras[0]?.reprojection_error, 0.2);
  assert.equal(resolved.cameras[0]?.eye_calibrated, true);
  const replay = await f.post(endpoint, calibration(2), 'calibrate-corrected');
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(await f.read(next.app), resolved);
  assert.doesNotMatch(next.repository.read((state) => JSON.stringify(state)), /PRIVATE_SOURCE_MARKER/u);
});

test('camera receipt allowlists reject unexpected local metadata without copying it into the journal', async (t) => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  assert.equal((await f.post('/cameras/camera-1/calibrate', calibration(1))).statusCode, 202);
  const request = await edge.command('camera.calibrate');
  edge.respond(request, true, 2, {calibrated: true, source_address: 'rtsp://PRIVATE_SOURCE_MARKER'});
  const repair = await edge.command('config.reconcile');
  const failed = await f.read();
  assert.equal(failed.cameras[0]?.calibration_error, 'invalid_edge_receipt');
  assert.equal(failed.cameras[0]?.reprojection_error, 0.5);
  assert.doesNotMatch(f.repository.read((state) => JSON.stringify(state)), /PRIVATE_SOURCE_MARKER/u);
  edge.respond(repair, true, 2, {config_revision: 2});
  await committed(f.repository, repair.idempotencyKey);
  assert.equal((await f.post('/cameras/camera-1/cloud-inference',
    {expected_config_revision: 2, enabled: false})).statusCode, 200);
  const consent = await edge.command('camera.cloud_inference');
  edge.respond(consent, true, 3, {enabled: false});
  await committed(f.repository, consent.idempotencyKey);
  assert.equal((await f.read()).cameras[0]?.cloud_inference_enabled, false);
});

async function replaceWriter(f: Awaited<ReturnType<typeof property>>) {
  const released = await f.post('/edge/release', {
    release_attestation: edgeReleaseAttestation(f.identity, f.homeId, writer.id),
    expected_config_revision: 1,
  }, 'release-active');
  assert.equal(released.statusCode, 200, released.body);
  const after = await f.read();
  assert.equal(after.lifecycle, 'shadow');
  assert.equal(after.lifecycle_status, 'unconfirmed');
  assert.equal(after.applied_lifecycle, null);
  assert.equal(after.cameras[0]?.calibrated, false);
  assert.equal(after.cameras[0]?.eye_calibrated, false);
  assert.equal(after.cameras[0]?.cloud_inference_enabled, false);
  assert.equal(after.cameras[0]?.last_frame_at, null);
  assert.equal(after.lights[0]?.reported_state, 'unknown');
  assert.equal(after.lights[0]?.connected, false);
  const pairing = await f.post('/edge/pair', {expected_config_revision: after.config_revision});
  assert.equal(pairing.statusCode, 201);
  const {pairing_code} = pairing.json<{pairing_code: string}>();
  const claim = await f.app.inject({method: 'POST', url: api + '/edges/claim',
    headers: {'idempotency-key': 'replacement-claim'}, payload: {
      pairing_code, version: '1.0.0', architecture: 'linux-x64',
      ...edgeClaimProof(pairing_code, '1.0.0', 'linux-x64'),
    }});
  assert.equal(claim.statusCode, 201, claim.body);
  const replacement = claim.json<{edge_id: string; edge_credential: string}>();
  return {id: replacement.edge_id, credential: replacement.edge_credential};
}

for (const handoff of ['joining', 'ready'] as const) {
  test('a released writer cannot finish a delayed hello while its replacement is ' + handoff, async t => {
    const f = await property(t, true);
    const replica = await coordinator(t, f.persistence, f.snapshots, f.eventBus);
    const publish = f.eventBus.publish.bind(f.eventBus);
    const pause = () => ({entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>()});
    const old = pause(), replacement = pause();
    let blocking: ReturnType<typeof pause> | undefined = old;
    t.mock.method(f.eventBus, 'publish', async (event: RuntimeEvent) => {
      const gate = blocking;
      if (gate && event.kind === 'edge.changed' && event.homeId === f.homeId) {
        blocking = undefined;
        await publish(event);
        gate.entered.resolve();
        await gate.resume.promise;
      } else await publish(event);
    });
    try {
      const first = await beginConnection(t, replica.app, f.homeId);
      await old.entered.promise;
      const result = Promise.race([
        once(first.socket, 'message').then(() => 'unexpected acknowledgement'),
        once(first.socket, 'close').then(([code]) => code),
      ]);
      const peer = await replaceWriter(f);
      if (handoff === 'joining') blocking = replacement;
      const second = await beginConnection(t, replica.app, f.homeId, peer);
      if (handoff === 'joining') await replacement.entered.promise;
      else assert.equal((await second.next()).payload?.$case, 'ready');
      old.resume.resolve();
      const retired = await result;
      replacement.resume.resolve();
      if (handoff === 'joining') assert.equal((await second.next()).payload?.$case, 'ready');
      const sync = await second.command('home.sync');
      second.respond(sync, true, 3, {lifecycle: 'shadow', config_revision: 3});
      await committed(replica.repository, sync.idempotencyKey);
      const requested = await f.post('/cameras/camera-1/calibrate', calibration(3), 'new-writer-calibration');
      assert.equal(requested.statusCode, 202, requested.body);
      assert.equal((await second.command('camera.calibrate')).idempotencyKey, 'new-writer-calibration');
      assert.equal(retired, 4403);
    } finally {
      old.resume.resolve();
      replacement.resume.resolve();
    }
  });
}

test('signed release resets proof and private bindings, then replacement bootstraps only in Shadow', async (t) => {
  const f = await property(t, true);
  assert.equal((await f.upload(authoredBundle(), 0, 'old-publication')).statusCode, 200);
  const peer = await replaceWriter(f);
  const edge = await connect(t, f.app, f.homeId, peer);
  const sync = await edge.command('home.sync');
  const payload = JSON.parse(Buffer.from(sync.payloadJson).toString()) as {
    home: {lifecycle: string}; cameras: {calibrated: boolean}[];
    lights: {connected: boolean; managed: boolean}[];
  };
  assert.equal(payload.home.lifecycle, 'shadow');
  assert.equal(payload.cameras[0]?.calibrated, false);
  assert.equal(payload.lights[0]?.connected, false);
  assert.equal(payload.lights[0]?.managed, true);
  assert.equal((await f.read()).lifecycle_status, 'queued');
  edge.respond(sync, true, 3, {lifecycle: 'shadow', config_revision: 3});
  await committed(f.repository, sync.idempotencyKey);
  assert.equal((await f.read()).applied_lifecycle, 'shadow');
  const blocked = await f.post('/lifecycle', {expected_config_revision: 3, lifecycle: 'active'});
  assert.equal(blocked.statusCode, 409, blocked.body);
  const {blockers} = blocked.json<{error: {details: {blockers: string[]}}}>().error.details;
  assert.ok(blockers.includes('camera_calibration_incomplete'));
  assert.ok(blockers.includes('managed_fixture_unavailable'));
  assert.equal((await f.upload(authoredBundle(), 0, 'old-publication')).statusCode, 401);
  assert.equal((await f.upload(authoredBundle(), 0, 'old-publication', f.app, peer)).statusCode, 409);
});

test('binary adapter JSON preserves property scope and normalizes nested fields once', () => {
  const homeId = 'entry-home';
  const decode = (fields: Record<string, unknown>) => {
    const packet = EdgeEnvelope.create({
      homeId, edgeId: writer.id, sequence: 10, outboxId: 17,
      payload: {$case: 'runtimeEvent', value: {
        homeId, sequence: 10, kind: 'home_lifecycle',
        payload: {$case: 'adapterPayloadJson', value: Buffer.from(JSON.stringify({
          ...fields, config_revision: 5, details: [{zone_id: 'entry'}],
        }))},
      }},
    });
    return edgeEnvelopeToControlMessage(EdgeEnvelope.encode(packet).finish(), writer.id);
  };
  const normalized = decode({homeId});
  assert.deepEqual(normalized.events, [{
    outboxId: 17, homeId, eventSequence: 10, eventType: 'home_lifecycle', observedAt: 0,
    payload: {homeId, configRevision: 5, details: [{zoneId: 'entry'}]},
  }]);
  assert.deepEqual(decode({home_id: homeId}), normalized);
  for (const fields of [{homeId: 'other'}, {home_id: 'other'}, {home_id: 'other', homeId}, {homeId: 'other', home_id: homeId}]) {
    assert.throws(() => decode(fields), /scoped incorrectly/u);
  }
});

function roomEvent(homeId: string, sequence: number, count = sequence) {
  return EdgeEnvelope.create({homeId, edgeId: writer.id, sequence, outboxId: 100 + sequence,
    payload: {$case: 'runtimeEvent', value: {homeId, sequence, kind: 'section_occupancy',
      payload: {$case: 'occupancy', value: {homeId, sectionId: 'entry', count, name: 'Entry',
        confidence: SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED}},
    }},
  });
}

async function acknowledgements(edge: Awaited<ReturnType<typeof connect>>, count: number) {
  const ids: number[] = [];
  while (ids.length < count) {
    const response = (await edge.next()).payload;
    assert.ok(response?.$case === 'outboxAck' && response.value.outboxIds.length);
    ids.push(...response.value.outboxIds);
  }
  return ids;
}

// Hold the first save so subsequent frames reach the socket while a commit is in flight.
function blockCommit(t: TestContext, persistence: MemoryStatePersistence) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const save = persistence.save.bind(persistence);
  const writes = t.mock.method(persistence, 'save', async (...args: Parameters<typeof save>) => {
    entered.resolve();
    await release.promise;
    return save(...args);
  });
  return {entered: entered.promise, resume: release.resolve, writes};
}

async function received(socket: WebSocket) {
  const pong = once(socket, 'pong', {signal: AbortSignal.timeout(2_000)});
  socket.ping();
  await pong;
}

test('queued binary telemetry commits once per burst and preserves exact acknowledgements and live cursors',
  {timeout: 10_000}, async t => {
    const f = await property(t);
    const edge = await connect(t, f.app, f.homeId);
    const start = (await f.read()).event_sequence;
    const viewer = new WebSocket(`${edge.url}/homes/${f.homeId}/events?after_sequence=${start}`,
      LIVE_PROTOBUF_SUBPROTOCOL, {headers: authenticated(f.accessToken)});
    t.after(() => viewer.terminate());
    const live: ReturnType<typeof decodeLiveEnvelope>[] = [];
    viewer.on('message', data => {
      assert.ok(Buffer.isBuffer(data));
      live.push(decodeLiveEnvelope(data));
    });
    await once(viewer, 'message');
    const gate = blockCommit(t, f.persistence);
    try {
      edge.send(roomEvent(f.homeId, 1));
      await gate.entered;
      const homeId = f.homeId;
      edge.send(EdgeEnvelope.create({homeId, edgeId: writer.id, sequence: 2, outboxId: 102,
        payload: {$case: 'runtimeEvent', value: {homeId, sequence: 2, kind: 'zone_runtime',
          payload: {$case: 'zone', value: {homeId, zoneId: 'zone-entry',
            transition: ZoneTransitionState.ZONE_TRANSITION_STATE_ON}},
        }},
      }));
      edge.send(EdgeEnvelope.create({homeId, edgeId: writer.id, sequence: 3, outboxId: 103,
        payload: {$case: 'runtimeEvent', value: {homeId, sequence: 3, kind: 'light_runtime',
          payload: {$case: 'light', value: {homeId, lightId: 'selected-light', connected: true,
            reported: ReportedLightState.REPORTED_LIGHT_STATE_OFF, desiredOn: true,
            overrideMode: LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_ON, overrideId: 'manual-hold'}},
        }},
      }));
      edge.send(EdgeEnvelope.create({homeId, edgeId: writer.id, sequence: 4, outboxId: 104,
        payload: {$case: 'runtimeEvent', value: {homeId, sequence: 4, kind: 'camera_state',
          payload: {$case: 'camera', value: {homeId, cameraId: 'camera-1',
            connection: CameraConnectionState.CAMERA_CONNECTION_STATE_OFFLINE}},
        }},
      }));
      for (let sequence = 5; sequence <= 16; ++sequence) edge.send(roomEvent(homeId, sequence));
      await received(edge.socket);
    } finally { gate.resume(); }
    assert.deepEqual(await acknowledgements(edge, 16), Array.from({length: 16}, (_, i) => i + 101));
    assert.equal(gate.writes.mock.callCount(), 2, 'one running save and one queued burst');
    const current = await f.read();
    assert.equal(current.event_sequence, start + 2);
    assert.equal(current.occupancy[0]?.count, 16);
    assert.equal(current.zones[0]?.active, true);
    assert.equal(current.cameras[0]?.state, 'offline');
    assert.partialDeepStrictEqual(current.lights[0], {
      reported_state: 'off', desired_on: true, override_mode: 'forced_on', override_id: 'manual-hold',
    });
    const state = f.repository.read(state => state);
    assert.equal(state.edgeSequences[0]?.lastSequence, 16);
    assert.deepEqual(state.homes[0]?.events.slice(-2).map(event => [event.sequence, event.payload]),
      [[start + 1, {source: 'edge', acceptedEvents: 1}], [start + 2, {source: 'edge', acceptedEvents: 15}]]);
    if (live.length < 3) await once(viewer, 'message', {signal: AbortSignal.timeout(2_000)});
    assert.deepEqual(live.map(packet => packet.sequence), [start, start + 1, start + 2]);
    const event = live.at(-1)?.payload;
    assert.ok(event?.$case === 'runtimeEvent' && event.value.payload?.$case === 'snapshot');
    assert.equal(event.value.payload.value.occupancy[0]?.count, 16);
  });

test('a property change wakes only its connected controller, including after replacement', async t => {
  const f = await property(t, true);
  const other = {id: 'other-controller', credential: 'other-controller-fixture'};
  const homeId = 'different-home';
  await f.repository.mutate(state => {
    const home = state.homes[0];
    const credential = state.edgeCredentials[0];
    assert.ok(home && credential);
    state.homes.push({...home, summary: {...home.summary, id: homeId}, edge: {...home.edge, id: other.id, homeId},
      cameras: [], occupancy: [], lights: [], zones: [], events: []});
    state.edgeCredentials.push({...credential, edgeId: other.id, homeId, credentialHash: sha256(other.credential)});
  });
  const first = await connect(t, f.app, f.homeId);
  const second = await connect(t, f.app, homeId, other);
  const scans = t.mock.method(f.repository, 'edgeDispatch');
  const refresh = t.mock.method(f.repository, 'refresh');
  const change = (id: string) => f.eventBus.publish({kind: 'edge.changed', homeId: id, sequence: 1,
    worldRevision: 0, configRevision: 1, occurredAt: new Date().toISOString(), payload: {state: 'online'}});
  await change('a-remote-property');
  await received(first.socket);
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(refresh.mock.callCount(), 0);
  await change(homeId);
  await received(second.socket);
  assert.deepEqual(scans.mock.calls.map(call => call.arguments[0]), [[other.id]]);
  scans.mock.resetCalls();
  refresh.mock.mockImplementationOnce(async () => { throw new Error('transient read failure'); });
  await change(f.homeId);
  await received(first.socket);
  assert.equal(scans.mock.callCount(), 0);
  await change(homeId);
  await received(second.socket);
  assert.deepEqual(scans.mock.calls.map(call => call.arguments[0]), [[writer.id, other.id]]);
  const replacement = await connect(t, f.app, f.homeId);
  await received(replacement.socket);
  scans.mock.resetCalls();
  await change(f.homeId);
  await received(replacement.socket);
  assert.deepEqual(scans.mock.calls.map(call => call.arguments[0]), [[writer.id]]);
  const closed = once(second.socket, 'close', {signal: AbortSignal.timeout(2000)});
  second.socket.close();
  await closed;
  await received(replacement.socket);
  scans.mock.resetCalls();
  await change(homeId);
  await received(replacement.socket);
  assert.equal(scans.mock.callCount(), 0);
});

for (const during of ['publication', 'subscriber reconnect'] as const) {
  test('an edge joining during ' + during + ' receives a concurrent hold immediately after ready', async t => {
    const bus = new MemoryEventBus();
    const subscriptions = t.mock.method(bus, 'onAccessChange');
    const f = await property(t, true, bus);
    const wake = subscriptions.mock.calls[0]?.arguments[0];
    assert.ok(wake);
    const peer = await coordinator(t, f.persistence, f.snapshots, during === 'publication' ? bus : new MemoryEventBus());
    const publish = bus.publish.bind(bus);
    let inserted = false;
    t.mock.method(bus, 'publish', async (event: RuntimeEvent) => {
      await publish(event);
      if (inserted || event.kind !== 'edge.changed' || event.homeId !== f.homeId) return;
      inserted = true;
      const hold = await peer.app.inject({method: 'POST', url: f.path + '/lights/selected-light/hold',
        headers: authenticated(f.accessToken, 'joining-hold'), payload: {
          mode: 'forced_on', return_to_auto: '15m', expected_config_revision: 1,
        }});
      assert.equal(hold.statusCode, 200, hold.body);
      if (during === 'subscriber reconnect') wake('reconnected');
    });
    const edge = await connect(t, f.app, f.homeId);
    assert.equal(inserted, true);
    const command = await edge.command('light.hold');
    assert.equal(command.idempotencyKey, 'joining-hold');
    edge.respond(command, true, 1, {completed: true});
    assert.deepEqual((await committed(f.repository, 'joining-hold')).result, {ok: true});
  });
}

test('a live subscriber reconnect delivers a command missed during the outage', async t => {
  const bus = new MemoryEventBus();
  const subscriptions = t.mock.method(bus, 'onAccessChange');
  const f = await property(t, true, bus);
  const edge = await connect(t, f.app, f.homeId);
  const wake = subscriptions.mock.calls[0]?.arguments[0];
  assert.ok(wake);
  const scans = t.mock.method(f.repository, 'edgeDispatch');
  // Simulate a disconnected subscriber by publishing the command to a separate bus.
  const remote = await coordinator(t, f.persistence, f.snapshots);
  const response = await remote.app.inject({method: 'POST', url: f.path + '/lights/selected-light/hold',
    headers: authenticated(f.accessToken, 'missed-hold'), payload: {
      mode: 'forced_on', return_to_auto: '15m', expected_config_revision: 1,
    }});
  assert.equal(response.statusCode, 200, response.body);
  await bus.publishAccessChange();
  await received(edge.socket);
  assert.equal(scans.mock.callCount(), 0);
  wake('reconnected');
  assert.equal((await edge.command('light.hold')).idempotencyKey, 'missed-hold');
});

test('telemetry avoids command scans while commands from another coordinator still reach the edge', async t => {
  const f = await property(t, true);
  const second = await coordinator(t, f.persistence, f.snapshots, f.eventBus);
  const edge = await connect(t, f.app, f.homeId);
  const scans = t.mock.method(f.repository, 'edgeDispatch');
  edge.send(roomEvent(f.homeId, 1));
  assert.deepEqual(await acknowledgements(edge, 1), [101]);
  edge.send(runtimeMessage(f.homeId, 2, 1));
  assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
  await received(edge.socket);
  assert.equal(scans.mock.callCount(), 0);
  const hold = await second.app.inject({method: 'POST', url: f.path + '/lights/selected-light/hold',
    headers: authenticated(f.accessToken, 'remote-hold'), payload: {
      mode: 'forced_on', return_to_auto: '15m', expected_config_revision: 1,
    }});
  assert.equal(hold.statusCode, 200, hold.body);
  const command = await edge.command('light.hold');
  assert.equal(command.idempotencyKey, 'remote-hold');
  edge.respond(command, true, 1, {completed: true});
  assert.deepEqual((await committed(f.repository, command.idempotencyKey)).result, {ok: true});
});

test('a binary burst still counts each pending message toward the socket overload limit',
  {timeout: 10_000}, async t => {
    const f = await property(t);
    const edge = await connect(t, f.app, f.homeId);
    const gate = blockCommit(t, f.persistence);
    try {
      edge.send(roomEvent(f.homeId, 1));
      await gate.entered;
      for (let i = 2; i <= 64; ++i) edge.send(roomEvent(f.homeId, i));
      await received(edge.socket);
      const closed = once(edge.socket, 'close', {signal: AbortSignal.timeout(2_000)});
      edge.send(roomEvent(f.homeId, 65));
      const [code] = await closed;
      assert.equal(code, 1013);
    } finally { gate.resume(); }
    await f.repository.refresh();
    assert.equal(gate.writes.mock.callCount(), 1);
    assert.equal(f.repository.read(state => state.edgeSequences[0]?.lastSequence), 1);
  });

test('queued telemetry keeps valid prefixes across bad readings, gaps and duplicate replay',
  {timeout: 10_000}, async t => {
    const f = await property(t);
    const edge = await connect(t, f.app, f.homeId);
    const frame = (sequence: number) => roomEvent(f.homeId, sequence);
    const invalid = frame(4);
    assert.ok(invalid.payload?.$case === 'runtimeEvent' && invalid.payload.value.payload?.$case === 'occupancy');
    invalid.payload.value.payload.value.uncertainCount = 5;
    const gate = blockCommit(t, f.persistence);
    try {
      edge.send(frame(1));
      await gate.entered;
      edge.send(frame(2));
      edge.send(frame(3));
      edge.send(invalid);
      edge.send(frame(5));
      await received(edge.socket);
    } finally { gate.resume(); }
    assert.deepEqual(await acknowledgements(edge, 3), [101, 102, 103]);
    const failure = (await edge.next()).payload;
    assert.ok(failure?.$case === 'error' && failure.value.retryable);
    const gap = (await edge.next()).payload;
    assert.ok(gap?.$case === 'resyncRequired');
    assert.equal(gap.value.expectedSequence, 4);
    assert.equal((await f.read()).occupancy[0]?.count, 3);
    edge.send(roomEvent(f.homeId, 3, 100));
    edge.send(frame(4));
    edge.send(frame(5));
    assert.deepEqual(await acknowledgements(edge, 3), [103, 104, 105]);
    assert.equal((await f.read()).occupancy[0]?.count, 5);
    assert.equal(f.repository.read(state => state.edgeSequences[0]?.lastSequence), 5);
  });

test('command results and recovery snapshots remain ordered between queued telemetry frames',
  {timeout: 10_000}, async t => {
    const f = await property(t, true);
    const edge = await connect(t, f.app, f.homeId);
    const force = await f.post('/lights/selected-light/set', {mode: 'forced_on'}, 'ordered-force');
    assert.equal(force.statusCode, 200, force.body);
    const request = await edge.command('light.mode');
    const gate = blockCommit(t, f.persistence);
    try {
      edge.send(roomEvent(f.homeId, 1));
      await gate.entered;
      edge.send(roomEvent(f.homeId, 2));
      edge.respond(request, true, 1, {completed: true});
      edge.send(roomEvent(f.homeId, 3));
      edge.send(runtimeMessage(f.homeId, 4, 1));
      edge.send(roomEvent(f.homeId, 5));
      await received(edge.socket);
    } finally { gate.resume(); }
    assert.deepEqual(await acknowledgements(edge, 3), [101, 102, 103]);
    assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
    assert.deepEqual(await acknowledgements(edge, 1), [105]);
    assert.deepEqual(gate.writes.mock.calls.map(({arguments: [state]}) => [
      state.edgeSequences[0]?.lastSequence, state.edgeCommands[0]?.completedAt !== null,
    ]), [[1, false], [2, false], [2, true], [3, true], [4, true], [5, true]]);
    assert.equal((await f.read()).occupancy[0]?.count, 5);
  });

function runtimeMessage(homeId: string, sequence: number, count: number, label = 'Entry') {
  return EdgeEnvelope.create({homeId, edgeId: writer.id, sequence,
    payload: {$case: 'runtimeSnapshot', value: {
      homeId, configRevision: 1, eventSequence: sequence, lifecycle: HomeLifecycle.HOME_LIFECYCLE_SHADOW,
      cameras: [{homeId, cameraId: 'camera-1', calibrated: true,
        connection: CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE,
        observedAtUnixMs: Date.now(), lastFrameAtUnixMs: 0,
        cloudInferenceEnabled: false, cloudInferenceActive: true}],
      lights: Array.from({length: count}, (_, index) => ({
        homeId, lightId: index === 0 ? 'selected-light' : randomUUID(),
        name: index === 0 ? label : 'Large property corridor lighting group ' + index,
        zoneIds: [randomUUID()], overrideMode: LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO,
        connected: true, reported: ReportedLightState.REPORTED_LIGHT_STATE_OFF,
        desiredOn: false, lastReason: 'no_active_zone', observedAtUnixMs: Date.now(),
      })),
    }},
  });
}

function fragments(envelope: EdgeEnvelope) {
  const bytes = EdgeEnvelope.encode(envelope).finish();
  const contentSha256 = createHash('sha256').update(bytes).digest('hex');
  const count = Math.ceil(bytes.length / SNAPSHOT_CHUNK_BYTES);
  return Array.from({length: count}, (_, index) => EdgeEnvelope.create({
    homeId: envelope.homeId, edgeId: envelope.edgeId, sequence: envelope.sequence,
    payload: {$case: 'snapshotChunk', value: {
      contentSha256, count, index, data: bytes.subarray(index * SNAPSHOT_CHUNK_BYTES, (index + 1) * SNAPSHOT_CHUNK_BYTES),
    }},
  }));
}

test('chunked runtime transfer expires, rejects mixed identities and enforces the cumulative byte limit', (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const homeId = randomUUID();
  const snapshot = runtimeMessage(homeId, 9, 512);
  const parts = fragments(snapshot);
  const [first, second] = parts;
  assert.ok(first && second && first.payload?.$case === 'snapshotChunk' && second.payload?.$case === 'snapshotChunk');
  let expiries = 0;
  const assembly = new EdgeSnapshotAssembler(homeId, writer.id, () => { expiries++; });
  assert.equal(assembly.accept(first), undefined);
  t.mock.timers.tick(SNAPSHOT_TIMEOUT_MS - 1);
  assert.equal(expiries, 0);
  t.mock.timers.tick(1);
  assert.equal(expiries, 1);
  assert.throws(() => assembly.accept(second), /order/u);
  for (const change of [{sequence: 10}, {homeId: 'other'}, {edgeId: 'other'}]) {
    assert.equal(assembly.accept(first), undefined);
    assert.throws(() => assembly.accept({...second, ...change}));
  }
  const tooLarge = structuredClone(first);
  assert.ok(tooLarge.payload?.$case === 'snapshotChunk');
  tooLarge.payload.value.count = Math.ceil(SNAPSHOT_LIMIT_BYTES / SNAPSHOT_CHUNK_BYTES) + 1;
  assert.throws(() => assembly.accept(tooLarge));
  const valid = fragments(runtimeMessage(homeId, 9, 1, 'x'.repeat(EDGE_MESSAGE_BYTES)));
  const corrupt = valid.at(-1);
  assert.ok(corrupt?.payload?.$case === 'snapshotChunk');
  corrupt.payload.value.data.fill(0);
  assert.throws(() => valid.forEach((part) => assembly.accept(part)), /checksum/u);
  let complete;
  for (const part of parts) {
    assert.ok(EdgeEnvelope.encode(part).finish().length <= EDGE_MESSAGE_BYTES);
    complete = assembly.accept(part);
  }
  assert.deepEqual(complete, snapshot);
  t.mock.timers.tick(SNAPSHOT_TIMEOUT_MS);
  assert.equal(expiries, 1);
});

test('a large binary resync commits once after complete validation, never across disconnected sockets', async (t) => {
  const f = await property(t);
  const old = await connect(t, f.app, f.homeId);
  const parts = fragments(runtimeMessage(f.homeId, 7, 512));
  assert.ok(parts.length >= 2);
  const [first, ...remaining] = parts;
  assert.ok(first);
  old.send(first);
  old.socket.close();
  await once(old.socket, 'close');
  const next = await connect(t, f.app, f.homeId);
  const last = remaining.at(-1);
  assert.ok(last);
  next.send(last);
  assert.equal((await next.next()).payload?.$case, 'error');
  const before = await f.read();
  assert.equal(before.lights[0]?.reported_state, 'on');
  next.send(first);
  next.send({...last, sequence: 8});
  assert.equal((await next.next()).payload?.$case, 'error');
  assert.deepEqual(await f.read(), before);
  for (const part of parts) next.send(part);
  const ack = (await next.next()).payload;
  assert.ok(ack?.$case === 'runtimeSnapshotAck');
  assert.equal(ack.value.eventSequence, 7);
  const installed = await f.read();
  assert.equal(installed.event_sequence, before.event_sequence + 1);
  assert.equal(installed.lights.length, 1, 'An edge inventory cannot enroll unselected lamps.');
  assert.equal(installed.lights[0]?.reported_state, 'off');
  assert.equal(installed.lights[0]?.last_reason, null);
  assert.equal(installed.cameras[0]?.last_frame_at, null);
  assert.equal(installed.cameras[0]?.cloud_inference_enabled, true);
  assert.equal(installed.cameras[0]?.cloud_inference_active, true);
  for (const part of parts) next.send(part);
  assert.deepEqual((await next.next()).payload, ack);
  assert.deepEqual(await f.read(), installed);
});

test('a snapshot filtered before publication can recover unchanged readings once in the new world', async t => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  assert.equal((await f.upload(managedHomeTemplateBundle(), 0, 'empty-first')).statusCode, 200);
  const frame = runtimeMessage(f.homeId, 7, 512);
  assert.ok(frame.payload?.$case === 'runtimeSnapshot');
  const snapshot = frame.payload.value;
  snapshot.worldRevision = 2;
  snapshot.occupancy.push({homeId: f.homeId, sectionId: 'entry', name: 'Entry', count: 0,
    confidence: SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED,
    classification: SectionClassification.SECTION_CLASSIFICATION_INDOOR,
    lastEvidenceMonotonicMs: 0, outdoorExpiryMonotonicMs: 0, inferredOccupancyEnabled: false});
  snapshot.zones.push({homeId: f.homeId, zoneId: 'zone-entry', activationReasons: [],
    transition: ZoneTransitionState.ZONE_TRANSITION_STATE_OFF});
  const parts = fragments(frame);
  const resync = async () => {
    for (const part of parts) edge.send(part);
    assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
    return await f.read();
  };
  const early = await resync();
  assert.deepEqual(early.occupancy, []);
  assert.deepEqual(early.zones, []);
  assert.deepEqual(await resync(), early);
  const publish = () => f.upload(authoredBundle(), 1, 'added-section');
  assert.equal((await publish()).statusCode, 200);
  const installed = await resync();
  assert.equal(installed.occupancy[0]?.count, 0);
  assert.equal(installed.zones[0]?.active, false);
  assert.equal((await publish()).headers['idempotency-replayed'], 'true');
  assert.deepEqual(await resync(), installed, 'an upload retry must not invalidate a current snapshot');
});

test('the ordinary binary size boundary and transfers larger than the socket work queue both succeed', async (t) => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  const frame = runtimeMessage(f.homeId, 1, 1, 'x'.repeat(EDGE_MESSAGE_BYTES));
  assert.ok(frame.payload?.$case === 'runtimeSnapshot');
  const light = frame.payload.value.lights[0];
  assert.ok(light);
  const excess = EdgeEnvelope.encode(frame).finish().length - EDGE_MESSAGE_BYTES;
  light.name = light.name.slice(excess);
  assert.equal(EdgeEnvelope.encode(frame).finish().length, EDGE_MESSAGE_BYTES);
  edge.send(frame);
  assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
  const parts = fragments(runtimeMessage(f.homeId, 2, 1, 'x'.repeat(64 * SNAPSHOT_CHUNK_BYTES)));
  assert.ok(parts.length > 64);
  for (const part of parts) edge.send(part);
  const ack = (await edge.next()).payload;
  assert.ok(ack?.$case === 'runtimeSnapshotAck');
  assert.equal(ack.value.eventSequence, 2);
});

test('partial telemetry shares untouched immutable rows without changing catalog semantics', async t => {
  const f = await property(t);
  f.repository.project(f.homeId, state => {
    const home = state.homes[0];
    const lamp = home?.lights[0];
    assert.ok(home && lamp);
    const calibration = new EdgeTelemetry(home);
    calibration.observe('camera_state', {id: 'camera-1', state: 'degraded', healthIssue: 'calibration_missing'});
    calibration.observe('camera_calibrated', {cameraId: 'camera-1'});
    assert.equal(calibration.catalog().cameras[0]?.healthIssue, null);
    const telemetry = new EdgeTelemetry(home);
    telemetry.observe('camera_state', {id: 'camera-1', state: 'offline', healthIssue: 'no_frames'});
    telemetry.observe('camera_calibrated', {cameraId: 'camera-1'});
    const reported = telemetry.catalog();
    assert.equal(reported.cameras[0]?.healthIssue, 'no_frames');
    assert.equal(reported.cameras[0]?.state, 'offline');
    assert.equal(home.cameras[0]?.state, 'online');
    assert.equal(reported.lights, home.lights);
    const next = new EdgeTelemetry({...home, ...reported});
    next.observe('zone_runtime', {id: 'zone', transition: 'on'});
    assert.equal(next.catalog().lights, home.lights);
    assert.equal(next.replace({}).zones[0]?.active, true, 'omission retains the existing zone');
    const cleared = next.replace({zones: [], lights: []});
    assert.deepEqual(cleared.zones, []);
    assert.equal(cleared.lights[0]?.reportedState, 'unknown');
    assert.equal(home.lights[0]?.reportedState, 'on', 'a replacement must leave the previous state untouched');
    const replacement = Object.freeze({...lamp, displayName: 'Latest'});
    const duplicate = new EdgeTelemetry({...home, lights: Object.freeze([lamp, replacement])});
    assert.deepEqual(duplicate.catalog().lights, [replacement], 'legacy repeated IDs use the last value');
    const mutable = [lamp];
    const batch = new EdgeTelemetry({...home, lights: mutable});
    mutable.length = 0;
    assert.deepEqual(batch.catalog().lights, [lamp], 'a mutable source must be detached on entry');
    assert.throws(() => batch.observe('camera_state', {homeId: 'foreign', id: 'camera-1'}), /different home/);
    assert.throws(() => batch.replace({zones: [{id: 'z', transition: 'on'}, {id: 'z', transition: 'off'}]}),
      /duplicate/);
  });
});

test('one live notification respects each cursor, lease, camera reading and replacement home', async t => {
  const f = await property(t);
  const frames = new LiveFrames();
  f.repository.project(f.homeId, state => {
    const home = state.homes[0];
    const camera = home?.cameras[0];
    assert.ok(home && camera);
    const {eventSequence, worldRevision, configRevision, lifecycle} = home.summary;
    const event: RuntimeEvent = {homeId: f.homeId, sequence: eventSequence, kind: 'camera.changed',
      worldRevision, configRevision, occurredAt: new Date().toISOString(), payload: {}};
    const snapshot: RuntimeSnapshot = {homeId: f.homeId, lifecycle, eventSequence, worldRevision,
      configRevision, home: home.summary, edge: home.edge, occupancy: home.occupancy, zones: home.zones,
      lights: home.lights, cameras: [{...camera, cloudInferenceActive: true}]};
    const cursor = eventSequence - 1;
    const first = frames.encode(home, event, snapshot, cursor);
    assert.deepEqual(first.payload, encodeLiveRuntimeEvent(event, snapshot));
    assert.equal(frames.encode(home, event, {...snapshot}, cursor).payload, first.payload);
    const viewer: RuntimeSnapshot = {...snapshot, home: {...snapshot.home, role: 'viewer'}};
    assert.deepEqual(encodeLiveRuntimeEvent(event, viewer), first.payload);
    assert.equal(frames.encode(home, event, viewer, cursor).payload, first.payload);
    const behind = frames.encode(home, event, snapshot, cursor - 1);
    assert.equal(behind.resync, 'event_sequence_gap');
    assert.deepEqual(behind.payload, encodeLiveSnapshot(snapshot));
    assert.equal(frames.encode(home, event, snapshot, cursor).payload, first.payload);
    assert.equal(frames.encode(home, event, viewer, cursor - 1).payload, behind.payload);
    for (const ahead of [
      {...snapshot, eventSequence: event.sequence + 1},
      {...snapshot, configRevision: configRevision + 1},
      {...snapshot, worldRevision: worldRevision + 1},
    ]) {
      const replacement = frames.encode(home, event, ahead, cursor);
      assert.equal(replacement.resync, 'event_snapshot_mismatch');
      assert.equal(replacement.sequence, ahead.eventSequence);
      assert.deepEqual(replacement.payload, encodeLiveSnapshot(ahead));
    }
    for (const active of [true, null, false, true]) {
      const fresh: RuntimeSnapshot = {...snapshot, cameras: [{...camera, cloudInferenceActive: active}]};
      assert.deepEqual(frames.encode(home, event, fresh, cursor).payload, encodeLiveRuntimeEvent(event, fresh));
    }
    const expired: RuntimeSnapshot = {...snapshot, edge: {...home.edge, state: 'offline'}};
    assert.deepEqual(frames.encode(home, event, expired, cursor).payload, encodeLiveRuntimeEvent(event, expired));
    const updated = Object.freeze({...home, lights: []});
    const different = {...snapshot, lights: updated.lights};
    assert.deepEqual(frames.encode(updated, event, different, cursor).payload, encodeLiveRuntimeEvent(event, different));
  });
});

test('concurrent binary and JSON viewers receive the same committed fixture observation', async t => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  const cursor = (await f.read()).event_sequence;
  const url = `${edge.url}/homes/${f.homeId}/events?after_sequence=${cursor}`;
  const viewers = await Promise.all([true, true, false].map(async binary => {
    const socket = new WebSocket(url, binary ? LIVE_PROTOBUF_SUBPROTOCOL : [],
      {headers: authenticated(f.accessToken)});
    t.after(() => socket.terminate());
    await once(socket, binary ? 'message' : 'open', {signal: AbortSignal.timeout(2_000)});
    return socket;
  }));
  const updates = Promise.all(viewers.map(async socket => {
    const [data] = await once(socket, 'message', {signal: AbortSignal.timeout(2_000)});
    assert.ok(Buffer.isBuffer(data));
    return data;
  }));
  edge.send(runtimeMessage(f.homeId, 1, 1));
  const [first, second, json] = await updates;
  assert.ok(first && second && json);
  assert.deepEqual(first, second);
  const {payload, sequence} = decodeLiveEnvelope(first);
  assert.equal(sequence, cursor + 1);
  assert.ok(payload?.$case === 'runtimeEvent' && payload.value.payload?.$case === 'snapshot');
  const light = payload.value.payload.value.lights[0];
  assert.equal(light?.lightId, 'selected-light');
  assert.equal(light?.reported, ReportedLightState.REPORTED_LIGHT_STATE_OFF);
  const document: unknown = JSON.parse(json.toString());
  assert.partialDeepStrictEqual(document, {snapshot: {event_sequence: sequence, lights: [
    {id: 'selected-light', light_id: 'selected-light', reported: 'off', reported_state: 'off'},
  ]}});
  assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
});

test('camera activity, accepted frames, light causes and lease freshness survive HTTP and live projections', async (t) => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  const viewer = new WebSocket(`${edge.url}/homes/${f.homeId}/events`, LIVE_PROTOBUF_SUBPROTOCOL,
    {headers: authenticated(f.accessToken)});
  t.after(() => viewer.terminate());
  const live: ReturnType<typeof decodeLiveEnvelope>[] = [];
  viewer.on('message', (data) => {
    assert.ok(Buffer.isBuffer(data));
    live.push(decodeLiveEnvelope(data));
  });
  await once(viewer, 'message');
  const send = async (message: EdgeEnvelope) => {
    edge.send(message);
    assert.equal((await edge.next()).payload?.$case, 'outboxAck');
    const current = await f.read();
    for (let received = 0; received < 5; received++) {
      const packet = live.find((event) => event.sequence === current.event_sequence)?.payload;
      if (packet?.$case === 'runtimeEvent' && packet.value.payload?.$case === 'snapshot') {
        return {current, wire: packet.value.payload.value};
      }
      await once(viewer, 'message', {signal: AbortSignal.timeout(2_000)});
    }
    assert.fail('Missing live update');
  };
  const now = Date.now();
  let sequence = 0;
  const homeId = f.homeId;
  const camera = (active?: boolean, frame?: number, diagnostic = '') => send(EdgeEnvelope.create({
    edgeId: writer.id, homeId, sequence: ++sequence, outboxId: sequence,
    payload: {$case: 'runtimeEvent', value: {
      homeId, sequence, kind: 'camera_state', payload: {$case: 'camera', value: {
        homeId, cameraId: 'camera-1', calibrated: true, eyeCalibrated: true, cloudInferenceEnabled: false,
        cloudInferenceActive: active, observedAtUnixMs: now, lastFrameAtUnixMs: frame,
        diagnostic, connection: diagnostic ? CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED
          : CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE,
      }},
    }},
  }));
  const first = await camera(true, 0, 'inference_failed');
  assert.equal(first.current.cameras[0]?.health_issue, 'inference_failed');
  assert.equal(first.wire.cameras[0]?.diagnostic, 'inference_failed');
  assert.equal(first.current.cameras[0]?.cloud_inference_active, true);
  assert.equal(first.current.cameras[0]?.cloud_inference_enabled, true);
  assert.equal(first.current.cameras[0]?.last_frame_at, null);
  assert.equal(first.wire.cameras[0]?.cloudInferenceActive, true);
  assert.equal(first.wire.cameras[0]?.eyeCalibrated, true);
  assert.equal(first.wire.cameras[0]?.lastFrameAtUnixMs, 0);
  assert.equal(first.wire.cameras[0]?.observedAtUnixMs, now);
  assert.equal(first.wire.edge?.leaseExpiresAtUnixMs, Date.parse(first.current.edge.lease_expires_at ?? ''));
  assert.equal(first.wire.appliedLifecycle, HomeLifecycle.HOME_LIFECYCLE_SHADOW);
  assert.equal(first.wire.appliedConfigRevision, 1);
  assert.equal(first.wire.lifecycleStatus, 'applied');
  const second = await camera(false, now - 200);
  assert.equal(second.current.cameras[0]?.health_issue, null);
  assert.equal(second.wire.cameras[0]?.diagnostic, '');
  assert.equal(second.current.cameras[0]?.last_frame_at, new Date(now - 200).toISOString());
  assert.equal(second.current.cameras[0]?.cloud_inference_active, false);
  assert.equal(second.wire.cameras[0]?.cloudInferenceActive, false);
  const unknown = await camera();
  assert.equal(unknown.current.cameras[0]?.cloud_inference_active, null);
  assert.equal(unknown.wire.cameras[0]?.cloudInferenceActive, undefined);
  assert.equal(unknown.wire.cameras[0]?.lastFrameAtUnixMs, now - 200);
  const untrusted = await camera(false, now, 'rtsp://private.lan/stream');
  assert.equal(untrusted.current.cameras[0]?.health_issue, null);
  assert.equal(untrusted.wire.cameras[0]?.diagnostic, '');
  assert.doesNotMatch(JSON.stringify(untrusted), /private\.lan/);
  for (const [cause, external, expected] of [
    ['direct_visibility', false, 'direct_visibility'], ['no_active_zone', false, null],
    ['external_override', true, 'manual_override'], ['resume_auto', false, null],
    ['blind_occupancy', false, 'blind_occupancy'], ['other', false, null],
  ] as const) {
    const next = await send(EdgeEnvelope.create({
      homeId, edgeId: writer.id, sequence: ++sequence, outboxId: sequence,
      payload: {$case: 'runtimeEvent', value: {homeId, sequence, kind: 'light_runtime',
        payload: {$case: 'light', value: {
          homeId, lightId: 'selected-light', lastReason: cause, connected: true, observedAtUnixMs: now,
          overrideMode: external ? LightOverrideMode.LIGHT_OVERRIDE_MODE_EXTERNAL : LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO,
          ...(external && {overrideId:'wall', overrideExpiresAtUnixMs:now + 900_000, wallSwitchReturn:'1h'}),
          reported: ReportedLightState.REPORTED_LIGHT_STATE_ON, desiredOn: true,
        }},
      }},
    }));
    assert.equal(next.current.lights[0]?.last_reason, expected);
    assert.equal(next.current.lights[0]?.override_id, external ? 'wall' : undefined);
    assert.equal(next.current.lights[0]?.override_until, external ? now + 900_000 : undefined);
    assert.equal(next.wire.lights[0]?.overrideId, external ? 'wall' : undefined);
    assert.equal(next.wire.lights[0]?.overrideExpiresAtUnixMs, external ? now + 900_000 : undefined);
    assert.equal(next.wire.lights[0]?.wallSwitchReturn, undefined, 'observations cannot change controller configuration');
    assert.equal(next.wire.lights[0]?.lastReason, expected ?? '');
    assert.equal(next.wire.lights[0]?.managed, true);
    assert.equal(next.wire.lights[0]?.entityId, 'light.entry');
  }
});

test('shared-zone readiness and individual assignments require the same reciprocal link', async t => {
  const f = await property(t);
  const home = f.repository.activationAccess(f.homeId).homes[0];
  const world = home?.worldConfiguration;
  const light = home?.lights[0];
  const fixture = world?.fixtures[0];
  const zone = world?.zones[0];
  assert.ok(home && world && light && fixture && zone);
  const fixtures = Array.from({length: 512}, (_, i) =>
    ({...fixture, id: 'fixture-' + i, entityBindingId: 'light.entry_' + i}));
  const lights = fixtures.map((item, i) => ({...light, id: 'catalog-' + i, entityId: item.entityBindingId}));
  const ids = fixtures.map(item => item.id);
  const shared = {...world, fixtures, zones: [{...zone, fixtureIds: ids}]};
  const readiness = () => activationReadiness({...home, lights, worldConfiguration: shared}, true);
  assert.deepEqual(readiness().blockers, []);
  const last = lights.at(-1);
  assert.ok(last);
  assert.deepEqual(lightTopologyBlockers(shared, last), []);
  ids.pop();
  ids.push(fixture.id);
  assert.deepEqual(readiness().blockers, ['fixture_zone_mapping_mismatch']);
  assert.deepEqual(lightTopologyBlockers(shared, last), readiness().blockers);
  ids.pop();
  ids.push('fixture-511');
  assert.equal(readiness().canActivate, true, 'the previous review cannot outlive an edit');

  const duplicate = [zone.id, zone.id];
  const check = (authored: string[], selected: string[]) => lightTopologyBlockers({
    ...world, fixtures: [{...fixture, zoneIds: authored}],
    zones: [zone, {...zone, id: 'also'}],
  }, {...light, zoneIds: selected});
  assert.deepEqual(check(duplicate, [zone.id]), []);
  assert.deepEqual(check([zone.id], duplicate), []);
  assert.deepEqual(check(['also', zone.id], [...duplicate, 'also']), []);
  assert.deepEqual(check(['also', zone.id], duplicate), ['fixture_zone_mapping_mismatch']);
  assert.deepEqual(check(['also'], [zone.id]), ['fixture_zone_mapping_mismatch']);
  assert.deepEqual(check([], [zone.id]), ['fixture_zone_mapping_mismatch']);
});

test('readiness names a bounded sample of affected records without exposing bindings', async t => {
  const f = await property(t);
  await f.repository.mutate(state => {
    const home = state.homes[0];
    const world = home?.worldConfiguration;
    const section = world?.sections[0];
    assert.ok(home && world && section);
    state.homes = [{...home,
      lights: home.lights.map(light => ({...light, connected: false})),
      cameras: home.cameras.map(camera => ({...camera, calibrated: false, calibrationStatus: 'queued'})),
      worldConfiguration: {...world, sections: Array.from({length: 50}, (_, i) => ({
        ...section, id: 'hall-' + i, confirmed: false, occupancyPolicy: 'infer_from_portals',
      }))},
    }];
  });
  const preview = await f.app.inject({url: f.path + '/readiness', headers: authenticated(f.accessToken)});
  assert.equal(preview.statusCode, 200);
  const {blockers, affected} = preview.json<{
    blockers: string[]; affected: {code: string; kind: string; id: string}[];
  }>();
  assert.ok(Array.isArray(affected));
  assert.ok(affected.every(item => blockers.includes(item.code)));
  assert.doesNotMatch(preview.body, /light\.entry|controller-1/u);
  const records = (code: string) => affected.filter(item => item.code === code).map(item => [item.kind, item.id]);
  assert.deepEqual(records('camera_calibration_pending'), [['camera', 'camera-1']]);
  assert.deepEqual(records('camera_calibration_incomplete'), [['camera', 'camera-1']]);
  assert.deepEqual(records('managed_fixture_unavailable'), [['light', 'selected-light']]);
  for (const code of ['section_confirmation_incomplete', 'inferred_section_portal_coverage_incomplete']) {
    assert.deepEqual(records(code), [['section', 'hall-0'], ['section', 'hall-1'], ['section', 'hall-2']]);
  }
});

test('readiness is scoped, role-gated and reports the same evidence as the activation transaction', async (t) => {
  const f = await property(t);
  const readiness = (token = f.accessToken, path = f.path) =>
    f.app.inject({url: path + '/readiness', headers: authenticated(token)});
  const before = await f.read();
  const allowed = await readiness();
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.deepEqual(allowed.json(), {home_id: f.homeId, active_lease: true,
    config_revision: before.config_revision, world_revision: before.world_revision, can_activate: true, blockers: []});
  assert.deepEqual(await f.read(), before, 'Preview is read-only.');
  const outsider = await registerOwner(f.app, 'outsider@example.test');
  assert.equal((await readiness(outsider.accessToken)).statusCode, 403);
  assert.equal((await readiness('no-session')).statusCode, 401);
  assert.equal((await readiness(f.accessToken, api + '/homes/other')).statusCode, 404);
  await f.repository.mutate((state) => {
    state.homes = state.homes.map((home) => {
      const world = home.worldConfiguration;
      assert.ok(world);
      const fixture = world.fixtures[0];
      assert.ok(fixture);
      return {
        ...home,
        cameras: home.cameras.map((camera) => ({...camera, eyeCalibrated: false})),
        worldConfiguration: {...world,
          fixtures: [...world.fixtures, {...fixture, id: 'distinct-id-same-entity'}]},
      };
    });
  });
  const evidence = (await readiness()).json<{can_activate: boolean; blockers: string[];
    affected: {code: string; kind: string; id: string}[]}>();
  assert.equal(evidence.can_activate, false);
  assert.ok(evidence.blockers.includes('eye_calibration_required'));
  assert.deepEqual(evidence.affected.filter(item => item.code === 'eye_calibration_required'),
    [{code: 'eye_calibration_required', kind: 'camera', id: 'camera-1'}]);
  assert.ok(evidence.blockers.includes('fixture_binding_ambiguous'));
  const rejected = await f.post('/lifecycle', {lifecycle: 'active', expected_config_revision: 1});
  assert.equal(rejected.statusCode, 409, rejected.body);
  assert.deepEqual(rejected.json<{error: {details: {blockers: string[]}}}>().error.details.blockers,
    evidence.blockers);
  for (const role of ['manager', 'viewer'] as const) {
    await f.repository.mutate((state) => {
      state.memberships = state.memberships.map((row) =>
        row.householdId === outsider.householdId ? row : {...row, role});
    });
    assert.equal((await readiness()).statusCode, role === 'manager' ? 200 : 403);
    assert.equal((await f.post('/lifecycle', {lifecycle: 'active', expected_config_revision: 1})).statusCode, 403);
  }
});

test('a local pause fences a queued activation, stale results and replay until a new owner review', async (t) => {
  const f = await property(t);
  const homeId = f.homeId;
  const activate = (expected: number) => f.post('/lifecycle', {
    lifecycle: 'active', expected_config_revision: expected,
  });
  assert.equal((await activate(1)).statusCode, 200);
  const edge = await connect(t, f.app, homeId);
  const stale = await edge.command('lifecycle.set');
  const pause = (sequence: number, origin = 'local') => edge.send(EdgeEnvelope.create({
    homeId, edgeId: writer.id, sequence, outboxId: sequence,
    payload: {$case: 'runtimeEvent', value: {
      homeId, sequence, kind: 'home_lifecycle', payload: {$case: 'adapterPayloadJson',
        value: Buffer.from(JSON.stringify({origin, lifecycle: 'shadow', config_revision: 2}))},
    }},
  }));
  pause(1);
  assert.equal((await edge.next()).payload?.$case, 'outboxAck');
  const safety = await edge.command('home.sync');
  assert.equal(safety.expectedConfigRevision, 3);
  const paused = await f.read();
  assert.equal(paused.lifecycle, 'shadow');
  assert.equal(paused.applied_lifecycle, 'shadow');
  assert.equal(paused.lifecycle_status, 'applied');
  assert.equal(paused.config_revision, 3);
  assert.equal(paused.applied_config_revision, 2);
  assert.equal((await activate(2)).statusCode, 409);
  edge.respond(stale, true, 2, {lifecycle: 'active', config_revision: 2});
  edge.respond(safety, true, 3, {lifecycle: 'shadow', config_revision: 3});
  await committed(f.repository, safety.idempotencyKey);
  assert.equal((await f.read()).applied_lifecycle, 'shadow');

  assert.equal((await activate(3)).statusCode, 200);
  const fresh = await edge.command('lifecycle.set');
  assert.deepEqual(JSON.parse(Buffer.from(fresh.payloadJson).toString()), {
    lifecycle: 'active', acknowledged_local_pause_revision: 2,
  });
  edge.respond(fresh, true, 4, {lifecycle: 'active', config_revision: 4});
  await committed(f.repository, fresh.idempotencyKey);
  pause(2);
  assert.equal((await edge.next()).payload?.$case, 'outboxAck');
  pause(3, 'coordinator');
  assert.equal((await edge.next()).payload?.$case, 'outboxAck');
  const active = await f.read();
  assert.equal(active.applied_lifecycle, 'active');
  assert.equal(active.lifecycle, 'active');
  assert.equal(active.config_revision, 4);
  assert.deepEqual(f.repository.read((state) => state.homes[0]?.localPause), {revision: 2, reviewed: true});
});

for (const source of ['snapshot', 'event'] as const) {
  test(`a local pause by ${source} between queued telemetry frames dispatches the safety sync`,
    {timeout: 10_000}, async t => {
      const f = await property(t);
      const homeId = f.homeId;
      const edge = await connect(t, f.app, homeId);
      assert.equal((await f.post('/lifecycle', {lifecycle: 'active', expected_config_revision: 1})).statusCode, 200);
      await edge.command('lifecycle.set');
      const gate = blockCommit(t, f.persistence);
      try {
        edge.send(roomEvent(homeId, 1));
        await gate.entered;
        edge.send(roomEvent(homeId, 2));
        if (source === 'snapshot') {
          const snapshot = runtimeMessage(homeId, 3, 1);
          assert.ok(snapshot.payload?.$case === 'runtimeSnapshot');
          Object.assign(snapshot.payload.value, {configRevision: 2, lifecycleStatus: 'local_pause',
            appliedLifecycle: HomeLifecycle.HOME_LIFECYCLE_SHADOW, appliedConfigRevision: 2});
          edge.send(snapshot);
        } else {
          edge.send(EdgeEnvelope.create({homeId, edgeId: writer.id, sequence: 3, outboxId: 103,
            payload: {$case: 'runtimeEvent', value: {homeId, sequence: 3, kind: 'home_lifecycle',
              payload: {$case: 'adapterPayloadJson', value: Buffer.from(JSON.stringify({
                origin: 'local', lifecycle: 'shadow', config_revision: 2,
              }))},
            }},
          }));
        }
        edge.send(roomEvent(homeId, 4));
        await received(edge.socket);
      } finally { gate.resume(); }
      assert.deepEqual(await acknowledgements(edge, 2), [101, 102]);
      if (source === 'snapshot') assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
      else assert.deepEqual(await acknowledgements(edge, 1), [103]);
      const command = await edge.command('home.sync');
      assert.equal(command.expectedConfigRevision, 3);
      assert.deepEqual(await acknowledgements(edge, 1), [104]);
      const paused = await f.read();
      assert.equal(paused.lifecycle, 'shadow');
      assert.equal(paused.applied_config_revision, 2);
      assert.equal(paused.occupancy[0]?.count, 4);
    });
}

test('a missing pause event can be recovered by snapshot at the same event cursor', async (t) => {
  const f = await property(t, true);
  const edge = await connect(t, f.app, f.homeId, writer, 0, 2);
  const resync = (await edge.next()).payload;
  assert.ok(resync?.$case === 'resyncRequired');
  assert.equal(resync.value.reason, 'configuration_ahead');
  const snapshot = runtimeMessage(f.homeId, 0, 1);
  assert.ok(snapshot.payload?.$case === 'runtimeSnapshot');
  const status = snapshot.payload.value;
  status.configRevision = 2;
  status.lifecycleStatus = 'local_pause';
  status.appliedLifecycle = HomeLifecycle.HOME_LIFECYCLE_SHADOW;
  status.appliedConfigRevision = 2;
  edge.send(snapshot);
  assert.equal((await edge.next()).payload?.$case, 'runtimeSnapshotAck');
  const paused = await f.read();
  assert.equal(paused.applied_lifecycle, 'shadow');
  assert.equal(paused.lifecycle, 'shadow');
  assert.equal(paused.applied_config_revision, 2);
  assert.equal(paused.config_revision, 2);
  const restart = await coordinator(t, f.persistence, f.snapshots);
  assert.deepEqual(restart.repository.read((state) => state.homes[0]?.localPause), {revision: 2, reviewed: false});
  assert.deepEqual(await f.read(restart.app), paused);
});

test('a failed safety synchronization is retried once per reconnect until proven', async (t) => {
  const f = await property(t, true);
  const pause = await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1});
  assert.equal(pause.statusCode, 200);
  // A requested Shadow mode is insufficient evidence of a physical pause.
  const activate = await f.post('/lifecycle', {lifecycle: 'active', expected_config_revision: 2});
  assert.equal(activate.statusCode, 409);
  assert.ok(activate.json<{error: {details: {blockers: string[]}}}>().error.details.blockers
    .includes('shadow_review_required'));
  const edge = await connect(t, f.app, f.homeId);
  const request = await edge.command('lifecycle.set');
  edge.respond(request, false, 1, {});
  const repair = await edge.command('home.sync');
  edge.respond(repair, false, 1, {});
  await committed(f.repository, repair.idempotencyKey);
  assert.equal((await f.read()).lifecycle_status, 'rejected');
  assert.equal(f.repository.read((state) => state.edgeCommands.filter((command) => !command.completedAt).length), 0);
  edge.socket.terminate();
  const reconnected = await connect(t, f.app, f.homeId);
  const recovered = await reconnected.command('home.sync');
  assert.notEqual(recovered.idempotencyKey, repair.idempotencyKey);
  assert.equal(recovered.expectedConfigRevision, 2);
  reconnected.respond(recovered, true, 2, {lifecycle: 'shadow', config_revision: 2});
  await committed(f.repository, recovered.idempotencyKey);
  const current = await f.read();
  assert.equal(current.lifecycle_status, 'applied');
  assert.equal(current.applied_lifecycle, 'shadow');
  assert.equal(current.applied_config_revision, 2);
});


test('expired lease at the same cursor and idle renewal reach live clients, then queued work resumes', async (t) => {
  const f = await property(t, true);
  const edge = await connect(t, f.app, f.homeId);
  const before = await f.read();
  await f.repository.mutate((state) => {
    state.homes = state.homes.map((home) => ({...home, edge: {...home.edge,
      leaseExpiresAt: new Date(Date.now() - 1).toISOString()}}));
  });
  const viewer = new WebSocket(
    `${edge.url}/homes/${f.homeId}/events?after_sequence=${before.event_sequence}`,
    LIVE_PROTOBUF_SUBPROTOCOL, {headers: authenticated(f.accessToken)},
  );
  t.after(() => viewer.terminate());
  const live: ReturnType<typeof decodeLiveEnvelope>[] = [];
  viewer.on('message', (data) => {
    assert.ok(Buffer.isBuffer(data));
    live.push(decodeLiveEnvelope(data));
  });
  const next = async () => {
    if (!live.length) await once(viewer, 'message', {signal: AbortSignal.timeout(2_000)});
    const received = live.shift();
    assert.ok(received);
    return received;
  };
  assert.equal((await next()).payload?.$case, 'ready');
  const expired = await next();
  assert.equal(expired.sequence, before.event_sequence);
  assert.ok(expired.payload?.$case === 'runtimeSnapshot');
  assert.equal(expired.payload.value.edge?.activeLease, false);
  assert.equal(expired.payload.value.appliedLifecycle, HomeLifecycle.HOME_LIFECYCLE_ACTIVE);

  assert.equal((await f.post('/lifecycle', {lifecycle: 'shadow', expected_config_revision: 1})).statusCode, 200);
  const queued = (await next()).payload;
  assert.ok(queued?.$case === 'runtimeEvent' && queued.value.payload?.$case === 'snapshot');
  assert.equal(queued.value.payload.value.edge?.activeLease, false);
  assert.equal(queued.value.payload.value.lifecycleStatus, 'queued');

  const heartbeat = await f.app.inject({method: 'POST', url: `${api}/edges/${writer.id}/heartbeat`,
    headers: {authorization: `Edge ${writer.credential}`, 'idempotency-key': 'lease-renewal'}, payload: {}});
  assert.equal(heartbeat.statusCode, 200, heartbeat.body);
  const renewed = await next();
  assert.equal(renewed.sequence, before.event_sequence + 2);
  const packet = renewed.payload;
  assert.ok(packet?.$case === 'runtimeEvent' && packet.value.payload?.$case === 'snapshot');
  assert.equal(packet.value.kind, 'edge.changed');
  assert.equal(packet.value.payload.value.edge?.activeLease, true);
  assert.equal(packet.value.payload.value.edge?.leaseExpiresAtUnixMs,
    Date.parse(heartbeat.json<{lease_expires_at: string}>().lease_expires_at));
  const resumed = await edge.command('lifecycle.set');
  edge.respond(resumed, true, 2, {lifecycle: 'shadow', config_revision: 2});
  await committed(f.repository, resumed.idempotencyKey);
  assert.equal((await f.read()).applied_lifecycle, 'shadow');
});


test('HTTP reports are property-atomic and cannot invent catalog entries or alter camera consent', async (t) => {
  const f = await property(t);
  const report = (payload: Record<string, unknown>) => f.app.inject({
    method: 'POST', url: `${api}/edges/${writer.id}/runtime`,
    headers: {authorization: `Edge ${writer.credential}`, 'idempotency-key': randomUUID()}, payload,
  });
  const before = await f.read();
  const now = new Date().toISOString();
  const cameras = [
    {id: 'camera-1', home_id: f.homeId, state: 'degraded', observed_at: now,
      cloud_inference_enabled: false, cloud_inference_active: true, calibrated: false},
    {id: 'unknown', home_id: f.homeId, state: 'online'},
  ];
  for (const invalid of [
    {home_id: 'other'}, {lights: [{home_id: 'other'}]}, {occupancy: [{home_id: 'other'}]},
    {cameras: [{id: 'camera-1', state: 'offline', home_id: 'other'}]},
  ]) {
    assert.equal((await report({cameras, ...invalid})).statusCode, 403);
    assert.deepEqual(await f.read(), before);
  }
  const result = await report({home_id: f.homeId, cameras,
    lights: [
      {id: 'unknown', reported_state: 'on'},
      {id: 'selected-light', reported_state: 'off', last_reason: 'no_active_zone'},
    ]});
  assert.equal(result.statusCode, 200, result.body);
  const current = await f.read();
  assert.equal(current.cameras.length, 1);
  assert.equal(current.cameras[0]?.calibrated, true);
  assert.equal(current.cameras[0]?.state, 'degraded');
  assert.equal(current.cameras[0]?.cloud_inference_enabled, true);
  assert.equal(current.cameras[0]?.cloud_inference_active, true);
  assert.equal(current.cameras[0]?.last_health_at, now);
  assert.equal(current.cameras[0]?.last_frame_at, null);
  assert.equal(current.lights.length, 1);
  assert.equal(current.lights[0]?.reported_state, 'off');
  assert.equal(current.lights[0]?.desired_on, true);
  assert.equal(current.lights[0]?.last_reason, null);
});


test('a rejected activation cannot be reapplied by an older catalog repair in the queue', async (t) => {
  const f = await property(t);
  const edge = await connect(t, f.app, f.homeId);
  assert.equal((await f.post('/cameras/camera-1/cloud-inference',
    {enabled: false, expected_config_revision: 1})).statusCode, 200);
  const consent = await edge.command('camera.cloud_inference');
  assert.equal((await f.post('/lifecycle', {lifecycle: 'active', expected_config_revision: 2})).statusCode, 200);
  edge.respond(consent, false, 1, {});
  const active = await edge.command('lifecycle.set');
  edge.respond(active, false, 1, {});
  const safety = await edge.command('home.sync');
  assert.equal(safety.expectedConfigRevision, 4);
  const payload: unknown = JSON.parse(Buffer.from(safety.payloadJson).toString());
  assert.ok(payload && typeof payload === 'object' && 'home' in payload &&
    payload.home && typeof payload.home === 'object' && 'lifecycle' in payload.home);
  assert.equal(payload.home.lifecycle, 'shadow');
  edge.respond(safety, true, 4, {lifecycle: 'shadow', config_revision: 4});
  await committed(f.repository, safety.idempotencyKey);
  assert.equal((await f.read()).applied_lifecycle, 'shadow');
  assert.equal(f.repository.read((state) => state.edgeCommands.filter((entry) => !entry.completedAt).length), 0);
});
