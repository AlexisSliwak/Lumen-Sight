import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {afterEach, test} from 'node:test';
import type {FastifyInstance} from 'fastify';
import WebSocket from 'ws';
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  LIVE_PROTOBUF_SUBPROTOCOL,
  decodeLiveEnvelope,
} from '../../shared/protocol-v2.js';
import {
  EdgeEnvelope,
  HomeLifecycle,
  SectionClassification,
  SectionOccupancyConfidence,
  ZoneTransitionState,
} from '../../shared/generated/lumen_v2.js';
import {createControlPlane} from '../app.js';
import {loadServerConfig} from '../config.js';
import {generateTotp, sha256} from '../security.js';
import {
  ControlRepository,
  MemoryEventBus,
  MemorySnapshotStore,
  MemoryStatePersistence,
  edgeCommandPayloadDigest,
  type SnapshotStore,
} from '../store.js';

import {
  registerOwner,
  authenticated,
  collectSocketMessages,
  collectBinaryEdgeEnvelopes,
  edgeClaimProof,
  edgeReleaseAttestation,
} from './control-fixtures.js';

const applications: FastifyInstance[] = [];

test('dispatch replays pending commands on reconnect and omits completed and foreign-home work', async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'dispatch-home'), payload: {name: 'Dispatch'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'dispatch-edge';
  const credential = 'dispatch-test-credential';
  await repository.mutate((state) => {
    state.homes = state.homes.map((home) => ({...home, edge: {...home.edge, id: edgeId}}));
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential),
      publicKey: '', revokedAt: null, createdAt: ''});
    for (const [key, scopedHome, completedAt] of [
      ['foreign', 'different-home', null], ['done', homeId, '2026-01-01T00:00:00Z'],
      ['pending', homeId, null],
    ] as const) state.edgeCommands.push({edgeId, homeId: scopedHome, idempotencyKey: key,
      expectedConfigRevision: 1, command: {action: 'home.sync', payload: {label: key}},
      createdAt: '', completedAt, result: null});
  });
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const connect = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v2/events`,
      {headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`}});
    context.after(() => socket.terminate());
    const next = collectSocketMessages(socket);
    await once(socket, 'open');
    socket.send(JSON.stringify({type: 'edge_hello', edge_id: edgeId, protocol_version: 2, homes: []}));
    assert.equal((await next()).type, 'edge_ready');
    return {socket, next};
  };
  const first = await connect();
  assert.equal((await first.next()).idempotency_key, 'pending');
  const second = await connect();
  assert.equal((await second.next()).idempotency_key, 'pending');
  // Publish completion through the repository, as another replica could, before reconnect.
  await repository.mutate((state) => {
    state.edgeCommands = state.edgeCommands.map((command) => command.idempotencyKey === 'pending'
      ? {...command, completedAt: new Date().toISOString(), result: {ok: true}} : command);
    state.edgeCommands.push({edgeId, homeId, idempotencyKey: 'fresh', expectedConfigRevision: 2,
      command: {action: 'home.sync', payload: {label: 'fresh'}}, createdAt: '', completedAt: null, result: null});
  });
  const third = await connect();
  assert.equal((await third.next()).idempotency_key, 'fresh');
});

test('replacing an edge connection closes its predecessor and preserves successor readiness', async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'replacement-home'), payload: {name: 'Replacement home'},
  });
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'replacement-edge';
  const credential = 'replacement-edge-test-credential';
  await repository.mutate((state) => {
    const home = state.homes.find((value) => value.summary.id === homeId);
    assert.ok(home);
    state.homes = state.homes.map((value) => value === home
      ? {...home, edge: {...home.edge, id: edgeId, state: 'online',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString()}}
      : value);
    state.edgeCredentials.push({edgeId, homeId,
      credentialHash: sha256(credential),
      publicKey: '', revokedAt: null, createdAt: new Date().toISOString()});
  });
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const url = `ws://127.0.0.1:${address.port}/api/v2/events`;
  const options = {headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`}};
  const predecessor = new WebSocket(url, options);
  context.after(() => predecessor.terminate());
  await once(predecessor, 'open');
  const closed = once(predecessor, 'close', {signal: AbortSignal.timeout(2_000)});
  const successor = new WebSocket(url, options);
  context.after(() => successor.terminate());
  await once(successor, 'open');
  assert.equal((await closed)[0], 4000);
  const ready = once(successor, 'message', {signal: AbortSignal.timeout(2_000)});
  successor.send(JSON.stringify({type: 'edge_hello', edge_id: edgeId, protocol_version: 2, homes: []}));
  const [message] = await ready;
  assert.equal(JSON.parse(String(message)).type, 'edge_ready');
  assert.equal(successor.readyState, WebSocket.OPEN);
});

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

for (const ordering of ['new-first', 'old-first', 'old-fails']) {
test(`late discovery results cannot replace a newer discovery request (${ordering})`, async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'discovery-order-home'), payload: {name: 'Discovery'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'discovery-order-edge';
  const credential = 'discovery-order-fixture';
  await repository.mutate((state) => {
    const home = state.homes.find((value) => value.summary.id === homeId);
    assert.ok(home);
    state.homes = state.homes.map((value) => value === home
      ? {...home, edge: {...home.edge, id: edgeId, state: 'online',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString()}} : value);
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential),
      publicKey: '', revokedAt: null, createdAt: new Date().toISOString()});
    for (const key of ['old', 'new']) state.edgeCommands.push({edgeId, homeId,
      idempotencyKey: key, expectedConfigRevision: home.summary.configRevision,
      command: {action: 'camera.discover', payload: {}}, createdAt: new Date().toISOString(),
      completedAt: null, result: null});
  });
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v2/events`, {
    headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`},
  });
  context.after(() => socket.terminate());
  await once(socket, 'open');
  const camera = (name: string) => ({discovery_id: `onvif-${'a'.repeat(32)}`,
    host_hint: `device-${'b'.repeat(12)}`, profiles: ['T'], name, manufacturer: 'Fixture', model: 'Fixture'});
  const complete = async (key: string, name?: string) => {
    socket.send(JSON.stringify({type: 'command_result', home_id: homeId, idempotency_key: key,
      ok: name !== undefined, result: {cameras: name ? [camera(name)] : []},
      ...(name === undefined ? {error: {code: 'discovery_failed'}} : {})}));
    // Wait for the durable receipt, independently of whether an event is emitted.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (repository.read((state) => state.edgeCommands.some((command) =>
        command.idempotencyKey === key && command.completedAt !== null))) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail('Discovery result was not committed');
  };
  if (ordering !== 'old-first') await complete('new', 'New camera');
  const before = repository.read((state) => state.homes.find((home) => home.summary.id === homeId));
  await complete('old', ordering === 'old-fails' ? undefined : 'Old camera');
  const after = repository.read((state) => state.homes.find((home) => home.summary.id === homeId));
  assert.deepEqual(after?.discoveries, before?.discoveries);
  assert.equal(after?.summary.eventSequence, before?.summary.eventSequence);
  if (ordering === 'old-first') {
    await complete('new', 'New camera');
    assert.equal(repository.read((state) => state.homes.find((home) =>
      home.summary.id === homeId)?.discoveries[0]?.name), 'New camera');
  }
});
}

async function application(
  snapshots?: SnapshotStore,
): Promise<FastifyInstance> {
  const app = await createControlPlane({
    config: {
      host: '127.0.0.1',
      port: 0,
      publicUrl: 'http://127.0.0.1:8787',
      signingSecret: 'test-signing-secret-with-at-least-32-bytes',
      environment: 'test',
      allowInMemoryDependencies: true,
      inferenceWorkerSecret: 'test-inference-worker-secret',
    },
    ...(snapshots ? {snapshots} : {}),
  });
  applications.push(app);
  return app;
}

async function applicationWithRepository(
  eventBus = new MemoryEventBus(),
  persistence = new MemoryStatePersistence(),
  snapshots?: SnapshotStore,
): Promise<{
  readonly app: FastifyInstance;
  readonly repository: ControlRepository;
}> {
  const repository = new ControlRepository(persistence);
  const app = await createControlPlane({
    repository,
    eventBus,
    ...(snapshots ? {snapshots} : {}),
    config: {
      host: '127.0.0.1',
      port: 0,
      publicUrl: 'http://127.0.0.1:8787',
      signingSecret: 'test-signing-secret-with-at-least-32-bytes',
      environment: 'test',
      allowInMemoryDependencies: true,
      inferenceWorkerSecret: 'test-inference-worker-secret',
    },
  });
  applications.push(app);
  return {app, repository};
}

test('HTTP conversion preserves nested JSON data, errors and non-JSON responses', async () => {
  const app = await application();
  const record: unknown = JSON.parse(
    '{"someKey":1,"some_key":2,"__proto__":{"homeId":"h"},"constructor":3}',
  );
  const bytes = Buffer.from([0, 255, 128, 1]);
  app.get('/test-json', async () => ({
    relatedLights: [record, record], absentValue: undefined, observedAt: new Date(0),
    lastState: {lightId: 7, light_id: undefined, zoneId: undefined, homeId: 9, zone_id: 1},
  }));
  app.get('/test-raw', async (_request, reply) => {
    reply.type('application/octet-stream');
    return bytes;
  });
  app.get('/test-html', async (_request, reply) => {
    reply.type('text/html');
    return '<p>homeId</p>';
  });

  const response = await app.inject({url: '/test-json'});
  assert.equal(response.statusCode, 200);
  const expected: unknown = JSON.parse('{"some_key":2,"__proto__":{"home_id":"h"},"constructor":3}');
  assert.equal(response.body, JSON.stringify({
    related_lights: [expected, expected], observed_at: '1970-01-01T00:00:00.000Z',
    last_state: {light_id: 7, home_id: 9, zone_id: 1},
  }));
  assert.deepEqual((await app.inject({url: '/test-raw'})).rawPayload, bytes);
  assert.equal((await app.inject({url: '/test-html'})).body, '<p>homeId</p>');
  const rejected = await app.inject({url: '/api/v2/homes/foreign/runtime'});
  assert.equal(rejected.statusCode, 401);
  assert.equal(typeof rejected.json<{error: {request_id: string}}>().error.request_id, 'string');
});

test('malformed, oversized and unsupported request bodies retain their client error status', async () => {
  const app = await application();
  for (const [contentType, payload, expected] of [
    ['application/json', '{', 400],
    ['application/json', JSON.stringify({value: 'x'.repeat(1024 * 1024)}), 413],
    ['application/x-unrecognized', 'payload', 415],
  ] as const) {
    const response = await app.inject({
      method: 'POST', url: '/api/v2/auth/login',
      headers: {'content-type': contentType}, payload,
    });
    assert.equal(response.statusCode, expected, response.body);
    assert.equal(response.json<{error: {code: string}}>().error.code, 'invalid_request');
  }
});

test('authentication limits trust forwarded clients only through configured proxies', async () => {
  for (const trustedProxies of [undefined, '127.0.0.1']) {
    const app = await createControlPlane({config: loadServerConfig({
      NODE_ENV: 'test', LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES: 'true',
      ...(trustedProxies ? {LUMEN_TRUSTED_PROXIES: trustedProxies} : {}),
    })});
    applications.push(app);
    const login = (client: string, remoteAddress = '127.0.0.1') => app.inject({
      method: 'POST', url: '/api/v2/auth/login', payload: {}, remoteAddress,
      headers: {'x-forwarded-for': client},
    });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await login('198.51.100.1')).statusCode, 400);
    }
    assert.equal((await login('198.51.100.1')).statusCode, 429);
    assert.equal((await login('198.51.100.2')).statusCode, trustedProxies ? 400 : 429);
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await login(`198.51.100.${attempt + 10}`, '192.0.2.1');
      assert.equal(response.statusCode, attempt < 10 ? 400 : 429,
        'An untrusted peer cannot bypass its limit by changing forwarded headers');
    }
  }
});

test('passwords preserve leading and trailing whitespace across enrollment and login', async () => {
  const app = await application();
  const email = 'spaces@example.test';
  const password = '  correct horse battery staple  ';
  const registered = await app.inject({
    method: 'POST', url: '/api/v2/auth/register',
    payload: {email, password, household_name: 'Exact passwords'},
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const code = generateTotp(registered.json<{totp_secret: string}>().totp_secret);
  for (const [url, factor] of [
    ['/api/v2/auth/totp/verify', {code}],
    ['/api/v2/auth/login', {totp_code: code}],
  ] as const) {
    const truncated = await app.inject({
      method: 'POST', url, payload: {email, password: password.trim(), ...factor},
    });
    assert.equal(truncated.statusCode, 401, 'A different password must not authenticate');
    const exact = await app.inject({method: 'POST', url, payload: {email, password, ...factor}});
    assert.equal(exact.statusCode, 200, exact.body);
  }
});

test('disabled accounts cannot enroll, sign in, finish challenges, refresh or claim approved devices', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const credentials = {email: 'owner@example.test', password: 'correct horse battery staple'};
  const challenge = await app.inject({method: 'POST', url: '/api/v2/auth/login', payload: credentials});
  const loggedIn = await app.inject({
    method: 'POST', url: '/api/v2/auth/login',
    payload: {...credentials, totp_code: generateTotp(owner.totpSecret)},
  });
  const started = await app.inject({method: 'POST', url: '/api/v2/auth/device/start'});
  const device = started.json<{user_code: string; device_code: string}>();
  const approved = await app.inject({
    method: 'POST', url: '/api/v2/auth/device/approve',
    headers: authenticated(owner.accessToken), payload: {user_code: device.user_code},
  });
  assert.equal(approved.statusCode, 200, approved.body);
  await repository.mutate((state) => { state.users[0] = {...state.users[0]!, disabled: true}; });
  const before = repository.read((state) => state);
  const attempts = [
    ['/auth/totp/verify', {...credentials, code: generateTotp(owner.totpSecret)}],
    ['/auth/login', credentials],
    ['/auth/login', {...credentials, recovery_code: owner.recoveryCode}],
    ['/auth/totp', {
      challenge_id: challenge.json<{totp_challenge_id: string}>().totp_challenge_id,
      code: generateTotp(owner.totpSecret),
    }],
    ['/auth/refresh', {refresh_token: loggedIn.json<{refresh_token: string}>().refresh_token}],
    ['/auth/device/token', {device_code: device.device_code}],
  ] as const;
  for (const [path, payload] of attempts) {
    const response = await app.inject({method: 'POST', url: `/api/v2${path}`, payload});
    assert.equal(response.statusCode, 401, `${path}: ${response.body}`);
  }
  assert.deepEqual(repository.read((state) => state), before);
});

test('device approval cannot be reassigned to a different account', async () => {
  const app = await application();
  const first = await registerOwner(app, 'first@example.test');
  const second = await registerOwner(app, 'second@example.test');
  const started = await app.inject({method: 'POST', url: '/api/v2/auth/device/start'});
  const device = started.json<{user_code: string; device_code: string}>();
  const approve = (accessToken: string) => app.inject({
    method: 'POST', url: '/api/v2/auth/device/approve',
    headers: authenticated(accessToken), payload: {user_code: device.user_code},
  });
  assert.equal((await approve(first.accessToken)).statusCode, 200);
  assert.equal((await approve(first.accessToken)).statusCode, 200);
  assert.equal((await approve(second.accessToken)).statusCode, 409);
  const claimed = await app.inject({
    method: 'POST', url: '/api/v2/auth/device/token', payload: {device_code: device.device_code},
  });
  const who = await app.inject({
    url: '/api/v2/auth/whoami',
    headers: authenticated(claimed.json<{access_token: string}>().access_token),
  });
  assert.equal(who.json<{email: string}>().email, 'first@example.test');
});

for (const transport of ['header', 'protobuf', 'message'] as const) {
  for (const revocation of ['session', 'membership', 'account'] as const) {
  test(`${transport} live stream stops after another replica revokes its ${revocation}`, async (context) => {
    const eventBus = new MemoryEventBus();
    const persistence = new MemoryStatePersistence();
    const {app} = await applicationWithRepository(eventBus, persistence);
    const owner = await registerOwner(app);
    const created = await app.inject({
      method: 'POST', url: '/api/v2/homes', headers: authenticated(owner.accessToken, 'revoked-live-home'),
      payload: {name: 'Revoked live home'},
    });
    const home = created.json<{home: {id: string}}>().home;
    const replica = new ControlRepository(persistence);
    await replica.initialize();
    context.after(() => replica.close());
    await app.listen({host: '127.0.0.1', port: 0});
    const address = app.server.address() as AddressInfo;
    const url = `ws://127.0.0.1:${address.port}/api/v2`;
    const socket = transport === 'message'
      ? new WebSocket(`${url}/events`)
      : new WebSocket(`${url}/homes/${home.id}/events`,
        transport === 'protobuf' ? LIVE_PROTOBUF_SUBPROTOCOL : [],
        {headers: authenticated(owner.accessToken)});
    context.after(() => socket.terminate());
    const ready = transport === 'header' ? undefined : once(socket, 'message');
    await once(socket, 'open');
    if (transport === 'message') {
      socket.send(JSON.stringify({type: 'authenticate', access_token: owner.accessToken, home_id: home.id}));
    }
    await ready;
    await replica.mutate((state) => {
      if (revocation === 'session') {
        state.refreshSessions = state.refreshSessions.map((session) => ({...session, revokedAt: new Date().toISOString()}));
      } else if (revocation === 'membership') {
        state.memberships = [];
      } else {
        state.users = state.users.map((user) => ({...user, disabled: true}));
      }
    });
    const received: unknown[] = [];
    socket.on('message', (message) => received.push(message));
    const closed = once(socket, 'close', {signal: AbortSignal.timeout(2_000)});
    await eventBus.publish({
      homeId: home.id, sequence: 1, kind: 'edge.changed',
      worldRevision: 0, configRevision: 1, occurredAt: new Date().toISOString(), payload: {},
    });
    const [code] = await closed;
    assert.equal(code, 4403);
    assert.deepEqual(received, [], 'revoked sessions must receive no event payload');
  });
  }
}

test('runtime reads retain property scope and refresh authorization after remote changes', async () => {
  const persistence = new MemoryStatePersistence();
  const {app} = await applicationWithRepository(new MemoryEventBus(), persistence);
  const owner = await registerOwner(app, 'runtime-owner@example.test');
  const outsider = await registerOwner(app, 'runtime-outsider@example.test');
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'runtime-scope-home'), payload: {name: 'Runtime scope'}});
  assert.equal(created.statusCode, 201, created.body);
  const home = created.json<{home: {id: string}}>().home;
  const read = (token: string, homeId = home.id) => app.inject({
    url: `/api/v2/homes/${homeId}/runtime`, headers: authenticated(token),
  });
  const initial = await read(owner.accessToken);
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal(initial.json<{home_id: string}>().home_id, home.id);
  assert.equal((await read(outsider.accessToken)).statusCode, 403);
  assert.equal((await read(owner.accessToken, 'missing')).statusCode, 404);
  assert.equal((await read('invalid')).statusCode, 401);
  const replica = new ControlRepository(persistence);
  await replica.initialize();
  await replica.mutate((state) => {
    state.memberships = state.memberships.filter((membership) => membership.householdId !== owner.householdId);
  });
  assert.equal((await read(owner.accessToken)).statusCode, 403);
  await replica.close();
});

test('account and home projections use the current identity and role across replicas', async context => {
  const persistence = new MemoryStatePersistence();
  const eventBus = new MemoryEventBus();
  const {app} = await applicationWithRepository(eventBus, persistence);
  const owner = await registerOwner(app);
  const outsider = await registerOwner(app, 'outsider@example.test');
  const create = async (token: string, name: string) => {
    const response = await app.inject({method: 'POST', url: '/api/v2/homes',
      headers: authenticated(token, 'create-home-' + name), payload: {name}});
    assert.equal(response.statusCode, 201, response.body);
    return response.json<{home: {id: string}}>().home.id;
  };
  await create(outsider.accessToken, 'Private');
  const homeId = await create(owner.accessToken, 'Shared');
  const read = (path: string) => app.inject({url: '/api/v2/' + path, headers: authenticated(owner.accessToken)});
  const detail = 'homes/' + homeId;
  const before = (await read('auth/whoami')).json<{id: string; email: string}>();
  assert.equal(before.email, 'owner@example.test');
  assert.equal((await read(detail + '/readiness')).statusCode, 200);
  const pairing = await app.inject({method: 'POST', url: '/api/v2/' + detail + '/edge/pair',
    headers: authenticated(owner.accessToken, 'projected-role-pair'), payload: {expected_config_revision: 1}});
  assert.equal(pairing.statusCode, 201, pairing.body);
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = new WebSocket('ws://127.0.0.1:' + address.port + '/api/v2/' + detail + '/events',
    {headers: authenticated(owner.accessToken)});
  context.after(() => socket.terminate());
  const next = collectSocketMessages(socket);
  assert.deepEqual((await next()).snapshot, (await read(detail + '/runtime')).json());

  const replica = new ControlRepository(persistence);
  await replica.initialize();
  context.after(() => replica.close());
  const event = await replica.mutate(state => {
    state.users = state.users.map(user => user.id === before.id ? {...user, email: 'updated@example.test'} : user);
    state.memberships = state.memberships.map(member => member.userId === before.id
      ? {...member, role: 'viewer'} : member);
    return state.homes.find(home => home.summary.id === homeId)?.events.at(-1);
  });
  assert.deepEqual((await read('auth/whoami')).json(), {
    id: before.id, email: 'updated@example.test',
    memberships: [{household_id: owner.householdId, household_name: 'Test Household', role: 'viewer'}],
  });
  const home = (await read(detail)).json<{id: string; role: string}>();
  assert.equal(home.id, homeId);
  assert.equal(home.role, 'viewer');
  assert.deepEqual((await read('homes')).json(), {homes: [home]});
  const runtime = (await read(detail + '/runtime')).json<{home: unknown}>();
  assert.deepEqual(runtime.home, home);
  // JSON subscribers receive a fresh snapshot even on a repeated publication.
  assert.ok(event);
  await eventBus.publish(event);
  assert.deepEqual((await next()).snapshot, runtime);
  assert.equal((await read(detail + '/readiness')).statusCode, 403);
  await replica.mutate(state => {
    state.users = state.users.map(user => user.id === before.id ? {...user, disabled: true} : user);
  });
  for (const path of ['auth/whoami', 'homes', detail, detail + '/runtime', detail + '/readiness']) {
    assert.equal((await read(path)).statusCode, 401, path);
  }
});

async function liveReplayFixture() {
  const eventBus = new MemoryEventBus();
  const persistence = new MemoryStatePersistence();
  const {app, repository} = await applicationWithRepository(eventBus, persistence);
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'live-replay-home'), payload: {name: 'Live replay'}});
  assert.equal(created.statusCode, 201, created.body);
  const homeId = created.json<{home: {id: string}}>().home.id;
  const pair = async (revision: number) => {
    const response = await app.inject({method: 'POST', url: '/api/v2/homes/' + homeId + '/edge/pair',
      headers: authenticated(owner.accessToken, 'live-pair-' + revision),
      payload: {expected_config_revision: revision}});
    assert.equal(response.statusCode, 201, response.body);
  };
  for (const revision of [1, 2, 3]) await pair(revision);
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port + '/api/v2';
  const revokeAndRepublish = async (socket: WebSocket) => {
    const event = repository.read(state => state.homes[0]?.events.at(-1));
    assert.ok(event && event.sequence === 4);
    const replica = new ControlRepository(persistence);
    await replica.initialize();
    await replica.mutate(state => {
      state.refreshSessions = state.refreshSessions.map(session => ({...session, revokedAt: new Date().toISOString()}));
    });
    await replica.close();
    const closed = once(socket, 'close', {signal: AbortSignal.timeout(2_000)});
    await eventBus.publish(event);
    const [code] = await closed;
    assert.equal(code, 4403);
  };
  return {url, homeId, accessToken: owner.accessToken, pair, revokeAndRepublish};
}

test('protobuf suppresses authorized duplicates but rechecks a revoked session on duplicate delivery',
  {timeout: 10_000}, async context => {
    const {url, homeId, accessToken, pair, revokeAndRepublish} = await liveReplayFixture();
    const socket = new WebSocket(url + '/homes/' + homeId + '/events?after_sequence=3',
      LIVE_PROTOBUF_SUBPROTOCOL, {headers: authenticated(accessToken)});
    context.after(() => socket.terminate());
    let messages = 0;
    socket.on('message', () => { ++messages; });
    const next = async () => {
      const [raw] = await once(socket, 'message');
      assert.ok(Buffer.isBuffer(raw));
      return decodeLiveEnvelope(raw);
    };
    const ready = await next();
    assert.equal(ready.payload?.$case, 'ready');
    assert.equal(ready.sequence, 3);
    const live = next();
    await pair(3);
    await pair(4);
    const event = await live;
    assert.equal(event.payload?.$case, 'runtimeEvent');
    assert.equal(event.sequence, 4);
    await revokeAndRepublish(socket);
    assert.equal(messages, 2, 'only ready and event 4 are delivered');
  });

test('legacy events replay only the tail after the cursor, then enforce revocation on live delivery',
  {timeout: 10_000}, async context => {
    const {url, homeId, accessToken, pair, revokeAndRepublish} = await liveReplayFixture();
    const socket = new WebSocket(url + '/events');
    context.after(() => socket.terminate());
    let messages = 0;
    socket.on('message', () => { ++messages; });
    const next = collectSocketMessages(socket);
    await once(socket, 'open');
    socket.send(JSON.stringify({type: 'authenticate', home_id: homeId, access_token: accessToken, after_sequence: 1}));
    const ready = await next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.home_id, homeId);
    assert.equal(ready.latest_sequence, 3);
    for (const sequence of [2, 3, 4]) {
      if (sequence === 4) await pair(4);
      const event = await next();
      assert.equal(event.home_id, homeId);
      assert.equal(event.sequence, sequence);
      assert.equal(event.kind, 'edge.changed');
      assert.equal(event.config_revision, sequence + 1);
      assert.deepEqual(event.payload, {state: 'pairing'});
    }
    await revokeAndRepublish(socket);
    assert.equal(messages, 4, 'only ready, replayed events 2–3 and live event 4 are delivered');
  });

test('queued live events resync to a complete snapshot when persistence has advanced', async (context) => {
  const eventBus = new MemoryEventBus();
  const {app, repository} = await applicationWithRepository(eventBus);
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes', headers: authenticated(owner.accessToken, 'queued-live-home'),
    payload: {name: 'Queued live home'},
  });
  const home = created.json<{home: {id: string; config_revision: number}}>().home;
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/homes/${home.id}/events`,
    LIVE_PROTOBUF_SUBPROTOCOL, {headers: authenticated(owner.accessToken)},
  );
  context.after(() => socket.terminate());
  const envelopes: ReturnType<typeof decodeLiveEnvelope>[] = [];
  socket.on('message', (raw) => envelopes.push(decodeLiveEnvelope(raw as Buffer)));
  await once(socket, 'message', {signal: AbortSignal.timeout(2_000)});
  await repository.mutate((state) => {
    const record = state.homes[0]!;
    state.homes[0] = {...record, summary: {
      ...record.summary, eventSequence: 2, configRevision: home.config_revision + 2,
    }};
  });
  const receivedSnapshot = new Promise<void>((resolve) => {
    socket.on('message', () => {
      if (envelopes.some((envelope) => envelope.payload?.$case === 'runtimeSnapshot')) resolve();
    });
  });
  for (const sequence of [1, 2]) await eventBus.publish({
    homeId: home.id, sequence, kind: 'config.changed', worldRevision: 0,
    configRevision: home.config_revision + sequence, occurredAt: new Date().toISOString(), payload: {},
  });
  await Promise.race([
    receivedSnapshot,
    new Promise<never>((_resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('snapshot timeout')), 2_000);
      timeout.unref();
      context.after(() => clearTimeout(timeout));
    }),
  ]);
  assert.equal(envelopes.some((envelope) => envelope.payload?.$case === 'runtimeEvent'), false);
  const snapshot = envelopes.find((envelope) => envelope.payload?.$case === 'runtimeSnapshot');
  assert.equal(snapshot?.sequence, 2);
  assert.equal(snapshot?.payload?.$case, 'runtimeSnapshot');
  if (snapshot?.payload?.$case !== 'runtimeSnapshot') assert.fail('Expected complete runtime snapshot.');
  assert.equal(snapshot.payload.value.configRevision, home.config_revision + 2);
  assert.equal(envelopes.filter((envelope) => envelope.payload?.$case === 'resyncRequired').length, 1);
});

function lightCandidateAttestation(
  identity: {readonly privateKey: KeyObject},
  homeId: string,
  options: {
    readonly entityId: string;
    readonly name: string;
    readonly reportedState: 'on' | 'off' | 'unknown' | 'unavailable';
    readonly connected: boolean;
    readonly observedAt?: number;
  },
): {readonly payload: string; readonly signature: string} {
  const payload = Buffer.from(
    JSON.stringify({
      version: 1,
      home_id: homeId,
      entity_id: options.entityId,
      name: options.name,
      reported_state: options.reportedState,
      connected: options.connected,
      observed_at: options.observedAt ?? Date.now(),
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    }),
    'utf8',
  );
  return {
    payload: payload.toString('base64url'),
    signature: sign(null, payload, identity.privateKey).toString('base64url'),
  };
}

class CountingSnapshotStore extends MemorySnapshotStore {
  putCalls = 0;

  override async put(content: Uint8Array): Promise<string> {
    this.putCalls += 1;
    return super.put(content);
  }
}

test('health, TOTP enrollment, device authorization, and role-aware identity work', async () => {
  const app = await application();
  assert.equal((await app.inject({url: '/healthz'})).statusCode, 200);
  assert.equal((await app.inject({url: '/readyz'})).statusCode, 200);
  const openapi = await app.inject({url: '/api/v2/openapi.json'});
  assert.equal(openapi.statusCode, 200);
  const apiDocument = openapi.json<{
    openapi: string;
    paths: Record<
      string,
      {
        post?: {
          requestBody?: {
            content: {
              'application/json': {schema: {required: string[]}};
            };
          };
        };
      }
    >;
  }>();
  assert.equal(apiDocument.openapi, '3.1.0');
  for (const [suffix, fields] of [
    ['{light_id}/hold', ['mode', 'expected_config_revision', 'return_to_auto']],
    ['{light_id}/wall-switch', ['return_to_auto', 'expected_config_revision']],
    ['resume-all', ['expected_overrides', 'expected_config_revision']],
  ] as const) {
    assert.deepEqual(apiDocument.paths['/api/v2/homes/{home_id}/lights/' + suffix]?.post
      ?.requestBody?.content['application/json'].schema.required, fields);
  }
  assert.deepEqual(
    apiDocument.paths['/api/v2/internal/inference/authorize']?.post
      ?.requestBody?.content['application/json'].schema.required,
    ['homeId', 'cameraId', 'edgeId'],
  );

  const owner = await registerOwner(app);
  const identity = await app.inject({
    url: '/api/v2/auth/whoami',
    headers: authenticated(owner.accessToken),
  });
  assert.equal(identity.statusCode, 200, identity.body);
  assert.equal(
    identity.json<{memberships: {role: string}[]}>().memberships[0]?.role,
    'owner',
  );

  const challenged = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/login',
    payload: {
      email: 'owner@example.test',
      password: 'correct horse battery staple',
    },
  });
  assert.equal(challenged.statusCode, 200, challenged.body);
  const challengeId = challenged.json<{
    totp_challenge_id: string;
  }>().totp_challenge_id;
  assert.equal(typeof challengeId, 'string');
  const mobileTokens = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/totp',
    payload: {
      challenge_id: challengeId,
      code: generateTotp(owner.totpSecret),
    },
  });
  assert.equal(mobileTokens.statusCode, 200, mobileTokens.body);
  assert.equal(
    typeof mobileTokens.json<{access_token: unknown}>().access_token,
    'string',
  );
  const enrolledUser = app.inject({
    method: 'POST',
    url: '/api/v2/auth/login',
    payload: {
      email: 'owner@example.test',
      password: 'correct horse battery staple',
      recovery_code: owner.recoveryCode,
    },
  });
  assert.equal((await enrolledUser).statusCode, 200);

  const started = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/device/start',
  });
  const device = started.json<{
    device_code: string;
    user_code: string;
    verification_uri: string;
  }>();
  assert.doesNotMatch(device.verification_uri, /token|password/iu);
  const invalidClient = await app.inject({
    method: 'POST', url: '/api/v2/auth/device/token', payload: {device_code: device.device_code, client: 'mobile'},
  });
  assert.equal(invalidClient.statusCode, 400);
  const pending = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/device/token',
    payload: {device_code: device.device_code},
  });
  assert.equal(pending.statusCode, 428);
  assert.equal(
    pending.json<{error: {code: string}}>().error.code,
    'authorization_pending',
  );
  const approved = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/device/approve',
    headers: authenticated(owner.accessToken),
    payload: {user_code: device.user_code},
  });
  assert.equal(approved.statusCode, 200, approved.body);
  const tokens = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/device/token',
    payload: {device_code: device.device_code},
  });
  assert.equal(tokens.statusCode, 200, tokens.body);
  assert.equal(typeof tokens.json<{access_token: unknown}>().access_token, 'string');
});

test('home creation is explicit, idempotent, revisioned, and never camera-creates lights', async () => {
  const app = await application();
  const owner = await registerOwner(app);
  const prohibitedPayload = {
    name: 'Main Property',
    household_id: owner.householdId,
    initial_lights: [
      {
        entity_id: 'light.kitchen',
        display_name: 'Kitchen',
        reported_state: 'on',
      },
    ],
  };
  const prohibited = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'create-home-prohibited-lights'),
    payload: prohibitedPayload,
  });
  assert.equal(prohibited.statusCode, 400, prohibited.body);
  assert.equal(
    prohibited.json<{error: {code: string}}>().error.code,
    'initial_lights_prohibited',
  );
  const payload = {
    name: prohibitedPayload.name,
    household_id: prohibitedPayload.household_id,
  };
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'create-home-0001'),
    payload,
  });
  assert.equal(created.statusCode, 201, created.body);
  const snapshot = created.json<{
    home: {
      id: string;
      role: string;
      lifecycle: string;
      config_revision: number;
    };
    lights: {
      id: string;
      managed: boolean;
      reported_state: string;
      desired_on: boolean;
    }[];
  }>();
  assert.equal(snapshot.home.role, 'owner');
  assert.equal(snapshot.home.lifecycle, 'draft');
  assert.equal(snapshot.lights.length, 0);

  const replay = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'create-home-0001'),
    payload,
  });
  assert.equal(replay.statusCode, 201, replay.body);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.equal(replay.json<{home: {id: string}}>().home.id, snapshot.home.id);

  const conflict = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'create-home-0001'),
    payload: {...payload, name: 'Different'},
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(
    conflict.json<{error: {code: string}}>().error.code,
    'idempotency_conflict',
  );

  const cameraWithSecret = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/cameras`,
    headers: authenticated(owner.accessToken, 'camera-secret-01'),
    payload: {
      name: 'Back door',
      source_kind: 'rtsp',
      profile: 'manual',
      camera_url: 'rtsp://user:password@example.test/live',
      expected_config_revision: snapshot.home.config_revision,
    },
  });
  assert.equal(cameraWithSecret.statusCode, 400);
  assert.equal(
    cameraWithSecret.json<{error: {code: string}}>().error.code,
    'secret_not_allowed',
  );

  const unattestedLight = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights`,
    headers: authenticated(owner.accessToken, 'unattested-light-01'),
    payload: {
      entity_id: 'light.entry',
      display_name: 'Entry',
      expected_config_revision: snapshot.home.config_revision,
    },
  });
  assert.equal(unattestedLight.statusCode, 400, unattestedLight.body);
  assert.equal(
    unattestedLight.json<{error: {code: string}}>().error.code,
    'candidate_attestation_required',
  );

  const pairing = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'explicit-light-pair'),
    payload: {
      expected_config_revision: snapshot.home.config_revision,
    },
  });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const paired = pairing.json<{
    pairing_code: string;
    home: {config_revision: number};
  }>();
  const identity = generateKeyPairSync('ed25519');
  const claimed = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'explicit-light-claim'},
    payload: {
      pairing_code: paired.pairing_code,
      version: '0.9.0',
      architecture: 'linux-x64',
      ...edgeClaimProof(
        paired.pairing_code,
        '0.9.0',
        'linux-x64',
        identity,
      ),
    },
  });
  assert.equal(claimed.statusCode, 201, claimed.body);
  const selection = {
    entity_id: 'light.entry',
    display_name: 'Entry',
    candidate_attestation: lightCandidateAttestation(identity, snapshot.home.id, {
      entityId: 'light.entry', name: 'Entry', reportedState: 'on', connected: true,
    }),
    expected_config_revision: paired.home.config_revision,
  };
  const enroll = (edgeId: string, key: string) => app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights`,
    headers: authenticated(owner.accessToken, key),
    payload: {...selection, expected_edge_id: edgeId},
  });
  const staleSelection = await enroll('previous-controller', 'old-controller-selection');
  assert.equal(staleSelection.statusCode, 409, staleSelection.body);
  assert.equal(staleSelection.json<{error: {code: string}}>().error.code, 'revision_conflict');
  assert.equal((await enroll('', 'empty-controller-selection')).statusCode, 400);
  const addedLight = await enroll(claimed.json<{edge_id: string}>().edge_id, 'explicit-light-01');
  assert.equal(addedLight.statusCode, 201, addedLight.body);
  const pendingLight = addedLight.json<{
    desired_on: boolean;
    reported_state: string;
    connected: boolean;
    observed_at: string | null;
  }>();
  assert.equal(pendingLight.reported_state, 'on');
  assert.equal(pendingLight.desired_on, true);
  assert.equal(pendingLight.connected, true);
  assert.equal(typeof pendingLight.observed_at, 'string');

  const lights = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/lights`,
    headers: authenticated(owner.accessToken),
  });
  assert.equal(lights.json<{lights: unknown[]}>().lights.length, 1);
});

test('authored cloud uploads are fenced so only the active edge writes worlds', async () => {
  const snapshots = new CountingSnapshotStore();
  const app = await application(snapshots);
  const owner = await registerOwner(app, 'world-owner@example.test');
  const viewer = await registerOwner(app, 'world-viewer@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'world-home-create'),
    payload: {name: 'Snapshot Property'},
  });
  assert.equal(created.statusCode, 201, created.body);
  const homeId = created.json<{home: {id: string}}>().home.id;
  const initialSnapshotWrites = snapshots.putCalls;
  assert.equal(initialSnapshotWrites, 1);
  const content = Buffer.from('checksummed-world-v3');
  const payload = {
    content_base64: content.toString('base64'),
    expected_world_revision: 0,
  };

  const unauthenticated = await app.inject({
    method: 'PUT',
    url: `/api/v2/homes/${homeId}/world`,
    headers: {'idempotency-key': 'world-unauthenticated'},
    payload,
  });
  assert.equal(unauthenticated.statusCode, 401, unauthenticated.body);
  assert.equal(snapshots.putCalls, initialSnapshotWrites);

  const invitation = await app.inject({
    method: 'POST',
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'world-viewer-invite'),
    payload: {email: 'world-viewer@example.test', role: 'viewer'},
  });
  assert.equal(invitation.statusCode, 201, invitation.body);
  const invitationCode =
    invitation.json<{invitation_code: string}>().invitation_code;
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v2/invitations/accept',
    headers: authenticated(viewer.accessToken, 'world-viewer-accept'),
    payload: {invitation_code: invitationCode},
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  const forbidden = await app.inject({
    method: 'PUT',
    url: `/api/v2/homes/${homeId}/world`,
    headers: authenticated(viewer.accessToken, 'world-viewer-upload'),
    payload,
  });
  assert.equal(forbidden.statusCode, 403, forbidden.body);
  assert.equal(snapshots.putCalls, initialSnapshotWrites);

  const fenced = await app.inject({
    method: 'PUT',
    url: `/api/v2/homes/${homeId}/world`,
    headers: authenticated(owner.accessToken, 'world-owner-fenced'),
    payload,
  });
  assert.equal(fenced.statusCode, 409, fenced.body);
  assert.equal(
    fenced.json<{error: {code: string}}>().error.code,
    'active_edge_required',
  );
  assert.equal(snapshots.putCalls, initialSnapshotWrites);
});

test('an idempotent retry republishes a committed event after delivery failed', async () => {
  class FailingEventBus extends MemoryEventBus {
    fail = false;
    deliveries = 0;
    override async publish(event: Parameters<MemoryEventBus['publish']>[0]): Promise<void> {
      if (this.fail) throw new Error('Simulated event service outage');
      this.deliveries += 1;
      await super.publish(event);
    }
  }
  const eventBus = new FailingEventBus();
  const {app, repository} = await applicationWithRepository(eventBus);
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'event-retry-home'),
    payload: {name: 'Event retry'},
  });
  const home = created.json<{home: {id: string; config_revision: number}}>().home;
  const request = {
    method: 'POST' as const, url: `/api/v2/homes/${home.id}/lifecycle`,
    headers: authenticated(owner.accessToken, 'event-retry-lifecycle'),
    payload: {lifecycle: 'shadow', expected_config_revision: home.config_revision},
  };
  eventBus.fail = true;
  assert.equal((await app.inject(request)).statusCode, 500);
  const committed = repository.read((state) => state.homes[0]);
  assert.equal(committed?.summary.lifecycle, 'shadow');
  eventBus.fail = false;
  const replay = await app.inject(request);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.equal(eventBus.deliveries, 1);
  assert.deepEqual(repository.read((state) => state.homes[0]), committed);
});

test('a signed desktop claim checks the selected home before consuming the pairing code', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'scoped-pairing-home'),
    payload: {name: 'Scope test'},
  });
  const {home} = created.json<{home: {id: string; config_revision: number}}>();
  const response = await app.inject({
    method: 'POST', url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'scoped-pairing-code'),
    payload: {expected_config_revision: home.config_revision},
  });
  assert.equal(response.statusCode, 201);
  const code = response.json<{pairing_code: string}>().pairing_code;
  const identity = generateKeyPairSync('ed25519');
  const payload = {pairing_code: code, version: '0.9.0', architecture: 'arm64',
    public_key: identity.publicKey.export({type: 'spki', format: 'pem'}).toString()};
  const proof = (expected: string) => sign(null, Buffer.from(
    ['lumensight-edge-claim-v2', code.toUpperCase(), payload.version, payload.architecture, expected].join('\0'),
  ), identity.privateKey).toString('base64url');
  const claim = (expected: string, signature = proof(expected)) => app.inject({
    method: 'POST', url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'scoped-claim-key'},
    payload: {...payload, expected_home_id: expected, signature},
  });
  const initial = repository.read(state => state);
  const legacy = await claim('other-home', edgeClaimProof(code, payload.version, payload.architecture, identity).signature);
  assert.equal(legacy.statusCode, 401);
  const wrong = await claim('other-home');
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json<{error: {code: string}}>().error.code, 'invalid_pairing_code');
  const tampered = await claim(home.id, proof('other-home'));
  assert.equal(tampered.statusCode, 401);
  assert.equal(tampered.json<{error: {code: string}}>().error.code, 'invalid_edge_proof');
  const stripped = await app.inject({
    method: 'POST', url: '/api/v2/edges/claim', headers: {'idempotency-key': 'stripped-claim-key'},
    payload: {...payload, architecture: payload.architecture + '\0' + home.id, signature: proof(home.id)},
  });
  assert.equal(stripped.statusCode, 400);
  assert.deepEqual(repository.read(state => state), initial);
  const matched = await claim(home.id);
  assert.equal(matched.statusCode, 201);
  assert.equal(matched.json<{home_id: string}>().home_id, home.id);
  const claimed = repository.read(state => state);
  assert.equal((await claim(home.id)).statusCode, 201);
  assert.equal((await claim('other-home')).statusCode, 409);
  assert.deepEqual(repository.read(state => state), claimed);
});

test('outstanding pairing codes cannot replace a claimed edge without its local release', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'pairing-fence-home'),
    payload: {name: 'Pairing fence'},
  });
  let home = created.json<{home: {id: string; config_revision: number}}>().home;
  const claims = [];
  for (let index = 0; index < 2; index += 1) {
    const pairing = await app.inject({
      method: 'POST', url: `/api/v2/homes/${home.id}/edge/pair`,
      headers: authenticated(owner.accessToken, `pairing-fence-${index}`),
      payload: {expected_config_revision: home.config_revision},
    });
    assert.equal(pairing.statusCode, 201, pairing.body);
    const result = pairing.json<{pairing_code: string; home: typeof home}>();
    home = result.home;
    claims.push({
      method: 'POST' as const, url: '/api/v2/edges/claim',
      headers: {'idempotency-key': `claim-fence-${index}`},
      payload: {
        pairing_code: result.pairing_code, version: '0.9.0', architecture: 'linux-x64',
        ...edgeClaimProof(result.pairing_code, '0.9.0', 'linux-x64'),
      },
    });
  }
  const [firstClaim, secondClaim] = claims;
  assert.ok(firstClaim);
  assert.ok(secondClaim);
  const first = await app.inject(firstClaim);
  assert.equal(first.statusCode, 201, first.body);
  const before = repository.read((state) => state);
  const second = await app.inject(secondClaim);
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(second.json<{error: {code: string}}>().error.code, 'edge_release_required');
  assert.deepEqual(repository.read((state) => state), before);
  const replay = await app.inject(firstClaim);
  assert.equal(replay.statusCode, 201, replay.body);
  assert.deepEqual(replay.json(), first.json());
});

test('edge lease, discovery, runtime occupancy, and actual light telemetry reconcile', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'edge-home-create'),
    payload: {
      name: 'Edge Property',
    },
  });
  const snapshot = created.json<{
    home: {id: string; config_revision: number};
    lights: {id: string}[];
  }>();
  const paired = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'pair-edge-0001'),
    payload: {expected_config_revision: snapshot.home.config_revision},
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const pairing = paired.json<{
    pairing_code: string;
    home: {config_revision: number};
  }>();
  const pairingCode = pairing.pairing_code;
  const identity = generateKeyPairSync('ed25519');
  const edgeProof = edgeClaimProof(
    pairingCode,
    '0.9.0',
    'linux-arm64',
    identity,
  );
  const invalidProof = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'claim-edge-invalid-proof'},
    payload: {
      pairing_code: pairingCode,
      version: '0.9.0',
      architecture: 'linux-arm64',
      ...edgeProof,
      signature: 'A'.repeat(86),
    },
  });
  assert.equal(invalidProof.statusCode, 401, invalidProof.body);
  assert.equal(
    invalidProof.json<{error: {code: string}}>().error.code,
    'invalid_edge_proof',
  );
  const claimed = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'claim-edge-0001'},
    payload: {
      pairing_code: pairingCode,
      version: '0.9.0',
      architecture: 'linux-arm64',
      ...edgeProof,
    },
  });
  assert.equal(claimed.statusCode, 201, claimed.body);
  const edge = claimed.json<{
    edge_id: string;
    edge_credential: string;
  }>();
  await repository.mutate((state) => {
    const index = state.homes.findIndex(
      (home) => home.summary.id === snapshot.home.id,
    );
    const home = state.homes[index]!;
    state.homes[index] = {
      ...home,
      edge: {
        ...home.edge,
        state: 'online',
        leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(),
      },
    };
  });
  const expiredRuntime = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${edge.edge_id}/runtime`,
    headers: {
      authorization: `Edge ${edge.edge_credential}`,
      'idempotency-key': 'expired-edge-runtime',
    },
    payload: {},
  });
  assert.equal(expiredRuntime.statusCode, 409, expiredRuntime.body);
  assert.equal(
    expiredRuntime.json<{error: {code: string}}>().error.code,
    'edge_lease_expired',
  );
  const expiredWorldRead = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/world`,
    headers: {
      authorization: `Bearer ${edge.edge_credential}`,
      'x-lumen-edge-id': edge.edge_id,
    },
  });
  assert.equal(expiredWorldRead.statusCode, 409, expiredWorldRead.body);
  assert.equal(
    expiredWorldRead.json<{error: {code: string}}>().error.code,
    'edge_lease_expired',
  );
  const renewedLease = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${edge.edge_id}/heartbeat`,
    headers: {
      authorization: `Bearer ${edge.edge_credential}`,
      'x-lumen-edge-id': edge.edge_id,
      'idempotency-key': 'renew-expired-edge-lease',
    },
    payload: {},
  });
  assert.equal(renewedLease.statusCode, 200, renewedLease.body);
  const selectedLight = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights`,
    headers: authenticated(owner.accessToken, 'edge-light-select'),
    payload: {
      entity_id: 'light.patio',
      display_name: 'Patio',
      candidate_attestation: lightCandidateAttestation(
        identity,
        snapshot.home.id,
        {
          entityId: 'light.patio',
          name: 'Patio',
          reportedState: 'off',
          connected: true,
        },
      ),
      expected_config_revision: pairing.home.config_revision,
    },
  });
  assert.equal(selectedLight.statusCode, 201, selectedLight.body);
  const lightId = selectedLight.json<{id: string}>().id;
  const worldBytes = Buffer.from('checksummed-lumenworld-v3');
  const worldUpload = await app.inject({
    method: 'PUT',
    url:
      `/api/v2/edges/${edge.edge_id}` +
      `/homes/${snapshot.home.id}/world`,
    headers: {
      authorization: `Bearer ${edge.edge_credential}`,
      'x-lumen-edge-id': edge.edge_id,
      'idempotency-key': 'world-upload-0001',
    },
    payload: {
      content_base64: worldBytes.toString('base64'),
      expected_world_revision: 0,
    },
  });
  assert.equal(worldUpload.statusCode, 200, worldUpload.body);
  const digest = worldUpload.json<{digest: string}>().digest;
  const edgeWorld = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/world`,
    headers: {
      authorization: `Bearer ${edge.edge_credential}`,
      'x-lumen-edge-id': edge.edge_id,
    },
  });
  assert.equal(edgeWorld.statusCode, 200, edgeWorld.body);
  assert.equal(edgeWorld.headers.etag, `"${digest}"`);
  assert.deepEqual(edgeWorld.rawPayload, worldBytes);
  const legacyEdgeRead = {authorization: `Edge ${edge.edge_credential}`};
  const legacyWorld = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/world`,
    headers: legacyEdgeRead,
  });
  assert.equal(legacyWorld.statusCode, 200, legacyWorld.body);
  assert.deepEqual(legacyWorld.rawPayload, worldBytes);
  const wrongHome = await app.inject({url: '/api/v2/homes/other-property/world', headers: legacyEdgeRead});
  assert.equal(wrongHome.statusCode, 403, wrongHome.body);
  assert.equal(wrongHome.json<{error: {code: string}}>().error.code, 'wrong_home');
  const unscopedEdgeWorld = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/world`,
    headers: {authorization: `Bearer ${edge.edge_credential}`},
  });
  assert.equal(unscopedEdgeWorld.statusCode, 401);

  const reconstructedBytes = Buffer.from(
    'checksummed-lumenworld-v3-with-tsdf',
  );
  const reconstructed = await app.inject({
    method: 'PUT',
    url:
      `/api/v2/edges/${edge.edge_id}/homes/` +
      `${snapshot.home.id}/world`,
    headers: {
      authorization: `Bearer ${edge.edge_credential}`,
      'x-lumen-edge-id': edge.edge_id,
      'idempotency-key': 'edge-reconstruction-world-1',
    },
    payload: {
      content_base64: reconstructedBytes.toString('base64'),
      expected_world_revision: 1,
    },
  });
  assert.equal(reconstructed.statusCode, 200, reconstructed.body);
  assert.equal(
    reconstructed.json<{world_revision: number}>().world_revision,
    2,
  );
  const reconstructedWorld = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/world`,
    headers: authenticated(owner.accessToken),
  });
  assert.deepEqual(reconstructedWorld.rawPayload, reconstructedBytes);

  const edgeHeaders = {
    authorization: `Edge ${edge.edge_credential}`,
    'idempotency-key': 'edge-runtime-0001',
  };
  const runtime = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${edge.edge_id}/runtime`,
    headers: edgeHeaders,
    payload: {
      occupancy: [
        {
          section_id: 'backyard',
          name: 'Backyard',
          kind: 'outdoor_property',
          count: 1,
          confidence: 'confirmed',
          inferred_occupancy_enabled: true,
        },
      ],
      lights: [
        {
          id: lightId,
          reported_state: 'on',
          connected: true,
          source: 'external',
        },
      ],
    },
  });
  assert.equal(runtime.statusCode, 200, runtime.body);
  const live = runtime.json<{
    occupancy: {
      count: number;
      classification: string;
      inferred_occupancy_enabled: boolean;
    }[];
    lights: {
      reported_state: string;
      override_mode: string;
      inferred_occupancy_eligible: boolean;
    }[];
  }>();
  assert.equal(live.occupancy[0]!.count, 1);
  assert.equal(live.occupancy[0]!.classification, 'outdoor_property');
  assert.equal(live.occupancy[0]!.inferred_occupancy_enabled, true);
  assert.equal(live.lights[0]!.reported_state, 'on');
  assert.equal(live.lights[0]!.override_mode, 'external_override');
  assert.equal(live.lights[0]!.inferred_occupancy_eligible, false);

  const runtimeForMobile = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/runtime`,
    headers: authenticated(owner.accessToken),
  });
  const mobileSnapshot = runtimeForMobile.json<{
    home_id: string;
    config_revision: number;
    event_sequence: number;
    edge: {edge_id: string; online: boolean};
    lights: {light_id: string; reported: string}[];
  }>();
  assert.equal(mobileSnapshot.home_id, snapshot.home.id);
  assert.equal(mobileSnapshot.edge.edge_id, edge.edge_id);
  assert.equal(mobileSnapshot.edge.online, true);
  assert.equal(mobileSnapshot.lights[0]!.light_id, lightId);
  assert.equal(mobileSnapshot.lights[0]!.reported, 'on');

  for (const [action, method] of [['set', 'POST'], ['resume-auto', 'POST'], ['mode', 'PATCH']] as const) {
    for (const [revision, statusCode] of [[mobileSnapshot.config_revision - 1, 409], ['bad', 428]] as const) {
      const rejected = await app.inject({
        method,
        url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/${action}`,
        headers: authenticated(owner.accessToken, `guarded-${action}-${statusCode}`),
        payload: {
          ...(action === 'resume-auto' ? {} : {mode: 'forced_off'}),
          expected_config_revision: revision,
        },
      });
      assert.equal(rejected.statusCode, statusCode, rejected.body);
    }
  }
  const unchanged = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/runtime`,
    headers: authenticated(owner.accessToken),
  });
  assert.equal(unchanged.json<typeof mobileSnapshot>().event_sequence, mobileSnapshot.event_sequence);
  assert.deepEqual(unchanged.json<typeof mobileSnapshot>().lights, mobileSnapshot.lights);

  const mode = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/mode`,
    headers: authenticated(owner.accessToken, 'mobile-light-mode'),
    payload: {mode: 'forced_off', expected_config_revision: mobileSnapshot.config_revision},
  });
  assert.equal(mode.statusCode, 200, mode.body);
  assert.equal(mode.json<{override_mode: string}>().override_mode, 'forced_off');

  const classificationWithoutRevision = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classification`,
    headers: authenticated(owner.accessToken, 'mobile-light-class-no-revision'),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: true,
    },
  });
  assert.equal(
    classificationWithoutRevision.statusCode,
    428,
    classificationWithoutRevision.body,
  );
  assert.equal(
    classificationWithoutRevision.json<{error: {code: string}}>().error.code,
    'revision_required',
  );

  const staleClassification = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classification`,
    headers: authenticated(owner.accessToken, 'mobile-light-class-stale'),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: true,
      expected_config_revision: mobileSnapshot.config_revision - 1,
    },
  });
  assert.equal(staleClassification.statusCode, 409, staleClassification.body);
  assert.equal(
    staleClassification.json<{error: {code: string}}>().error.code,
    'revision_conflict',
  );

  const classified = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classification`,
    headers: authenticated(owner.accessToken, 'mobile-light-class'),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: true,
      expected_config_revision: mobileSnapshot.config_revision,
    },
  });
  assert.equal(classified.statusCode, 200, classified.body);
  assert.equal(
    classified.json<{inferred_occupancy_eligible: boolean}>()
      .inferred_occupancy_eligible,
    true,
  );

  const reconciled = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/occupancy/backyard/reconcile`,
    headers: authenticated(owner.accessToken, 'mobile-occupancy'),
    payload: {count: 0},
  });
  assert.equal(reconciled.statusCode, 202, reconciled.body);
  assert.equal(reconciled.json<{requested_count: number}>().requested_count, 0);
  assert.equal(reconciled.json<{status: string}>().status, 'queued');

  const heartbeat = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${edge.edge_id}/heartbeat`,
    headers: {
      authorization: `Edge ${edge.edge_credential}`,
      'idempotency-key': 'edge-heartbeat-01',
    },
    payload: {version: '0.9.0', architecture: 'linux-arm64'},
  });
  assert.equal(heartbeat.statusCode, 200, heartbeat.body);
  assert.equal(
    typeof heartbeat.json<{lease_expires_at: unknown}>().lease_expires_at,
    'string',
  );
});

test('edge replacement requires a signed local release and leaves one active lease', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app, 'replacement-edge@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'replacement-home-create'),
    payload: {name: 'Replacement Edge Home'},
  });
  const home = created.json<{
    home: {id: string; config_revision: number};
  }>().home;

  const pair = async (expectedConfigRevision: number, key: string) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/homes/${home.id}/edge/pair`,
      headers: authenticated(owner.accessToken, key),
      payload: {expected_config_revision: expectedConfigRevision},
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<{
      pairing_code: string;
      home: {config_revision: number};
    }>();
  };
  const claim = async (
    pairingCode: string,
    key: string,
    architecture: string,
    identity: {
      readonly publicKey: KeyObject;
      readonly privateKey: KeyObject;
    },
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/edges/claim',
      headers: {'idempotency-key': key},
      payload: {
        pairing_code: pairingCode,
        version: '0.9.0',
        architecture,
        ...edgeClaimProof(pairingCode, '0.9.0', architecture, identity),
      },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<{
      edge_id: string;
      edge_credential: string;
      home_id: string;
      lease_seconds: number;
    }>();
  };

  const firstPairing = await pair(
    home.config_revision,
    'replacement-pair-first',
  );
  const firstIdentity = generateKeyPairSync('ed25519');
  const first = await claim(
    firstPairing.pairing_code,
    'replacement-claim-first',
    'linux-x64',
    firstIdentity,
  );
  assert.equal(first.home_id, home.id);
  assert.equal(first.lease_seconds, 60);
  const firstHeartbeat = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${first.edge_id}/heartbeat`,
    headers: {
      authorization: `Edge ${first.edge_credential}`,
      'idempotency-key': 'replacement-first-heartbeat',
    },
    payload: {version: '0.9.0', architecture: 'linux-x64'},
  });
  assert.equal(firstHeartbeat.statusCode, 200, firstHeartbeat.body);

  const unsafeReplacement = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'replacement-pair-unsafe'),
    payload: {
      expected_config_revision: firstPairing.home.config_revision,
    },
  });
  assert.equal(unsafeReplacement.statusCode, 409, unsafeReplacement.body);
  assert.equal(
    unsafeReplacement.json<{error: {code: string}}>().error.code,
    'edge_release_required',
  );

  const released = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/release`,
    headers: authenticated(owner.accessToken, 'replacement-release-first'),
    payload: {
      release_attestation: edgeReleaseAttestation(
        firstIdentity,
        home.id,
        first.edge_id,
      ),
      expected_config_revision: firstPairing.home.config_revision,
    },
  });
  assert.equal(released.statusCode, 200, released.body);
  const releasedHome = released.json<{
    released: boolean;
    home: {config_revision: number};
  }>();
  assert.equal(releasedHome.released, true);

  const rejectedOldHeartbeat = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${first.edge_id}/heartbeat`,
    headers: {
      authorization: `Edge ${first.edge_credential}`,
      'idempotency-key': 'replacement-old-heartbeat',
    },
    payload: {version: '0.9.0', architecture: 'linux-x64'},
  });
  assert.equal(rejectedOldHeartbeat.statusCode, 401);
  assert.equal(
    rejectedOldHeartbeat.json<{error: {code: string}}>().error.code,
    'invalid_edge_credential',
  );

  const secondPairing = await pair(
    releasedHome.home.config_revision,
    'replacement-pair-second',
  );
  const secondIdentity = generateKeyPairSync('ed25519');
  const second = await claim(
    secondPairing.pairing_code,
    'replacement-claim-second',
    'linux-arm64',
    secondIdentity,
  );
  assert.notEqual(second.edge_id, first.edge_id);
  const acceptedNewHeartbeat = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${second.edge_id}/heartbeat`,
    headers: {
      authorization: `Edge ${second.edge_credential}`,
      'idempotency-key': 'replacement-new-heartbeat',
    },
    payload: {version: '0.9.0', architecture: 'linux-arm64'},
  });
  assert.equal(acceptedNewHeartbeat.statusCode, 200, acceptedNewHeartbeat.body);

  const state = repository.read((value) => value);
  const credentials = state.edgeCredentials.filter(
    (credential) => credential.homeId === home.id,
  );
  assert.equal(credentials.length, 2);
  assert.equal(
    credentials.filter((credential) => credential.revokedAt === null).length,
    1,
  );
  const priorCredential = credentials.find(
    (credential) => credential.edgeId === first.edge_id,
  );
  const activeCredential = credentials.find(
    (credential) => credential.edgeId === second.edge_id,
  );
  assert.ok(priorCredential);
  assert.ok(activeCredential);
  assert.equal(typeof priorCredential.revokedAt, 'string');
  assert.equal(activeCredential.revokedAt, null);
  const storedHome = state.homes.find(
    (candidate) => candidate.summary.id === home.id,
  );
  assert.equal(storedHome?.edge.id, second.edge_id);
  assert.equal(storedHome?.edge.state, 'online');
  assert.equal(
    typeof storedHome?.edge.leaseExpiresAt,
    'string',
  );
});

test('cloud inference requires worker auth, the active edge credential, and Owner consent', async () => {
  const app = await application();
  const owner = await registerOwner(app, 'inference@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'inference-home-create'),
    payload: {name: 'Inference Home'},
  });
  const initial = created.json<{
    home: {id: string; config_revision: number};
  }>().home;
  const paired = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${initial.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'inference-pair-edge'),
    payload: {expected_config_revision: initial.config_revision},
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const pairing = paired.json<{
    pairing_code: string;
    home: {config_revision: number};
  }>();
  const claimed = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'inference-claim-edge'},
    payload: {
      pairing_code: pairing.pairing_code,
      version: '0.9.0',
      architecture: 'linux-x64',
      ...edgeClaimProof(pairing.pairing_code, '0.9.0', 'linux-x64'),
    },
  });
  assert.equal(claimed.statusCode, 201, claimed.body);
  const edge = claimed.json<{
    edge_id: string;
    edge_credential: string;
  }>();
  const connected = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${initial.id}/cameras`,
    headers: authenticated(owner.accessToken, 'inference-camera-connect'),
    payload: {
      camera_id: 'camera.authored-entry',
      name: 'Entry',
      source_kind: 'rtsp',
      profile: 'manual',
      expected_config_revision: pairing.home.config_revision,
    },
  });
  assert.equal(connected.statusCode, 201, connected.body);
  const camera = connected.json<{id: string}>();
  assert.equal(camera.id, 'camera.authored-entry');
  const decision = async (
    edgeCredential: string,
    workerSecret = 'test-inference-worker-secret',
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/v2/internal/inference/authorize',
      headers: {
        authorization: `Bearer ${workerSecret}`,
        'x-lumen-edge-credential': edgeCredential,
      },
      payload: {
        home_id: initial.id,
        camera_id: camera.id,
        edge_id: edge.edge_id,
      },
    });
  const withoutConsent = await decision(edge.edge_credential);
  assert.equal(withoutConsent.statusCode, 200, withoutConsent.body);
  assert.equal(withoutConsent.json<{allowed: boolean}>().allowed, false);

  const consented = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${initial.id}/cameras/${camera.id}/cloud-inference`,
    headers: authenticated(owner.accessToken, 'inference-owner-consent'),
    payload: {
      enabled: true,
      expected_config_revision: pairing.home.config_revision + 1,
    },
  });
  assert.equal(consented.statusCode, 200, consented.body);
  const allowed = await decision(edge.edge_credential);
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.deepEqual(allowed.json(), {
    allowed: true,
    home_id: initial.id,
    camera_id: camera.id,
  });
  const wrongEdgeCredential = await decision('not-the-edge-credential');
  assert.equal(wrongEdgeCredential.statusCode, 200, wrongEdgeCredential.body);
  assert.equal(
    wrongEdgeCredential.json<{allowed: boolean}>().allowed,
    false,
  );
  const wrongWorker = await decision(edge.edge_credential, 'wrong-worker');
  assert.equal(wrongWorker.statusCode, 401, wrongWorker.body);
});

test('single-use invitations expose the invited role in home summaries', async () => {
  const app = await application();
  const owner = await registerOwner(app, 'owner2@example.test');
  const viewer = await registerOwner(app, 'viewer@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'invite-home-create'),
    payload: {name: 'Shared Home'},
  });
  const homeId = created.json<{home: {id: string}}>().home.id;
  const invitation = await app.inject({
    method: 'POST',
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'invite-viewer-01'),
    payload: {email: 'viewer@example.test', role: 'viewer'},
  });
  assert.equal(invitation.statusCode, 201, invitation.body);
  const code = invitation.json<{invitation_code: string}>().invitation_code;
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v2/invitations/accept',
    headers: authenticated(viewer.accessToken, 'accept-invite-01'),
    payload: {invitation_code: code},
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  const homes = await app.inject({
    url: '/api/v2/homes',
    headers: authenticated(viewer.accessToken),
  });
  const shared = homes
    .json<{homes: {id: string; role: string}[]}>()
    .homes.find((home) => home.id === homeId);
  assert.equal(shared?.role, 'viewer');
  const reused = await app.inject({
    method: 'POST',
    url: '/api/v2/invitations/accept',
    headers: authenticated(viewer.accessToken, 'accept-invite-02'),
    payload: {invitation_code: code},
  });
  assert.equal(reused.statusCode, 401);
});

test('Managers can edit lights but only Owners enable outdoor inferred occupancy', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app, 'lighting-owner@example.test');
  const manager = await registerOwner(app, 'lighting-manager@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'lighting-role-home'),
    payload: {
      name: 'Lighting Role Home',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const snapshot = created.json<{
    home: {id: string; config_revision: number};
    lights: {id: string}[];
  }>();
  const lightId = 'light-back-patio-fixture';
  await repository.mutate((state) => {
    const index = state.homes.findIndex(
      (home) => home.summary.id === snapshot.home.id,
    );
    const home = state.homes[index]!;
    state.homes[index] = {
      ...home,
      worldConfiguration: {
        schemaVersion: 3,
        propertyBoundaryConfirmed: true,
        sections: [{
          id: 'section-back-patio',
          coverage: 'covered',
          occupancyPolicy: 'direct_visibility_only',
          confirmed: true,
        }],
        portals: [],
        cameras: [],
        zones: [{
          id: 'zone-back-patio',
          sectionId: 'section-back-patio',
          confirmed: true,
          fixtureIds: [lightId],
        }],
        fixtures: [{
          id: lightId,
          entityBindingId: 'light.back_patio',
          location: 'outdoor_property',
          managed: true,
          zoneIds: ['zone-back-patio'],
        }],
      },
      lights: [
        {
          id: lightId,
          homeId: home.summary.id,
          displayName: 'Back Patio',
          entityId: 'light.back_patio',
          classification: 'indoor',
          zoneIds: [],
          inferredOccupancyEligible: false,
          managed: false,
          desiredOn: false,
          reportedState: 'off',
          connected: true,
          overrideMode: 'auto',
          lastReason: null,
          observedAt: new Date().toISOString(),
        },
      ],
    };
  });
  const invitation = await app.inject({
    method: 'POST',
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'lighting-manager-invite'),
    payload: {
      email: 'lighting-manager@example.test',
      role: 'manager',
    },
  });
  assert.equal(invitation.statusCode, 201, invitation.body);
  const invitationCode =
    invitation.json<{invitation_code: string}>().invitation_code;
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v2/invitations/accept',
    headers: authenticated(manager.accessToken, 'lighting-manager-accept'),
    payload: {invitation_code: invitationCode},
  });
  assert.equal(accepted.statusCode, 200, accepted.body);

  const inventedZone = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/assign`,
    headers: authenticated(manager.accessToken, 'lighting-invented-zone'),
    payload: {
      zone_ids: ['not-an-authored-zone'],
      managed: true,
      expected_config_revision: snapshot.home.config_revision,
    },
  });
  assert.equal(inventedZone.statusCode, 409, inventedZone.body);
  assert.equal(
    inventedZone.json<{error: {code: string}}>().error.code,
    'invalid_light_topology',
  );

  const assigned = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/assign`,
    headers: authenticated(manager.accessToken, 'lighting-manager-assign'),
    payload: {
      zone_ids: ['zone-back-patio'],
      managed: true,
      expected_config_revision: snapshot.home.config_revision,
    },
  });
  assert.equal(assigned.statusCode, 200, assigned.body);
  assert.deepEqual(
    assigned.json<{zone_ids: string[]}>().zone_ids,
    ['zone-back-patio'],
  );

  const classifiedWithoutInference = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classify`,
    headers: authenticated(manager.accessToken, 'lighting-manager-classify'),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: false,
      expected_config_revision: snapshot.home.config_revision + 1,
    },
  });
  assert.equal(
    classifiedWithoutInference.statusCode,
    200,
    classifiedWithoutInference.body,
  );
  assert.equal(
    classifiedWithoutInference.json<{
      classification: string;
      inferred_occupancy_eligible: boolean;
    }>().classification,
    'outdoor_property',
  );
  assert.equal(
    classifiedWithoutInference.json<{
      inferred_occupancy_eligible: boolean;
    }>().inferred_occupancy_eligible,
    false,
  );

  const manualMode = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/mode`,
    headers: authenticated(manager.accessToken, 'lighting-manager-mode'),
    payload: {mode: 'forced_on'},
  });
  assert.equal(manualMode.statusCode, 200, manualMode.body);
  assert.equal(
    manualMode.json<{override_mode: string}>().override_mode,
    'forced_on',
  );

  const deniedPost = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classify`,
    headers: authenticated(manager.accessToken, 'lighting-manager-inferred-post'),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: true,
      expected_config_revision: snapshot.home.config_revision + 2,
    },
  });
  assert.equal(deniedPost.statusCode, 403, deniedPost.body);

  const deniedMobilePatch = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classification`,
    headers: authenticated(
      manager.accessToken,
      'lighting-manager-inferred-patch',
    ),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: true,
    },
  });
  assert.equal(deniedMobilePatch.statusCode, 403, deniedMobilePatch.body);

  const afterDenials = await app.inject({
    url: `/api/v2/homes/${snapshot.home.id}/lights`,
    headers: authenticated(manager.accessToken),
  });
  assert.equal(afterDenials.statusCode, 200, afterDenials.body);
  assert.equal(
    afterDenials.json<{
      lights: {id: string; inferred_occupancy_eligible: boolean}[];
    }>().lights.find((light) => light.id === lightId)
      ?.inferred_occupancy_eligible,
    false,
  );

  const ownerEnabled = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/classify`,
    headers: authenticated(owner.accessToken, 'lighting-owner-inferred'),
    payload: {
      classification: 'outdoor_property',
      inferred_occupancy_eligible: true,
      expected_config_revision: snapshot.home.config_revision + 2,
    },
  });
  assert.equal(ownerEnabled.statusCode, 200, ownerEnabled.body);
  assert.equal(
    ownerEnabled.json<{inferred_occupancy_eligible: boolean}>()
      .inferred_occupancy_eligible,
    true,
  );
});

test('automation activation is derived from the active world and rolls back to shadow', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app, 'activation-owner@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'activation-home-create'),
    payload: {name: 'Activation Property'},
  });
  assert.equal(created.statusCode, 201, created.body);
  const home = created.json<{
    home: {id: string; config_revision: number};
  }>().home;
  const edgeCredential = 'activation-edge-credential';
  const edgeIdentity = generateKeyPairSync('ed25519');
  await repository.mutate((state) => {
    const index = state.homes.findIndex(
      (candidate) => candidate.summary.id === home.id,
    );
    const current = state.homes[index]!;
    state.homes[index] = {
      ...current,
      summary: {...current.summary, lifecycle: 'shadow', appliedLifecycle: 'shadow',
        lifecycleStatus: 'applied', appliedConfigRevision: current.summary.configRevision},
      edge: {
        id: 'edge-activation',
        homeId: home.id,
        state: 'online',
        lastSeenAt: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        version: '0.9.0',
        architecture: 'linux-x64',
      },
      cameras: [{
        id: 'camera-entry',
        homeId: home.id,
        name: 'Entry',
        state: 'online',
        sourceKind: 'onvif',
        profile: 'T',
        calibrated: true,
        eyeCalibrated: true,
        reprojectionError: 0.5,
        cloudInferenceEnabled: false,
        inferenceFps: 5,
        lastFrameAt: new Date().toISOString(),
      }],
      lights: [{
        id: 'fixture-entry',
        homeId: home.id,
        displayName: 'Entry',
        entityId: 'light.entry',
        classification: 'indoor',
        zoneIds: ['zone-entry'],
        inferredOccupancyEligible: false,
        managed: true,
        desiredOn: false,
        reportedState: 'off',
        connected: true,
        overrideMode: 'auto',
        lastReason: null,
        observedAt: new Date().toISOString(),
      }],
      worldConfiguration: {
        schemaVersion: 3,
        propertyBoundaryConfirmed: true,
        sections: [{
          id: 'blind-entry',
          coverage: 'blind',
          occupancyPolicy: 'infer_from_portals',
          confirmed: true,
        }],
        portals: [{
          id: 'property-entry',
          fromSectionId: 'blind-entry',
          toSectionId: '',
          confirmed: true,
          expectedCameraIds: [],
        }],
        cameras: [{
          id: 'camera-entry',
          sourceBindingId: 'camera-entry',
          calibration: 'calibrated',
        }],
        zones: [{
          id: 'zone-entry',
          sectionId: 'blind-entry',
          confirmed: true,
          fixtureIds: ['fixture-entry'],
        }],
        fixtures: [{
          id: 'fixture-entry',
          entityBindingId: 'light.entry',
          location: 'indoor',
          managed: true,
          zoneIds: ['zone-entry'],
        }],
      },
    };
    state.edgeCredentials.push({
      edgeId: 'edge-activation',
      homeId: home.id,
      credentialHash: createHash('sha256')
        .update(edgeCredential)
        .digest('base64url'),
      publicKey: edgeIdentity.publicKey
        .export({format: 'pem', type: 'spki'})
        .toString(),
      revokedAt: null,
      createdAt: new Date().toISOString(),
    });
  });
  const spoofedReady = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/lifecycle`,
    headers: authenticated(owner.accessToken, 'activation-spoofed-ready'),
    payload: {
      lifecycle: 'active',
      portals_confirmed: true,
      expected_config_revision: home.config_revision,
    },
  });
  assert.equal(spoofedReady.statusCode, 409, spoofedReady.body);
  assert.ok(
    spoofedReady
      .json<{error: {details: {blockers: string[]}}}>()
      .error.details.blockers.includes(
        'inferred_section_portal_coverage_incomplete',
      ),
  );

  await repository.mutate((state) => {
    const index = state.homes.findIndex(
      (candidate) => candidate.summary.id === home.id,
    );
    const current = state.homes[index]!;
    const world = current.worldConfiguration!;
    state.homes[index] = {
      ...current,
      worldConfiguration: {
        ...world,
        portals: world.portals.map((portal) => ({
          ...portal,
          expectedCameraIds: ['camera-entry'],
        })),
      },
    };
  });
  const activated = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/lifecycle`,
    headers: authenticated(owner.accessToken, 'activation-derived-ready'),
    payload: {
      lifecycle: 'active',
      portals_confirmed: false,
      expected_config_revision: home.config_revision,
    },
  });
  assert.equal(activated.statusCode, 200, activated.body);
  assert.equal(activated.json<{lifecycle: string}>().lifecycle, 'active');
  assert.equal(
    repository.read((state) =>
      state.edgeCommands.filter(
        (command) =>
          command.edgeId === 'edge-activation' &&
          command.command.action === 'lifecycle.set' &&
          command.completedAt === null,
      ).length,
    ),
    1,
  );

  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/events`,
    {
      headers: {
        authorization: `Bearer ${edgeCredential}`,
        'x-lumen-edge-id': 'edge-activation',
      },
    },
  );
  const nextMessage = collectSocketMessages(socket);
  await once(socket, 'open');
  socket.send(JSON.stringify({
    type: 'edge_hello',
    protocol_version: 2,
    edge_id: 'edge-activation',
    homes: [{
      home_id: home.id,
      event_sequence: 0,
      world_revision: 0,
      config_revision: home.config_revision,
    }],
  }));
  const edgeReady = await nextMessage().catch((error: unknown) => {
    throw new Error('Timed out before edge_ready.', {cause: error});
  });
  assert.equal(edgeReady.type, 'edge_ready');
  const activationCommand = await nextMessage().catch((error: unknown) => {
    throw new Error('Timed out before lifecycle command.', {cause: error});
  });
  assert.equal(
    (activationCommand.command as {action: string}).action,
    'lifecycle.set',
  );
  socket.send(JSON.stringify({
    type: 'command_result',
    home_id: home.id,
    idempotency_key: activationCommand.idempotency_key,
    ok: false,
    error: {
      code: 'activation_not_ready',
      message: 'Edge validation rejected activation.',
    },
  }));
  const safetySync = await nextMessage().catch((error: unknown) => {
    throw new Error('Timed out before lifecycle safety sync.', {cause: error});
  });
  assert.equal(
    (safetySync.command as {action: string}).action,
    'home.sync',
  );
  const rolledBack = await app.inject({
    url: `/api/v2/homes/${home.id}`,
    headers: authenticated(owner.accessToken),
  });
  assert.equal(rolledBack.statusCode, 200, rolledBack.body);
  assert.equal(
    rolledBack.json<{lifecycle: string}>().lifecycle,
    'shadow',
  );
  assert.equal(
    rolledBack.json<{config_revision: number}>().config_revision,
    home.config_revision + 2,
  );
  socket.close();

  const reactivated = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/lifecycle`,
    headers: authenticated(owner.accessToken, 'activation-retry-ready'),
    payload: {
      lifecycle: 'active',
      expected_config_revision: home.config_revision + 2,
    },
  });
  assert.equal(reactivated.statusCode, 200, reactivated.body);
  const shadow = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/lifecycle`,
    headers: authenticated(owner.accessToken, 'activation-shadow-rollback'),
    payload: {
      lifecycle: 'shadow',
      expected_config_revision: home.config_revision + 3,
    },
  });
  assert.equal(shadow.statusCode, 200, shadow.body);
  assert.equal(shadow.json<{lifecycle: string}>().lifecycle, 'shadow');
  const queued = repository.read((state) =>
    state.edgeCommands.filter(
      (command) =>
        command.edgeId === 'edge-activation' &&
        command.command.action === 'lifecycle.set',
    ),
  );
  assert.deepEqual(
    queued.map((command) => command.payloadDigest ?? edgeCommandPayloadDigest(command.command.payload)),
    [
      {lifecycle: 'active'},
      {lifecycle: 'active'},
      {lifecycle: 'shadow'},
    ].map(edgeCommandPayloadDigest),
  );
});

test('mobile WebSocket stream authenticates by header and sends snapshot envelopes', async () => {
  const app = await application();
  const owner = await registerOwner(app, 'events@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'events-home-create'),
    payload: {name: 'Event Home'},
  });
  const home = created.json<{
    home: {id: string; config_revision: number};
  }>().home;
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/homes/${home.id}/events?after_sequence=0`,
    {headers: {authorization: `Bearer ${owner.accessToken}`}},
  );
  await once(socket, 'open');
  const eventPromise = once(socket, 'message') as Promise<[Buffer]>;
  const pairing = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'events-pair-edge'),
    payload: {expected_config_revision: home.config_revision},
  });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const [eventRaw] = await eventPromise;
  const event = JSON.parse(eventRaw.toString()) as {
    snapshot: {home_id: string; event_sequence: number};
  };
  assert.equal(event.snapshot.home_id, home.id);
  assert.equal(event.snapshot.event_sequence, 1);
  socket.close();
});

test('mobile live stream negotiates protobuf and preserves home, revisions, and sequence', async (context) => {
  const app = await application();
  const owner = await registerOwner(app, 'protobuf-events@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'protobuf-events-home'),
    payload: {name: 'Binary Event Home'},
  });
  const home = created.json<{
    home: {
      id: string;
      config_revision: number;
      world_revision: number;
      event_sequence: number;
    };
  }>().home;
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/homes/${home.id}/events?after_sequence=0`,
    LIVE_PROTOBUF_SUBPROTOCOL,
    {headers: {authorization: `Bearer ${owner.accessToken}`}},
  );
  context.after(() => socket.terminate());
  const readyPromise = once(socket, 'message') as Promise<[Buffer, boolean]>;
  await once(socket, 'open');
  assert.equal(socket.protocol, LIVE_PROTOBUF_SUBPROTOCOL);
  const [readyRaw, readyBinary] = await readyPromise;
  assert.equal(readyBinary, true);
  assert.notEqual(readyRaw[0], '{'.charCodeAt(0));
  const ready = decodeLiveEnvelope(readyRaw);
  assert.equal(ready.homeId, home.id);
  assert.equal(ready.sequence, 0);
  assert.equal(ready.payload?.$case, 'ready');

  const eventPromise = once(socket, 'message') as Promise<[Buffer, boolean]>;
  const pairing = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'protobuf-events-edge-pair'),
    payload: {expected_config_revision: home.config_revision},
  });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const [eventRaw, eventBinary] = await eventPromise;
  assert.equal(eventBinary, true);
  const envelope = decodeLiveEnvelope(eventRaw);
  assert.equal(envelope.homeId, home.id);
  assert.equal(envelope.sequence, 1);
  assert.equal(envelope.payload?.$case, 'runtimeEvent');
  if (envelope.payload?.$case !== 'runtimeEvent') {
    assert.fail('Expected a protocol-v2 runtime event.');
  }
  const event = envelope.payload.value;
  assert.equal(event.homeId, home.id);
  assert.equal(event.sequence, 1);
  assert.equal(event.worldRevision, home.world_revision);
  assert.equal(event.configRevision, home.config_revision + 1);
  assert.equal(event.kind, 'edge.changed');
  assert.equal(event.payload?.$case, 'snapshot');
  if (event.payload?.$case !== 'snapshot') {
    assert.fail('Expected an immutable snapshot event payload.');
  }
  assert.equal(event.payload.value.homeId, home.id);
  assert.equal(event.payload.value.eventSequence, 1);
  assert.equal(event.payload.value.configRevision, home.config_revision + 1);
  socket.close();
});

test('protobuf live stream emits resync and a complete snapshot on sequence gaps', async (context) => {
  const eventBus = new MemoryEventBus();
  const app = await createControlPlane({
    config: {
      host: '127.0.0.1',
      port: 0,
      publicUrl: 'http://127.0.0.1:8787',
      signingSecret: 'test-signing-secret-with-at-least-32-bytes',
      environment: 'test',
      allowInMemoryDependencies: true,
      inferenceWorkerSecret: 'test-inference-worker-secret',
    },
    eventBus,
  });
  applications.push(app);
  const owner = await registerOwner(app, 'protobuf-gap@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'protobuf-gap-home'),
    payload: {name: 'Gap Home'},
  });
  const homeId = created.json<{home: {id: string}}>().home.id;
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/homes/${homeId}/events?after_sequence=0`,
    LIVE_PROTOBUF_SUBPROTOCOL,
    {headers: {authorization: `Bearer ${owner.accessToken}`}},
  );
  context.after(() => socket.terminate());
  const readyPromise = once(socket, 'message');
  await once(socket, 'open');
  await readyPromise;
  const gapFrames = new Promise<readonly [Buffer, boolean][]>(
    (resolve, reject) => {
      const frames: [Buffer, boolean][] = [];
      const timeout = setTimeout(
        () => reject(new Error('Timed out waiting for protobuf resync frames.')),
        2_000,
      );
      socket.on('message', (data, isBinary) => {
        frames.push([Buffer.from(data as Buffer), isBinary]);
        if (frames.length === 2) {
          clearTimeout(timeout);
          resolve(frames);
        }
      });
    },
  );
  await eventBus.publish({
    homeId,
    sequence: 2,
    worldRevision: 0,
    configRevision: 1,
    kind: 'snapshot',
    occurredAt: new Date(0).toISOString(),
    payload: {},
  });
  const frames = await gapFrames;
  const resyncFrame = frames[0];
  const snapshotFrame = frames[1];
  assert.ok(resyncFrame);
  assert.ok(snapshotFrame);
  const [resyncRaw, resyncBinary] = resyncFrame;
  const [snapshotRaw, snapshotBinary] = snapshotFrame;
  assert.equal(resyncBinary, true);
  const resync = decodeLiveEnvelope(resyncRaw);
  assert.equal(resync.payload?.$case, 'resyncRequired');
  if (resync.payload?.$case !== 'resyncRequired') {
    assert.fail('Expected a protocol-v2 resync frame.');
  }
  assert.equal(resync.payload.value.homeId, homeId);
  assert.equal(resync.payload.value.expectedSequence, 1);
  assert.equal(resync.payload.value.reason, 'event_sequence_gap');
  assert.equal(snapshotBinary, true);
  const snapshot = decodeLiveEnvelope(snapshotRaw);
  assert.equal(snapshot.payload?.$case, 'runtimeSnapshot');
  assert.equal(snapshot.sequence, 0);
  socket.close();
});

test('cloud camera discovery queues a binary edge command and persists only its sanitized result', async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app, 'discovery-owner@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'discovery-home-create'),
    payload: {name: 'Discovery Home'},
  });
  const home = created.json<{
    home: {id: string; config_revision: number};
  }>().home;
  const pairingResponse = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'discovery-edge-pair'),
    payload: {expected_config_revision: home.config_revision},
  });
  assert.equal(pairingResponse.statusCode, 201, pairingResponse.body);
  const pairing = pairingResponse.json<{
    pairing_code: string;
    home: {config_revision: number};
  }>();
  const claimResponse = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'discovery-edge-claim'},
    payload: {
      pairing_code: pairing.pairing_code,
      version: '0.9.0',
      architecture: 'linux-x64',
      ...edgeClaimProof(pairing.pairing_code, '0.9.0', 'linux-x64'),
    },
  });
  assert.equal(claimResponse.statusCode, 201, claimResponse.body);
  const edge = claimResponse.json<{
    edge_id: string;
    edge_credential: string;
  }>();
  const edgeHeaders = {
    authorization: `Edge ${edge.edge_credential}`,
    'idempotency-key': 'discovery-stale-seed',
  };
  const seeded = await app.inject({
    method: 'POST',
    url: `/api/v2/edges/${edge.edge_id}/discoveries`,
    headers: edgeHeaders,
    payload: {
      cameras: [{
        discovery_id: `onvif-${'a'.repeat(32)}`,
        name: 'Stale Camera',
        manufacturer: 'Old',
        model: 'Old',
        profiles: ['S'],
        host_hint: `device-${'a'.repeat(12)}`,
      }],
    },
  });
  assert.equal(seeded.statusCode, 200, seeded.body);

  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/events`,
    EDGE_PROTOBUF_SUBPROTOCOL,
    {
      headers: {
        authorization: `Bearer ${edge.edge_credential}`,
        'x-lumen-edge-id': edge.edge_id,
      },
    },
  );
  context.after(() => socket.terminate());
  const nextEnvelope = collectBinaryEdgeEnvelopes(socket);
  const waitForCommandCompletion = async (key: string): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const completed = repository.read((state) =>
        state.edgeCommands.some(
          (command) =>
            command.idempotencyKey === key &&
            command.completedAt !== null,
        ),
      );
      if (completed) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`Timed out waiting for edge command ${key}.`);
  };
  await once(socket, 'open');
  socket.send(EdgeEnvelope.encode({
    homeId: '',
    edgeId: edge.edge_id,
    sequence: 0,
    idempotencyKey: '',
    outboxId: 0,
    payload: {
      $case: 'hello',
      value: {
        edgeId: edge.edge_id,
        version: '0.9.0',
        challengeSignature: new Uint8Array(),
        cachedHomeIds: [home.id],
        resumeAfterSequence: 0,
        homes: [{
          homeId: home.id,
          eventSequence: 0,
          worldRevision: 0,
          configRevision: pairing.home.config_revision,
        }],
        protocolVersion: 2,
      },
    },
  }).finish(), {binary: true});
  assert.equal((await nextEnvelope()).payload?.$case, 'ready');
  const initialSync = await nextEnvelope();
  assert.equal(initialSync.payload?.$case, 'command');
  if (initialSync.payload?.$case !== 'command') {
    assert.fail('Expected initial home synchronization.');
  }
  socket.send(EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: edge.edge_id,
    sequence: 0,
    idempotencyKey: initialSync.payload.value.idempotencyKey,
    outboxId: 0,
    payload: {
      $case: 'commandResult',
      value: {
        homeId: home.id,
        idempotencyKey: initialSync.payload.value.idempotencyKey,
        ok: true,
        resultJson: Buffer.from('{"installed":true}'),
        errorCode: '',
        errorMessage: '',
        configRevision: pairing.home.config_revision,
        eventSequence: 0,
      },
    },
  }).finish(), {binary: true});
  await waitForCommandCompletion(
    initialSync.payload.value.idempotencyKey,
  );

  const requested = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/cameras/discover`,
    headers: authenticated(owner.accessToken, 'discovery-request-invalid'),
    payload: {
      expected_config_revision: pairing.home.config_revision,
    },
  });
  assert.equal(requested.statusCode, 202, requested.body);
  assert.deepEqual(
    requested.json<{cameras: unknown[]; discovery_state: string}>(),
    {
      request_id: 'discovery-request-invalid',
      cameras: [],
      discovery_state: 'requested',
    },
  );
  const invalidCommand = await nextEnvelope();
  assert.equal(invalidCommand.payload?.$case, 'command');
  if (invalidCommand.payload?.$case !== 'command') {
    assert.fail('Expected binary camera discovery command.');
  }
  assert.equal(invalidCommand.payload.value.homeId, home.id);
  assert.equal(
    invalidCommand.payload.value.expectedConfigRevision,
    pairing.home.config_revision,
  );
  assert.equal(invalidCommand.payload.value.action, 'camera.discover');
  socket.send(EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: edge.edge_id,
    sequence: 0,
    idempotencyKey: invalidCommand.payload.value.idempotencyKey,
    outboxId: 0,
    payload: {
      $case: 'commandResult',
      value: {
        homeId: home.id,
        idempotencyKey: invalidCommand.payload.value.idempotencyKey,
        ok: true,
        resultJson: Buffer.from(JSON.stringify({
          cameras: [{
            discovery_id: `onvif-${'b'.repeat(32)}`,
            name: 'Unsafe Camera',
            manufacturer: 'Example',
            model: 'Unsafe',
            profiles: ['T'],
            host_hint: `device-${'b'.repeat(12)}`,
            xaddrs: [
              'http://operator:camera-secret@192.168.1.20/onvif/device_service',
            ],
          }],
        })),
        errorCode: '',
        errorMessage: '',
        configRevision: pairing.home.config_revision,
        eventSequence: 0,
      },
    },
  }).finish(), {binary: true});
  await waitForCommandCompletion(
    invalidCommand.payload.value.idempotencyKey,
  );
  const failed = await app.inject({
    url: `/api/v2/homes/${home.id}/cameras/discover`,
    headers: authenticated(owner.accessToken),
  });
  assert.equal(failed.statusCode, 200, failed.body);
  assert.deepEqual(failed.json(), {
    cameras: [],
    discovery_state: 'failed',
  });
  assert.equal(
    JSON.stringify(repository.read((state) => state)).includes(
      'camera-secret',
    ),
    false,
  );

  const retried = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/cameras/discover`,
    headers: authenticated(owner.accessToken, 'discovery-request-valid'),
    payload: {
      expected_config_revision: pairing.home.config_revision,
    },
  });
  assert.equal(retried.statusCode, 202, retried.body);
  assert.deepEqual(
    retried.json<{cameras: unknown[]}>().cameras,
    [],
  );
  const validCommand = await nextEnvelope();
  assert.equal(validCommand.payload?.$case, 'command');
  if (validCommand.payload?.$case !== 'command') {
    assert.fail('Expected retried binary camera discovery command.');
  }
  socket.send(EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: edge.edge_id,
    sequence: 0,
    idempotencyKey: validCommand.payload.value.idempotencyKey,
    outboxId: 0,
    payload: {
      $case: 'commandResult',
      value: {
        homeId: home.id,
        idempotencyKey: validCommand.payload.value.idempotencyKey,
        ok: true,
        resultJson: Buffer.from(JSON.stringify({
          cameras: [{
            discovery_id: `onvif-${'c'.repeat(32)}`,
            name: 'Back Patio',
            manufacturer: 'Example',
            model: 'Cam 2000',
            profiles: ['T', 'S'],
            host_hint: `device-${'c'.repeat(12)}`,
          }],
        })),
        errorCode: '',
        errorMessage: '',
        configRevision: pairing.home.config_revision,
        eventSequence: 0,
      },
    },
  }).finish(), {binary: true});
  await waitForCommandCompletion(
    validCommand.payload.value.idempotencyKey,
  );
  const completed = await app.inject({
    url: `/api/v2/homes/${home.id}/cameras/discover`,
    headers: authenticated(owner.accessToken),
  });
  assert.equal(completed.statusCode, 200, completed.body);
  assert.deepEqual(completed.json(), {
    cameras: [{
      discovery_id: `onvif-${'c'.repeat(32)}`,
      name: 'Back Patio',
      manufacturer: 'Example',
      model: 'Cam 2000',
      profiles: ['T', 'S'],
      host_hint: `device-${'c'.repeat(12)}`,
    }],
    discovery_state: 'complete',
  });
  const state = repository.read((value) => value);
  const storedHome = state.homes.find(
    (candidate) => candidate.summary.id === home.id,
  );
  assert.equal(
    storedHome?.summary.configRevision,
    pairing.home.config_revision,
  );
  assert.equal(storedHome?.events.at(-1)?.kind, 'camera.changed');
  assert.equal(
    (
      storedHome?.events.at(-1)?.payload as {
        discoveryState?: string;
      }
    )?.discoveryState,
    'complete',
  );
  assert.equal(
    JSON.stringify(storedHome).includes('192.168.1.20'),
    false,
  );
  socket.close();
});

test('edge WebSocket resumes exact sequences, acknowledges outbox records, and rejects gaps', async () => {
  const app = await application();
  const owner = await registerOwner(app, 'edge-events@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'edge-events-home'),
    payload: {name: 'Edge Events Home'},
  });
  const home = created.json<{
    home: {id: string; config_revision: number};
  }>().home;
  const pairingResponse = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'edge-events-pair'),
    payload: {expected_config_revision: home.config_revision},
  });
  const pairing = pairingResponse.json<{
    pairing_code: string;
    home: {config_revision: number};
  }>();
  const identity = generateKeyPairSync('ed25519');
  const claimResponse = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'edge-events-claim'},
    payload: {
      pairing_code: pairing.pairing_code,
      version: '0.9.0',
      architecture: 'linux-arm64',
      ...edgeClaimProof(
        pairing.pairing_code,
        '0.9.0',
        'linux-arm64',
        identity,
      ),
    },
  });
  assert.equal(claimResponse.statusCode, 201, claimResponse.body);
  const edge = claimResponse.json<{
    edge_id: string;
    edge_credential: string;
  }>();

  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/events`,
    {
      headers: {
        authorization: `Bearer ${edge.edge_credential}`,
        'x-lumen-edge-id': edge.edge_id,
      },
    },
  );
  const nextMessage = collectSocketMessages(socket);
  await once(socket, 'open');
  socket.send(
    JSON.stringify({
      type: 'edge_hello',
      protocol_version: 2,
      edge_id: edge.edge_id,
      homes: [
        {
          home_id: home.id,
          event_sequence: 0,
          world_revision: 0,
          config_revision: 0,
        },
      ],
    }),
  );
  const ready = await nextMessage();
  assert.equal(ready.type, 'edge_ready');
  assert.deepEqual(ready.homes, [
    {
      home_id: home.id,
      expected_sequence: 1,
      world_revision: 0,
      config_revision: 2,
    },
  ]);
  const initialCommand = await nextMessage();
  assert.equal(initialCommand.type, 'command');
  assert.equal(
    (initialCommand.command as {action: string}).action,
    'home.sync',
  );
  assert.equal(
    (
      (initialCommand.command as {payload: {home: {id: string}}}).payload
        .home
    ).id,
    home.id,
  );
  socket.send(
    JSON.stringify({
      type: 'command_result',
      home_id: home.id,
      idempotency_key: initialCommand.idempotency_key,
      ok: true,
      result: {installed: true},
      config_revision: 2,
      event_sequence: 0,
    }),
  );

  socket.send(
    JSON.stringify({
      type: 'runtime_events',
      events: [
        {
          outbox_id: 1,
          home_id: home.id,
          event_sequence: 1,
          event_type: 'section_occupancy',
          payload: {
            section_id: 'blind-hall',
            name: 'Blind Hall',
            count: 2,
            confidence: 'confirmed',
            outdoor: false,
          },
          observed_at: '2026-07-19T12:00:00.000Z',
        },
      ],
    }),
  );
  const acknowledged = await nextMessage();
  assert.deepEqual(acknowledged, {type: 'outbox_ack', outbox_ids: [1]});
  const runtime = await app.inject({
    url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken),
  });
  const occupancy = runtime.json<{
    occupancy: {section_id: string; count: number}[];
  }>().occupancy;
  assert.deepEqual(
    occupancy.map((section) => [section.section_id, section.count]),
    [['blind-hall', 2]],
  );

  socket.send(
    JSON.stringify({
      type: 'runtime_events',
      events: [
        {
          outbox_id: 2,
          home_id: home.id,
          event_sequence: 1,
          event_type: 'section_occupancy',
          payload: {
            section_id: 'blind-hall',
            count: 999,
            confidence: 'confirmed',
          },
        },
      ],
    }),
  );
  const duplicate = await nextMessage();
  assert.deepEqual(duplicate, {type: 'outbox_ack', outbox_ids: [2]});

  socket.send(
    JSON.stringify({
      type: 'runtime_events',
      events: [
        {
          outbox_id: 3,
          home_id: home.id,
          event_sequence: 3,
          event_type: 'section_occupancy',
          payload: {
            section_id: 'blind-hall',
            count: 0,
            confidence: 'confirmed',
          },
        },
      ],
    }),
  );
  const resync = await nextMessage();
  assert.equal(resync.type, 'resync_required');
  assert.equal(resync.home_id, home.id);
  assert.equal(resync.expected_sequence, 2);
  assert.equal(resync.reason, 'event_sequence_gap');

  socket.send(
    JSON.stringify({
      type: 'runtime_snapshot',
      home_id: home.id,
      event_sequence: 7,
      world_revision: 0,
      config_revision: 2,
      snapshot: {
        cameras: [],
        lights: [],
        occupancy: [
          {
            section_id: 'blind-hall',
            name: 'Blind Hall',
            count: 1,
            confidence: 'uncertain',
            outdoor: false,
          },
        ],
      },
    }),
  );
  const snapshotAck = await nextMessage();
  assert.deepEqual(snapshotAck, {
    type: 'runtime_snapshot_ack',
    home_id: home.id,
    event_sequence: 7,
  });

  socket.send(JSON.stringify({type: 'runtime_snapshot', home_id: home.id,
    event_sequence: 8, snapshot: {zones: [{id: 'live-zone', transition: 'on'}]}}));
  assert.equal((await nextMessage()).type, 'runtime_snapshot_ack');
  const preserved = await app.inject({url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken)});
  assert.equal(preserved.json<{occupancy: unknown[]}>().occupancy.length, 1,
    'Legacy omitted inventory must retain existing occupancy');
  assert.equal(preserved.json<{zones: unknown[]}>().zones.length, 1);
  socket.send(JSON.stringify({type: 'runtime_snapshot', home_id: home.id,
    event_sequence: 9, snapshot: {occupancy: [], zones: []}}));
  assert.equal((await nextMessage()).type, 'runtime_snapshot_ack');
  const cleared = await app.inject({url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken)});
  assert.deepEqual(cleared.json<{occupancy: unknown[]}>().occupancy, []);
  assert.deepEqual(cleared.json<{zones: unknown[]}>().zones, []);
  socket.send(JSON.stringify({type: 'runtime_snapshot', home_id: home.id,
    event_sequence: 7, snapshot: {occupancy: [{section_id: 'blind-hall', count: 999}]}}));
  assert.equal((await nextMessage()).event_sequence, 9);
  const afterStale = await app.inject({url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken)});
  assert.deepEqual(afterStale.json(), cleared.json(), 'Stale snapshots do not publish or restore obsolete runtime');

  const added = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/lights`,
    headers: authenticated(owner.accessToken, 'edge-events-light'),
    payload: {
      entity_id: 'light.hall',
      display_name: 'Hall',
      candidate_attestation: lightCandidateAttestation(
        identity,
        home.id,
        {
          entityId: 'light.hall',
          name: 'Hall',
          reportedState: 'on',
          connected: true,
        },
      ),
      expected_config_revision: pairing.home.config_revision,
    },
  });
  assert.equal(added.statusCode, 201, added.body);
  const pending = added.json<{
    id: string;
    reported_state: string;
    connected: boolean;
  }>();
  assert.equal(pending.reported_state, 'on');
  assert.equal(pending.connected, true);
  const addCommand = await nextMessage();
  assert.equal(addCommand.type, 'command');
  assert.equal(
    (addCommand.command as {action: string}).action,
    'light.add',
  );
  assert.equal(
    (addCommand.command as {payload: {light_id: string}}).payload.light_id,
    pending.id,
  );
  socket.close();
});

test('edge WebSocket accepts typed protobuf runtime events and snapshots', async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app, 'edge-protobuf@example.test');
  const created = await app.inject({
    method: 'POST',
    url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'edge-protobuf-home'),
    payload: {name: 'Binary Edge Home'},
  });
  const home = created.json<{
    home: {id: string; config_revision: number};
  }>().home;
  const pairingResponse = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${home.id}/edge/pair`,
    headers: authenticated(owner.accessToken, 'edge-protobuf-pair'),
    payload: {expected_config_revision: home.config_revision},
  });
  const pairing = pairingResponse.json<{pairing_code: string}>();
  const claimResponse = await app.inject({
    method: 'POST',
    url: '/api/v2/edges/claim',
    headers: {'idempotency-key': 'edge-protobuf-claim'},
    payload: {
      pairing_code: pairing.pairing_code,
      version: '0.9.0',
      architecture: 'linux-x64',
      ...edgeClaimProof(pairing.pairing_code, '0.9.0', 'linux-x64'),
    },
  });
  assert.equal(claimResponse.statusCode, 201, claimResponse.body);
  const edge = claimResponse.json<{
    edge_id: string;
    edge_credential: string;
  }>();
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/v2/events`,
    EDGE_PROTOBUF_SUBPROTOCOL,
    {
      headers: {
        authorization: `Bearer ${edge.edge_credential}`,
        'x-lumen-edge-id': edge.edge_id,
      },
    },
  );
  context.after(() => socket.terminate());
  const nextEnvelope = collectBinaryEdgeEnvelopes(socket);
  await once(socket, 'open');
  assert.equal(socket.protocol, EDGE_PROTOBUF_SUBPROTOCOL);
  socket.send(EdgeEnvelope.encode({
    homeId: '',
    edgeId: edge.edge_id,
    sequence: 0,
    idempotencyKey: '',
    outboxId: 0,
    payload: {
      $case: 'hello',
      value: {
        edgeId: edge.edge_id,
        version: '0.9.0',
        challengeSignature: new Uint8Array(),
        cachedHomeIds: [home.id],
        resumeAfterSequence: 0,
        homes: [{
          homeId: home.id,
          eventSequence: 0,
          worldRevision: 0,
          configRevision: 2,
        }],
        protocolVersion: 2,
      },
    },
  }).finish(), {binary: true});
  const ready = await nextEnvelope();
  assert.equal(ready.payload?.$case, 'ready');
  if (ready.payload?.$case !== 'ready') {
    assert.fail('Expected binary edge ready control.');
  }
  assert.equal(ready.payload.value.homes[0]?.homeId, home.id);
  const initialCommand = await nextEnvelope();
  assert.equal(initialCommand.payload?.$case, 'command');
  if (initialCommand.payload?.$case !== 'command') {
    assert.fail('Expected binary edge command control.');
  }
  socket.send(EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: edge.edge_id,
    sequence: 0,
    idempotencyKey: initialCommand.payload.value.idempotencyKey,
    outboxId: 0,
    payload: {
      $case: 'commandResult',
      value: {
        homeId: home.id,
        idempotencyKey: initialCommand.payload.value.idempotencyKey,
        ok: true,
        resultJson: Buffer.from('{"installed":true}'),
        errorCode: '',
        errorMessage: '',
        configRevision: 2,
        eventSequence: 0,
      },
    },
  }).finish(), {binary: true});

  const occupancyEvent = EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: edge.edge_id,
    sequence: 1,
    idempotencyKey: '',
    outboxId: 71,
    payload: {
      $case: 'runtimeEvent',
      value: {
        homeId: home.id,
        sequence: 1,
        worldRevision: 0,
        configRevision: 2,
        emittedAtUnixMs: 123_456,
        kind: 'section_occupancy',
        payload: {
          $case: 'occupancy',
          value: {
            homeId: home.id,
            sectionId: 'blind-office',
            name: 'Blind Office',
            count: 3,
            confidence:
              SectionOccupancyConfidence
                .SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED,
            lastEvidenceMonotonicMs: 44_000,
            outdoorExpiryMonotonicMs: 0,
            classification:
              SectionClassification.SECTION_CLASSIFICATION_INDOOR,
            inferredOccupancyEnabled: true,
          },
        },
      },
    },
  }).finish();
  socket.send(occupancyEvent, {binary: true});
  const acknowledged = await nextEnvelope();
  assert.equal(acknowledged.payload?.$case, 'outboxAck');
  if (acknowledged.payload?.$case !== 'outboxAck') {
    assert.fail('Expected binary edge outbox acknowledgement.');
  }
  assert.deepEqual(acknowledged.payload.value.outboxIds, [71]);
  const runtime = await app.inject({
    url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken),
  });
  assert.deepEqual(
    runtime.json<{
      occupancy: {section_id: string; count: number}[];
    }>().occupancy.map((value) => [value.section_id, value.count]),
    [['blind-office', 3]],
  );

  await repository.mutate((state) => {
    state.homes = state.homes.map((value) => value.summary.id !== home.id ? value : {
      ...value,
      occupancy: value.occupancy.flatMap((section) => [
        {...section, inferredOccupancyEnabled: true},
        {...section, sectionId: 'removed-section'},
      ]),
      zones: ['zone-office', 'removed-zone'].map((id) => ({id, homeId: home.id,
        name: 'Authored Office', sectionId: 'blind-office', transition: 'off', active: false, reasons: []})),
    });
  });
  const snapshot = EdgeEnvelope.encode({
    homeId: home.id,
    edgeId: edge.edge_id,
    sequence: 7,
    idempotencyKey: '',
    outboxId: 0,
    payload: {
      $case: 'runtimeSnapshot',
      value: {
        homeId: home.id,
        worldRevision: 5,
        configRevision: 2,
        eventSequence: 7,
        lifecycle: HomeLifecycle.HOME_LIFECYCLE_SHADOW,
        edge: undefined,
        cameras: [],
        occupancyCorrections: [{correctionId: 'untrusted-edge-result', sectionId: 'blind-office',
          requestedCount: 1, worldRevision: 5, status: 'applied'}],
        occupancy: [{
          homeId: home.id,
          sectionId: 'blind-office',
          name: 'Blind Office',
          count: 1,
          confidence:
            SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN,
          lastEvidenceMonotonicMs: 45_000,
          outdoorExpiryMonotonicMs: 0,
          classification: SectionClassification.SECTION_CLASSIFICATION_INDOOR,
          inferredOccupancyEnabled: true,
        }],
        zones: [{
          homeId: home.id,
          zoneId: 'zone-office',
          transition:
            ZoneTransitionState.ZONE_TRANSITION_STATE_PENDING_OFF,
          activationReasons: ['blind_occupancy'],
        }],
        lights: [],
      },
    },
  }).finish();
  socket.send(snapshot, {binary: true});
  const snapshotAck = await nextEnvelope();
  assert.equal(snapshotAck.payload?.$case, 'runtimeSnapshotAck');
  if (snapshotAck.payload?.$case !== 'runtimeSnapshotAck') {
    assert.fail('Expected binary runtime snapshot acknowledgement.');
  }
  assert.equal(snapshotAck.payload.value.homeId, home.id);
  assert.equal(snapshotAck.payload.value.eventSequence, 7);
  const snapshotRuntime = await app.inject({
    url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken),
  });
  assert.doesNotMatch(snapshotRuntime.body, /untrusted-edge-result/);
  assert.deepEqual(
    snapshotRuntime.json<{
      zones: {
        id: string;
        transition: string;
        reasons: string[];
      }[];
    }>().zones,
    [{
      id: 'zone-office',
      home_id: home.id,
      name: 'Authored Office',
      section_id: 'blind-office',
      transition: 'pending_off',
      active: true,
      reasons: ['blind_occupancy'],
    }],
  );
  assert.deepEqual(snapshotRuntime.json<{occupancy: {section_id: string; inferred_occupancy_enabled: boolean}[]}>()
    .occupancy.map((section) => [section.section_id, section.inferred_occupancy_enabled]),
    [['blind-office', true]], 'Replacement removes absent rows while retaining matching authored metadata');
  const emptySnapshot = EdgeEnvelope.decode(snapshot);
  assert.equal(emptySnapshot.payload?.$case, 'runtimeSnapshot');
  if (emptySnapshot.payload?.$case !== 'runtimeSnapshot') assert.fail('Expected snapshot fixture');
  emptySnapshot.sequence = 8;
  emptySnapshot.payload.value.eventSequence = 8;
  emptySnapshot.payload.value.occupancy = [];
  emptySnapshot.payload.value.zones = [];
  socket.send(EdgeEnvelope.encode(emptySnapshot).finish(), {binary: true});
  assert.equal((await nextEnvelope()).payload?.$case, 'runtimeSnapshotAck');
  const emptyRuntime = await app.inject({url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken)});
  assert.deepEqual(emptyRuntime.json<{occupancy: unknown[]}>().occupancy, []);
  assert.deepEqual(emptyRuntime.json<{zones: unknown[]}>().zones, []);
  socket.send(snapshot, {binary: true});
  const staleAck = await nextEnvelope();
  if (staleAck.payload?.$case !== 'runtimeSnapshotAck') assert.fail('Expected stale snapshot acknowledgement');
  assert.equal(staleAck.payload.value.eventSequence, 8);
  const afterStale = await app.inject({url: `/api/v2/homes/${home.id}/runtime`,
    headers: authenticated(owner.accessToken)});
  assert.deepEqual(afterStale.json(), emptyRuntime.json());
  socket.close();
});

test('idempotent responses enforce current home and household authority', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'replay-auth-home'), payload: {name: 'Home'}});
  assert.equal(created.statusCode, 201, created.body);
  const homeId = created.json<{home: {id: string}}>().home.id;
  const pairRequest = {method: 'POST' as const, url: `/api/v2/homes/${homeId}/edge/pair`,
    headers: authenticated(owner.accessToken, 'replay-auth-pair'), payload: {expected_config_revision: 1}};
  const invitationRequest = {method: 'POST' as const,
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'replay-auth-invite'),
    payload: {email: 'guest@example.test', role: 'viewer'}};
  for (const request of [pairRequest, invitationRequest]) {
    const first = await app.inject(request);
    assert.equal(first.statusCode, 201, first.body);
    const replay = await app.inject(request);
    assert.equal(replay.statusCode, 201, replay.body);
    assert.deepEqual(replay.json(), first.json());
  }
  await repository.mutate((state) => {
    state.memberships = state.memberships.map((membership) => ({...membership, role: 'viewer'}));
  });
  for (const request of [pairRequest, invitationRequest]) {
    const replay = await app.inject(request);
    assert.equal(replay.statusCode, 403, replay.body);
  }
  await repository.mutate((state) => { state.memberships = []; });
  const replay = await app.inject(pairRequest);
  assert.equal(replay.statusCode, 403, replay.body);
});

for (const transport of ['header', 'protobuf', 'message'] as const) {
  test(`${transport} live stream overload closes for reconnect instead of retaining unlimited events`, async (context) => {
    const eventBus = new MemoryEventBus();
    const {app, repository} = await applicationWithRepository(eventBus);
    const owner = await registerOwner(app);
    const created = await app.inject({
      method: 'POST', url: '/api/v2/homes',
      headers: authenticated(owner.accessToken, 'backlog-home'), payload: {name: 'Backlog home'},
    });
    const home = created.json<{home: {id: string}}>().home;
    await app.listen({host: '127.0.0.1', port: 0});
    const address = app.server.address() as AddressInfo;
    const base = `ws://127.0.0.1:${address.port}/api/v2`;
    const socket = transport === 'message'
      ? new WebSocket(`${base}/events`)
      : new WebSocket(`${base}/homes/${home.id}/events`,
        transport === 'protobuf' ? LIVE_PROTOBUF_SUBPROTOCOL : [],
        {headers: authenticated(owner.accessToken)});
    context.after(() => socket.terminate());
    const ready = transport === 'header' ? undefined : once(socket, 'message');
    await once(socket, 'open');
    if (transport === 'message') socket.send(JSON.stringify({
      type: 'authenticate', access_token: owner.accessToken, home_id: home.id,
    }));
    await ready;
    const gate = Promise.withResolvers<void>();
    context.after(() => gate.resolve());
    context.mock.method(repository, 'refresh', () => gate.promise);
    const closed = once(socket, 'close', {signal: AbortSignal.timeout(2_000)});
    for (let sequence = 1; sequence <= 65; sequence += 1) {
      await eventBus.publish({
        homeId: home.id, sequence, kind: 'config.changed', worldRevision: 0,
        configRevision: sequence, occurredAt: new Date().toISOString(), payload: {},
      });
    }
    const [code] = await closed;
    assert.equal(code, 1013);
    gate.resolve();
  });
}

for (const completed of [false, true]) {
test(`edge command key collisions reject the whole second mutation (completed=${completed})`, async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'collision-home'), payload: {name: 'Home'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  await repository.mutate((state) => {
    state.homes = state.homes.map((home) => ({...home,
      edge: {...home.edge, id: 'collision-edge'}}));
  });
  const firstRequest = {method: 'POST' as const,
    url: `/api/v2/homes/${homeId}/lifecycle`,
    headers: authenticated(owner.accessToken, 'shared-command-key'),
    payload: {lifecycle: 'shadow', expected_config_revision: 1}};
  const first = await app.inject(firstRequest);
  assert.equal(first.statusCode, 200, first.body);
  if (completed) await repository.mutate((state) => {
    state.edgeCommands = state.edgeCommands.map((command) => ({...command,
      completedAt: new Date().toISOString(), result: {ok: true}}));
  });
  const before = repository.read((state) => state);
  const second = await app.inject({method: 'POST',
    url: `/api/v2/homes/${homeId}/cameras/discover`,
    headers: authenticated(owner.accessToken, 'shared-command-key'),
    payload: {expected_config_revision: 2}});
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(second.json<{error: {code: string}}>().error.code, 'idempotency_conflict');
  assert.deepEqual(repository.read((state) => state), before);
  const replay = await app.inject(firstRequest);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  const retried = await app.inject({method: 'POST',
    url: `/api/v2/homes/${homeId}/cameras/discover`,
    headers: authenticated(owner.accessToken, 'fresh-command-key'),
    payload: {expected_config_revision: 2}});
  assert.equal(retried.statusCode, 202, retried.body);
  assert.deepEqual(repository.read((state) => state.edgeCommands.map((command) => command.command.action)),
    ['lifecycle.set', 'camera.discover']);
});
}

test('edge zone telemetry keeps Pending On inactive and Pending Off active', async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'zone-demand-home'), payload: {name: 'Zone demand'},
  });
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'zone-demand-edge';
  const credential = 'zone-demand-test-credential';
  await repository.mutate((state) => {
    const home = state.homes.find((value) => value.summary.id === homeId);
    assert.ok(home);
    state.homes = state.homes.map((value) => value === home
      ? {...home, edge: {...home.edge, id: edgeId, state: 'online',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString()}}
      : value);
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential),
      publicKey: '', revokedAt: null, createdAt: new Date().toISOString()});
  });
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v2/events`, {
    headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`},
  });
  context.after(() => socket.terminate());
  const nextMessage = collectSocketMessages(socket);
  await once(socket, 'open');
  socket.send(JSON.stringify({type: 'edge_hello', edge_id: edgeId, protocol_version: 2, homes: []}));
  assert.equal((await nextMessage()).type, 'edge_ready');
  const cases = [
    ['off', false], ['turning_on', false], ['on', true], ['pending_off', true],
  ] as const;
  for (const [index, [transition, active]] of cases.entries()) {
    socket.send(JSON.stringify({type: 'runtime_events', events: [{
      outbox_id: index + 1, home_id: homeId, event_sequence: index + 1,
      event_type: 'zone_runtime', payload: {
        zone_id: 'hall-zone', transition, reasons: ['direct_visibility'],
      },
    }]}));
    assert.equal((await nextMessage()).type, 'outbox_ack');
    const response = await app.inject({url: `/api/v2/homes/${homeId}/runtime`,
      headers: authenticated(owner.accessToken)});
    const zone = response.json<{zones: {transition: string; active: boolean}[]}>().zones[0];
    assert.ok(zone);
    assert.equal(zone.transition, transition);
    assert.equal(zone.active, active, transition);
  }
});

test('world upload checks edge and home authority before decoding snapshot content', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'world-auth-first'), payload: {name: 'Home'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'world-auth-edge';
  const credential = 'world-auth-test-credential';
  await repository.mutate((state) => {
    state.homes = state.homes.map((home) => ({...home, edge: {...home.edge,
      id: edgeId, state: 'online', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString()}}));
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential),
      publicKey: '', revokedAt: null, createdAt: new Date().toISOString()});
  });
  const invalid = {content_base64: '', expected_world_revision: 0};
  const unauthorized = await app.inject({method: 'PUT',
    url: `/api/v2/edges/${edgeId}/homes/${homeId}/world`, payload: invalid});
  assert.equal(unauthorized.statusCode, 401, unauthorized.body);
  const wrongHome = await app.inject({method: 'PUT',
    url: `/api/v2/edges/${edgeId}/homes/another-home/world`,
    headers: {authorization: `Edge ${credential}`, 'idempotency-key': 'world-auth-key'}, payload: invalid});
  assert.equal(wrongHome.statusCode, 403, wrongHome.body);
  const validScope = await app.inject({method: 'PUT',
    url: `/api/v2/edges/${edgeId}/homes/${homeId}/world`,
    headers: {authorization: `Edge ${credential}`, 'idempotency-key': 'world-auth-key'}, payload: invalid});
  assert.equal(validScope.statusCode, 400, validScope.body);
  assert.equal(repository.read((state) => state.homes[0]?.summary.worldRevision), 0);
});

class PausedSnapshotStore extends MemorySnapshotStore {
  putCalls = 0;
  pause: {entered: () => void; wait: Promise<void>} | undefined;
  override async put(content: Uint8Array): Promise<string> {
    this.putCalls += 1;
    const pause = this.pause;
    if (pause) {
      pause.entered();
      await pause.wait;
    }
    return super.put(content);
  }
}

function pauseSnapshot(store: PausedSnapshotStore) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  store.pause = {entered: () => entered.resolve(), wait: release.promise};
  return {entered: entered.promise, release};
}

test('snapshot preparation permits unrelated reads and writes and home replay skips storage', {timeout: 5_000}, async () => {
  const snapshots = new PausedSnapshotStore();
  const {app, repository} = await applicationWithRepository(undefined, undefined, snapshots);
  const owner = await registerOwner(app);
  const pause = pauseSnapshot(snapshots);
  const options = {method: 'POST' as const, url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'prepared-home'), payload: {name: 'Prepared'}};
  const creating = app.inject(options).then(response => response);
  await pause.entered;
  try {
    const read = await app.inject({url: '/api/v2/auth/whoami', headers: authenticated(owner.accessToken)});
    assert.equal(read.statusCode, 200);
    await repository.mutate(state => state.audit.push({id: 'unrelated', actorId: 'test', householdId: null,
      homeId: null, action: 'probe', occurredAt: '', metadata: {}}));
    assert.equal(repository.read(state => state.homes.length), 0);
  } finally { pause.release.resolve(); }
  const created = await creating;
  assert.equal(created.statusCode, 201, created.body);
  const replay = await app.inject(options);
  assert.equal(replay.statusCode, 201, replay.body);
  assert.deepEqual(replay.json(), created.json());
  assert.equal(snapshots.putCalls, 1);
  const conflict = await app.inject({...options, payload: {name: 'Different'}});
  assert.equal(conflict.statusCode, 409);
  assert.equal(snapshots.putCalls, 1);
});

test('home snapshot preparation rechecks membership and leaves failures unpublished', {timeout: 5_000}, async () => {
  const snapshots = new PausedSnapshotStore();
  const {app, repository} = await applicationWithRepository(undefined, undefined, snapshots);
  const owner = await registerOwner(app);
  const pause = pauseSnapshot(snapshots);
  const creating = app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'revoked-home'), payload: {name: 'Revoked'}}).then(response => response);
  await pause.entered;
  await repository.mutate(state => { state.memberships = []; });
  pause.release.resolve();
  assert.equal((await creating).statusCode, 403);
  assert.equal(repository.read(state => state.homes.length), 0);
  assert.equal(repository.read(state => state.idempotency.length), 0);
});

test('failed home upload does not publish state and a retry can complete', {timeout: 5_000}, async () => {
  const snapshots = new PausedSnapshotStore();
  const {app, repository} = await applicationWithRepository(undefined, undefined, snapshots);
  const owner = await registerOwner(app);
  const pause = pauseSnapshot(snapshots);
  const options = {method: 'POST' as const, url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'failed-home-upload'), payload: {name: 'Retry'}};
  const creating = app.inject(options).then(response => response);
  await pause.entered;
  pause.release.reject(new Error('Injected storage failure'));
  assert.equal((await creating).statusCode, 500);
  assert.equal(repository.read(state => state.homes.length), 0);
  assert.equal(repository.read(state => state.idempotency.length), 0);
  snapshots.pause = undefined;
  assert.equal((await app.inject(options)).statusCode, 201);
});

test('world preparation rechecks lease and revisions and successful replay avoids another upload', {timeout: 5_000}, async () => {
  const snapshots = new PausedSnapshotStore();
  const {app, repository} = await applicationWithRepository(undefined, undefined, snapshots);
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'world-prepare-home'), payload: {name: 'World'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'world-prepare-edge';
  const credential = 'world-prepare-credential';
  const setLease = async (expiresAt: string) => repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, edge: {...home.edge, id: edgeId,
      state: 'online', leaseExpiresAt: expiresAt}}));
    if (state.edgeCredentials.length === 0) state.edgeCredentials.push({edgeId, homeId,
      credentialHash: sha256(credential), publicKey: '', revokedAt: null, createdAt: ''});
  });
  await setLease(new Date(Date.now() + 60_000).toISOString());
  const options = {method: 'PUT' as const, url: `/api/v2/edges/${edgeId}/homes/${homeId}/world`,
    headers: {authorization: `Edge ${credential}`, 'idempotency-key': 'prepared-world'},
    payload: {content_base64: Buffer.from('legacy recovery bundle').toString('base64'), expected_world_revision: 0}};
  const expiredPause = pauseSnapshot(snapshots);
  const expired = app.inject(options).then(response => response);
  await expiredPause.entered;
  await setLease('2000-01-01T00:00:00Z');
  expiredPause.release.resolve();
  assert.equal((await expired).json<{error: {code: string}}>().error.code, 'edge_lease_expired');
  await setLease(new Date(Date.now() + 60_000).toISOString());
  const revisionPause = pauseSnapshot(snapshots);
  const conflicted = app.inject(options).then(response => response);
  await revisionPause.entered;
  await repository.mutate(state => { state.homes = state.homes.map(home => ({...home,
    summary: {...home.summary, worldRevision: 1}})); });
  revisionPause.release.resolve();
  assert.equal((await conflicted).json<{error: {code: string}}>().error.code, 'revision_conflict');
  snapshots.pause = undefined;
  const valid = {...options, payload: {...options.payload, expected_world_revision: 1}};
  const committed = await app.inject(valid);
  assert.equal(committed.statusCode, 200, committed.body);
  const calls = snapshots.putCalls;
  const replay = await app.inject(valid);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), committed.json());
  assert.equal(snapshots.putCalls, calls);
  const invalid = await app.inject({...valid, payload: {...valid.payload, content_base64: '!!!'}});
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json<{error: {code: string}}>().error.code, 'invalid_snapshot');
  const changed = await app.inject({...valid, payload: {...valid.payload,
    content_base64: Buffer.from('different recovery bundle').toString('base64')}});
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json<{error: {code: string}}>().error.code, 'idempotency_conflict');
  await setLease('2000-01-01T00:00:00Z');
  const denied = await app.inject(valid);
  assert.equal(denied.json<{error: {code: string}}>().error.code, 'edge_lease_expired');
  assert.equal(snapshots.putCalls, calls);
  assert.equal(repository.read(state => state.homes[0]?.summary.worldRevision), 2);
});

test('concurrent prepared home requests retain one receipt and one home', {timeout: 5_000}, async () => {
  const snapshots = new PausedSnapshotStore();
  const {app, repository} = await applicationWithRepository(undefined, undefined, snapshots);
  const owner = await registerOwner(app);
  const pause = pauseSnapshot(snapshots);
  const options = {method: 'POST' as const, url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'concurrent-prepared-home'), payload: {name: 'Concurrent'}};
  const first = app.inject(options).then(response => response);
  await pause.entered;
  const secondEntered = Promise.withResolvers<void>();
  snapshots.pause = {entered: () => secondEntered.resolve(), wait: pause.release.promise};
  const second = app.inject(options).then(response => response);
  await secondEntered.promise;
  pause.release.resolve();
  const responses = await Promise.all([first, second]);
  for (const response of responses) assert.equal(response.statusCode, 201, response.body);
  assert.deepEqual(responses[0]?.json(), responses[1]?.json());
  assert.equal(repository.read(state => state.homes.length), 1);
  assert.equal(repository.read(state => state.idempotency.length), 1);
});

test('occupancy requests preserve reported state while queued, failed and replayed until edge telemetry', {timeout: 10_000}, async context => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'occupancy-queue-home'), payload: {name: 'Occupancy'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'occupancy-queue-edge';
  const credential = 'occupancy-queue-credential';
  await repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home,
      edge: {...home.edge, id: edgeId, state: 'offline'},
      occupancy: [{homeId, sectionId: 'hall', name: 'Hall', kind: 'indoor', classification: 'indoor',
        count: 3, confidence: 'uncertain', inferredOccupancyEnabled: true, updatedAt: '2026-01-01T00:00:00Z'}]}));
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential), publicKey: '', revokedAt: null, createdAt: ''});
  });
  const before = repository.read(state => state.homes[0]?.occupancy);
  const options = {method: 'POST' as const, url: `/api/v2/homes/${homeId}/occupancy/hall/clear`,
    headers: authenticated(owner.accessToken, 'queued-clear'), payload: {}};
  const queued = await app.inject(options);
  assert.equal(queued.statusCode, 202, queued.body);
  const {correction_id, ...accepted} = queued.json<{correction_id: string}>();
  assert.match(correction_id, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(accepted, {home_id: homeId, section_id: 'hall', request_id: 'queued-clear', requested_count: 0, status: 'queued'});
  assert.deepEqual(repository.read(state => state.homes[0]?.occupancy), before);
  const replay = await app.inject(options);
  assert.deepEqual(replay.json(), queued.json());
  assert.equal(repository.read(state => state.edgeCommands.length), 1);
  for (const count of [-1, 0.5, 10_001, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = await app.inject({method: 'POST', url: `/api/v2/homes/${homeId}/occupancy/hall/reconcile`,
      headers: authenticated(owner.accessToken, `invalid-count-${count}`), payload: {count}});
    assert.equal(invalid.statusCode, 400, invalid.body);
  }
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v2/events`,
    {headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`}});
  context.after(() => socket.terminate());
  const next = collectSocketMessages(socket);
  await once(socket, 'open');
  socket.send(JSON.stringify({type: 'edge_hello', edge_id: edgeId, protocol_version: 2, homes: []}));
  assert.equal((await next()).type, 'edge_ready');
  assert.equal((await next()).idempotency_key, 'queued-clear');
  socket.send(JSON.stringify({type: 'command_result', home_id: homeId, idempotency_key: 'queued-clear', ok: false,
    error: {code: 'core_unavailable'}}));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (repository.read(state => state.edgeCommands[0]?.completedAt) !== null) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.notEqual(repository.read(state => state.edgeCommands[0]?.completedAt), null);
  assert.deepEqual(repository.read(state => state.homes[0]?.occupancy), before);
  const requested = await app.inject({method: 'POST', url: `/api/v2/homes/${homeId}/occupancy/hall/reconcile`,
    headers: authenticated(owner.accessToken, 'queued-count'), payload: {count: 10_000}});
  assert.equal(requested.statusCode, 202);
  assert.deepEqual(repository.read(state => state.homes[0]?.occupancy), before);
  const observed = await app.inject({method: 'POST', url: `/api/v2/edges/${edgeId}/runtime`,
    headers: {authorization: `Edge ${credential}`, 'idempotency-key': 'actual-count'},
    payload: {occupancy: [{section_id: 'hall', count: 0, kind: 'indoor', confidence: 'confirmed'}]}});
  assert.equal(observed.statusCode, 200, observed.body);
  assert.equal(repository.read(state => state.homes[0]?.occupancy[0]?.count), 0);
});

test('unpaired occupancy reconciliation cannot claim a queued command', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'unpaired-occupancy-home'), payload: {name: 'Unpaired'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  await repository.mutate(state => { state.homes = state.homes.map(home => ({...home,
    occupancy: [{homeId, sectionId: 'hall', name: 'Hall', kind: 'indoor', classification: 'indoor',
      count: 3, confidence: 'uncertain', inferredOccupancyEnabled: true, updatedAt: ''}]})); });
  const response = await app.inject({method: 'POST', url: `/api/v2/homes/${homeId}/occupancy/hall/clear`,
    headers: authenticated(owner.accessToken, 'unpaired-occupancy-clear'), payload: {}});
  assert.equal(response.statusCode, 409);
  assert.equal(repository.read(state => state.edgeCommands.length), 0);
  assert.equal(repository.read(state => state.homes[0]?.occupancy[0]?.count), 3);
});

test('edge snapshot sequence reset is negotiated once and stale snapshots cannot rewind later telemetry', {timeout: 10_000}, async context => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'reset-home'), payload: {name: 'Reset'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'reset-edge';
  const credential = 'reset-credential';
  await repository.mutate(state => {
    state.homes = state.homes.map(home => ({...home, edge: {...home.edge, id: edgeId, state: 'offline'}}));
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential), publicKey: '', revokedAt: null, createdAt: ''});
    state.edgeSequences.push({edgeId, homeId, lastSequence: 100});
  });
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const connect = async (reportedSequence: number) => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v2/events`,
      {headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`}});
    context.after(() => socket.terminate());
    const next = collectSocketMessages(socket);
    await once(socket, 'open');
    socket.send(JSON.stringify({type: 'edge_hello', edge_id: edgeId, protocol_version: 2,
      homes: [{home_id: homeId, event_sequence: reportedSequence}]}));
    assert.equal((await next()).type, 'edge_ready');
    return {socket, next};
  };
  const {socket, next} = await connect(2);
  assert.equal((await next()).reason, 'edge_sequence_reset');
  const snapshot = (eventSequence: number, count: number, scopedHome = homeId) => socket.send(JSON.stringify({
    type: 'runtime_snapshot', home_id: scopedHome, event_sequence: eventSequence,
    snapshot: {occupancy: [{section_id: 'quiet-hall', name: 'Quiet Hall', count, confidence: 'confirmed'}]},
  }));
  snapshot(2, 99, 'wrong-home');
  assert.equal((await next()).type, 'edge_error');
  snapshot(-1, 99);
  assert.equal((await next()).code, 'invalid_snapshot');
  snapshot(1, 99);
  assert.equal((await next()).event_sequence, 100, 'Snapshot predating hello does not consume reset permission');
  snapshot(2, 3);
  assert.equal((await next()).event_sequence, 2, 'Explicit reset recovers a replaced local database');
  const runtimeEvent = (sequence: number, count: number) => socket.send(JSON.stringify({type: 'runtime_events', events: [{
    outbox_id: sequence, home_id: homeId, event_sequence: sequence, event_type: 'section_occupancy',
    payload: {section_id: 'quiet-hall', count, confidence: 'confirmed'},
  }]}));
  runtimeEvent(3, 4);
  assert.equal((await next()).type, 'outbox_ack');
  snapshot(2, 99);
  assert.equal((await next()).event_sequence, 3);
  assert.equal(repository.read(state => state.homes[0]?.occupancy[0]?.count), 4);
  runtimeEvent(2, 99);
  assert.equal((await next()).type, 'outbox_ack');
  assert.equal(repository.read(state => state.homes[0]?.occupancy[0]?.count), 4);
  // A large retained-event gap recovers quiet state from the full inventory.
  runtimeEvent(5000, 99);
  assert.equal((await next()).reason, 'event_sequence_gap');
  snapshot(5000, 5);
  assert.equal((await next()).event_sequence, 5000);
  runtimeEvent(5001, 6);
  assert.equal((await next()).type, 'outbox_ack');
  assert.equal(repository.read(state => state.homes[0]?.occupancy[0]?.count), 6);
  const replacement = await connect(1);
  assert.equal((await replacement.next()).reason, 'edge_sequence_reset');
  // Another accepted update invalidates the handshake's reset baseline.
  replacement.socket.send(JSON.stringify({type: 'runtime_events', events: [{outbox_id: 5002,
    home_id: homeId, event_sequence: 5002, event_type: 'section_occupancy',
    payload: {section_id: 'quiet-hall', count: 7, confidence: 'confirmed'}}]}));
  assert.equal((await replacement.next()).type, 'outbox_ack');
  replacement.socket.send(JSON.stringify({type: 'runtime_snapshot', home_id: homeId,
    event_sequence: 1, snapshot: {occupancy: []}}));
  assert.equal((await replacement.next()).event_sequence, 5002);
  assert.equal(repository.read(state => state.homes[0]?.occupancy[0]?.count), 7);
});

test('credential catalog lookups preserve rotation, revocation and single-use device codes', async () => {
  const {app, repository} = await applicationWithRepository();
  await registerOwner(app);
  const refreshToken = 'catalog-refresh';
  const deviceCode = 'catalog-device';
  await repository.mutate(state => {
    const session = state.refreshSessions[0];
    assert.ok(session);
    state.refreshSessions = Array.from({length: 128}, (_, index) => ({...session,
      id: `decoy-${index}`, refreshHash: sha256(`decoy-${index}`)}));
    state.refreshSessions.push({...session, refreshHash: sha256(refreshToken)});
    state.deviceAuthorizations = Array.from({length: 128}, (_, index) => ({
      deviceCodeHash: sha256(`decoy-${index}`), userCode: `decoy-${index}`,
      userId: session.userId, expiresAt: session.expiresAt, consumedAt: null}));
    state.deviceAuthorizations.push({deviceCodeHash: sha256(deviceCode), userCode: 'TARGET',
      userId: session.userId, expiresAt: session.expiresAt, consumedAt: null});
  });
  const refresh = (token: string) => app.inject({method: 'POST', url: '/api/v2/auth/refresh',
    payload: {refresh_token: token}});
  assert.equal((await refresh('x'.repeat(512 * 1024))).statusCode, 401);
  const rotated = await refresh(refreshToken);
  assert.equal(rotated.statusCode, 200, rotated.body);
  assert.equal((await refresh(refreshToken)).statusCode, 401);
  const newToken = rotated.json<{refresh_token: string}>().refresh_token;
  await repository.mutate(state => {
    state.refreshSessions = state.refreshSessions.map(session => session.refreshHash === sha256(newToken)
      ? {...session, revokedAt: new Date().toISOString()} : session);
  });
  assert.equal((await refresh(newToken)).statusCode, 401);
  const exchange = (code: string) => app.inject({method: 'POST', url: '/api/v2/auth/device/token',
    payload: {device_code: code}});
  assert.equal((await exchange('wrong')).statusCode, 400);
  assert.equal((await exchange(deviceCode)).statusCode, 200);
  assert.equal((await exchange(deviceCode)).statusCode, 400);
});

test('calibration results preserve camera connection health and frame observation time', async (context) => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'calibration-truth-home'), payload: {name: 'Calibration'}});
  const homeId = created.json<{home: {id: string}}>().home.id;
  const edgeId = 'calibration-truth-edge';
  const credential = 'calibration-truth-credential';
  const lastFrameAt = '2026-09-01T00:00:00.000Z';
  await repository.mutate((state) => {
    state.homes = state.homes.map(home => ({...home, edge: {...home.edge, id: edgeId},
      cameras: (['offline', 'auth_error', 'online'] as const).map((status, index) => ({
        id: `camera-${index}`, homeId, name: status, state: status, sourceKind: 'rtsp' as const,
        profile: 'manual' as const, calibrated: false, reprojectionError: null, cloudInferenceEnabled: false,
        inferenceFps: 5, lastFrameAt: index === 1 ? null : lastFrameAt,
      }))}));
    state.edgeCredentials.push({edgeId, homeId, credentialHash: sha256(credential),
      publicKey: '', revokedAt: null, createdAt: ''});
  });
  await app.listen({host: '127.0.0.1', port: 0});
  const address = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v2/events`,
    {headers: {'x-lumen-edge-id': edgeId, authorization: `Edge ${credential}`}});
  context.after(() => socket.terminate());
  const next = collectSocketMessages(socket);
  await once(socket, 'open');
  socket.send(JSON.stringify({type: 'edge_hello', edge_id: edgeId, protocol_version: 2, homes: []}));
  assert.equal((await next()).type, 'edge_ready');
  socket.send(JSON.stringify({type: 'runtime_events', events: [0, 1, 2].map(index => ({
    home_id: homeId, outbox_id: index + 1, event_sequence: index + 1,
    event_type: 'camera_calibrated', payload: {camera_id: `camera-${index}`, reprojection_error_pixels: 0.25},
  }))}));
  assert.equal((await next()).type, 'outbox_ack');
  const cameras = repository.read(state => state.homes[0]?.cameras);
  assert.deepEqual(cameras?.map(camera => camera.state), ['offline', 'auth_error', 'online']);
  assert.deepEqual(cameras?.map(camera => camera.lastFrameAt), [lastFrameAt, null, lastFrameAt]);
  assert.equal(cameras?.every(camera => camera.calibrated && camera.reprojectionError === 0.25), true);
  const observedAt = Date.parse('2026-09-21T12:00:00.000Z');
  socket.send(JSON.stringify({type: 'runtime_events', events: [{
    home_id: homeId, outbox_id: 4, event_sequence: 4, event_type: 'camera_state',
    payload: {id: 'camera-0', state: 'online', observed_at: observedAt},
  }]}));
  assert.equal((await next()).type, 'outbox_ack');
  const observed = repository.read(state => state.homes[0]?.cameras[0]);
  assert.equal(observed?.state, 'online');
  assert.equal(observed?.lastHealthAt, new Date(observedAt).toISOString());
  assert.equal(observed?.lastFrameAt, lastFrameAt, 'A later health report is not a frame.');

  const request = () => app.inject({method: 'POST',
    url: `/api/v2/homes/${homeId}/cameras/camera-1/calibrate`,
    headers: authenticated(owner.accessToken, 'calibration-truth-request'),
    payload: {expected_config_revision: 1, floor_y: 0, forward_world: [0, 0, 1],
      correspondences: [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => ({
        image_x: x, image_y: y, world_x: x, world_z: y,
      }))},
  });
  const pending = await request();
  assert.equal(pending.statusCode, 202, pending.body);
  assert.equal(pending.json<{state: string}>().state, 'auth_error');
  assert.equal(pending.json<{last_frame_at: string | null}>().last_frame_at, null);
  const replay = await request();
  assert.equal(replay.statusCode, 202, replay.body);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), pending.json());
});

class CountedReplayPersistence extends MemoryStatePersistence {
  saves = 0;
  override async save(...args: Parameters<MemoryStatePersistence['save']>): Promise<number> {
    this.saves += 1;
    return super.save(...args);
  }
}

test('ordinary retries preserve sealed responses without writing and remain actor scoped', async () => {
  const persistence = new CountedReplayPersistence();
  const {app, repository} = await applicationWithRepository(undefined, persistence);
  const owner = await registerOwner(app);
  const request = {method: 'POST' as const,
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'read-only-invitation'),
    payload: {email: 'guest@example.test', role: 'viewer'}};
  const original = await app.inject(request);
  assert.equal(original.statusCode, 201, original.body);
  const before = await persistence.load();
  const saves = persistence.saves;
  for (let i = 0; i < 3; i += 1) {
    const replay = await app.inject(request);
    assert.equal(replay.statusCode, 201, replay.body);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.deepEqual(replay.json(), original.json());
  }
  assert.equal(persistence.saves, saves);
  assert.deepEqual(await persistence.load(), before);
  assert.ok(repository.read(state => state.idempotency.some(receipt =>
    typeof receipt.response === 'object' && receipt.response !== null &&
    'sealedResponseV1' in receipt.response)));
  const conflict = await app.inject({...request, payload: {...request.payload, role: 'manager'}});
  assert.equal(conflict.statusCode, 409);
  assert.equal(persistence.saves, saves);
  const other = await registerOwner(app, 'other-replay@example.test');
  const denied = await app.inject({...request, headers: authenticated(other.accessToken, 'read-only-invitation')});
  assert.equal(denied.statusCode, 403, denied.body);
  const own = await app.inject({...request,
    url: `/api/v2/households/${other.householdId}/invitations`,
    headers: authenticated(other.accessToken, 'read-only-invitation')});
  assert.equal(own.statusCode, 201, own.body);
  assert.notDeepEqual(own.json(), original.json());
});

for (const change of ['disabled', 'expired', 'revoked', 'membership'] as const) {
  test(`ordinary replay refresh rejects ${change} authority committed by another repository`, async () => {
    const persistence = new CountedReplayPersistence();
    const {app} = await applicationWithRepository(undefined, persistence);
    const owner = await registerOwner(app);
    const request = {method: 'POST' as const,
      url: `/api/v2/households/${owner.householdId}/invitations`,
      headers: authenticated(owner.accessToken, 'cross-replica-replay'),
      payload: {email: 'guest@example.test', role: 'viewer'}};
    assert.equal((await app.inject(request)).statusCode, 201);
    const peer = new ControlRepository(persistence);
    await peer.initialize();
    await peer.mutate(state => {
      if (change === 'disabled') state.users = state.users.map(user => ({...user, disabled: true}));
      if (change === 'expired') state.refreshSessions = state.refreshSessions.map(session => ({...session, expiresAt: '2000-01-01T00:00:00Z'}));
      if (change === 'revoked') state.refreshSessions = state.refreshSessions.map(session => ({...session, revokedAt: new Date().toISOString()}));
      if (change === 'membership') state.memberships = [];
    });
    const saves = persistence.saves;
    const replay = await app.inject(request);
    assert.equal(replay.statusCode, change === 'membership' ? 403 : 401, replay.body);
    assert.equal(persistence.saves, saves);
  });
}

test('ordinary replay waits for an already queued local revocation', {timeout: 5_000}, async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const request = {method: 'POST' as const,
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'queued-revocation-replay'),
    payload: {email: 'guest@example.test', role: 'viewer'}};
  assert.equal((await app.inject(request)).statusCode, 201);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const revoking = repository.mutate(async state => {
    entered.resolve();
    await release.promise;
    state.memberships = [];
  });
  await entered.promise;
  const replay = app.inject(request).then(response => response);
  release.resolve();
  await revoking;
  assert.equal((await replay).statusCode, 403);
});

test('concurrent ordinary requests commit once and publication retries reuse the committed event', async () => {
  const persistence = new CountedReplayPersistence();
  const eventBus = new MemoryEventBus();
  const {app, repository} = await applicationWithRepository(eventBus, persistence);
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'retry-event-home'), payload: {name: 'Home'}});
  assert.equal(created.statusCode, 201, created.body);
  const homeId = created.json<{home: {id: string}}>().home.id;
  const request = {method: 'POST' as const, url: `/api/v2/homes/${homeId}/edge/pair`,
    headers: authenticated(owner.accessToken, 'retry-event-pair'), payload: {expected_config_revision: 1}};
  const publish = eventBus.publish.bind(eventBus);
  const events: Parameters<MemoryEventBus['publish']>[0][] = [];
  let fail = true;
  eventBus.publish = async event => {
    events.push(structuredClone(event));
    if (fail) { fail = false; throw new Error('Synthetic publication failure'); }
    await publish(event);
  };
  const first = await app.inject(request);
  assert.equal(first.statusCode, 500);
  const saves = persistence.saves;
  const replay = await app.inject(request);
  assert.equal(replay.statusCode, 201, replay.body);
  assert.equal(persistence.saves, saves);
  assert.deepEqual(events[1], events[0]);
  const invitation = {method: 'POST' as const,
    url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'concurrent-invitation'),
    payload: {email: 'guest@example.test', role: 'viewer'}};
  const responses = await Promise.all([app.inject(invitation), app.inject(invitation)]);
  assert.equal(responses[0]?.statusCode, 201);
  assert.deepEqual(responses[0]?.json(), responses[1]?.json());
  assert.equal(repository.read(state => state.invitations.filter(item => item.email === 'guest@example.test').length), 1);
  assert.equal(repository.read(state => state.idempotency.filter(item => item.key === 'concurrent-invitation').length), 1);
});

test('home detail reads enforce the same current membership and session on every endpoint', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const created = await app.inject({method: 'POST', url: '/api/v2/homes',
    headers: authenticated(owner.accessToken, 'viewer-detail-home'), payload: {name: 'Detail home'}});
  assert.equal(created.statusCode, 201, created.body);
  const homeId = created.json<{home: {id: string}}>().home.id;
  const readDetails = async (expected: number) => {
    for (const suffix of ['', '/edge', '/cameras', '/lights', '/occupancy']) {
      const response = await app.inject({method: 'GET', headers: authenticated(owner.accessToken),
        url: '/api/v2/homes/' + homeId + suffix});
      assert.equal(response.statusCode, expected, suffix + ' ' + response.body);
    }
  };
  await readDetails(200);
  await repository.mutate((state) => {
    state.memberships = state.memberships.map((membership) => ({...membership, householdId: 'other'}));
  });
  await readDetails(403);
  await repository.mutate((state) => {
    state.refreshSessions = state.refreshSessions.map((session) => ({...session, revokedAt: new Date().toISOString()}));
  });
  await readDetails(401);
});

test('a repeat household invitation reports the role the member actually retains', async () => {
  const {app, repository} = await applicationWithRepository();
  const owner = await registerOwner(app);
  const invitation = await app.inject({
    method: 'POST', url: `/api/v2/households/${owner.householdId}/invitations`,
    headers: authenticated(owner.accessToken, 'invite-existing-member'),
    payload: {email: 'owner@example.test', role: 'viewer'},
  });
  assert.equal(invitation.statusCode, 201, invitation.body);
  const accept = () => app.inject({
    method: 'POST', url: '/api/v2/invitations/accept',
    headers: authenticated(owner.accessToken, 'existing-member-accept'),
    payload: {invitation_code: invitation.json<{invitation_code: string}>().invitation_code},
  });
  const accepted = await accept();
  assert.equal(accepted.statusCode, 200, accepted.body);
  const effectiveMembership = {household_id: owner.householdId, role: 'owner'};
  assert.deepEqual(accepted.json(), effectiveMembership);
  assert.deepEqual((await accept()).json(), effectiveMembership);
  const who = await app.inject({url: '/api/v2/auth/whoami', headers: authenticated(owner.accessToken)});
  assert.equal(who.statusCode, 200, who.body);
  const {memberships} = who.json<{memberships: {role: string}[]}>();
  assert.deepEqual(memberships.map(({role}) => role), ['owner']);
  assert.deepEqual(repository.read(state =>
    state.audit.filter(entry => entry.action === 'household.invitation_accepted').map(entry => entry.metadata)),
    [{role: 'owner'}]);
});
