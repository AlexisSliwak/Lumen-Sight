import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {
  ControlPlaneError,
  HttpControlPlaneClient,
  type CameraSourceInput,
} from '../services/control-plane.js';
import {
  SessionStore,
  type SessionProtector,
} from '../services/session-store.js';

const roots: string[] = [];

class TestSessionProtector implements SessionProtector {
  readonly protection = 'windows-dpapi-current-user' as const;

  async protect(
    _reference: string,
    plaintext: string,
  ): Promise<string> {
    return Buffer.from(plaintext, 'utf8').toString('base64');
  }

  async unprotect(
    _reference: string,
    protectedPayload?: string,
  ): Promise<string> {
    if (!protectedPayload) throw new Error('missing test payload');
    return Buffer.from(protectedPayload, 'base64').toString('utf8');
  }
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, {recursive: true, force: true})),
  );
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

async function idleSession() {
  const root = await mkdtemp(join(tmpdir(), 'lumen-idle-session-'));
  roots.push(root);
  const sessions = new SessionStore(join(root, 'session.json'), new TestSessionProtector());
  const endpoint = 'https://control.example.test';
  const tokens = {accessToken: 'expired', refreshToken: 'original',
    accessTokenExpiresAt: '2020-01-01T00:00:00Z', refreshTokenExpiresAt: '2099-01-01T00:00:00Z'};
  await sessions.save({endpoint, authGeneration: 'first', tokens, selectedHomeId: 'home-1'});
  const replacement = {endpoint, authGeneration: 'second',
    tokens: {...tokens, accessToken: 'other', refreshToken: 'new', accessTokenExpiresAt: '2099-01-01T00:00:00Z'}};
  return {endpoint, sessions, replacement};
}

test('concurrent expired-token requests share one rotating refresh', async () => {
  const {endpoint, sessions} = await idleSession();
  let renewals = 0;
  let identities = 0;
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
    if (String(url).endsWith('/auth/refresh')) {
      ++renewals;
      assert.deepEqual(JSON.parse(String(init?.body)), {refresh_token: 'original'});
      return jsonResponse({access_token: 'renewed', refresh_token: 'rotated',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-02-01T00:00:00Z'});
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer renewed');
    ++identities;
    return jsonResponse({id: 'owner', email: 'owner@example.test', memberships: []});
  }});

  const users = await Promise.all([client.whoami(), client.whoami()]);
  assert.deepEqual(users.map(user => user.id), ['owner', 'owner']);
  assert.equal(renewals, 1);
  assert.equal(identities, 2);
  assert.equal((await sessions.load(endpoint)).tokens?.refreshToken, 'rotated');
});

test('remote logout cannot restore credentials or sign out a newer login, even if the device goes offline', async () => {
  for (const offline of [true, false]) {
    const {endpoint, sessions, replacement} = await idleSession();
    const requests: string[] = [];
    const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
      requests.push(String(url).split('/').at(-1) ?? '');
      if (String(url).endsWith('/auth/refresh')) {
        const local = await sessions.load(endpoint);
        assert.equal(local.tokens, undefined);
        assert.equal(local.selectedHomeId, undefined);
        assert.deepEqual(JSON.parse(String(init?.body)), {refresh_token: 'original'});
        if (offline) throw new Error('private network details');
        await sessions.save(replacement);
        return jsonResponse({access_token: 'renewed', refresh_token: 'rotated'});
      }
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer renewed');
      return jsonResponse({logged_out: true});
    }});
    if (offline) {
      await assert.rejects(client.logout(), /Local credentials were removed/);
      assert.equal((await sessions.load(endpoint)).tokens, undefined);
    } else {
      await client.logout();
      assert.deepEqual(await sessions.load(endpoint), replacement);
    }
    assert.deepEqual(requests, offline ? ['refresh'] : ['refresh', 'logout']);
  }
});

test('sign-out can revoke an idle session while a live request is already renewing it', async () => {
  const {endpoint, sessions} = await idleSession();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let renewals = 0;
  const calls: string[] = [];
  const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
    if (String(url).endsWith('/auth/refresh')) {
      if (++renewals > 1) return jsonResponse({error: {code: 'invalid_refresh_token'}}, 401);
      started.resolve();
      await release.promise;
      return jsonResponse({access_token: 'first-renewal', refresh_token: 'rotated',
        access_token_expires_at: '2099-01-01T00:00:00Z', refresh_token_expires_at: '2099-02-01T00:00:00Z'});
    }
    calls.push(String(url).split('/').at(-1) + ' ' + new Headers(init?.headers).get('authorization'));
    return jsonResponse({logged_out: true});
  }});
  const pending = assert.rejects(client.listHomes(), /signed out|session changed/i);
  await started.promise;
  const logout = client.logout();
  release.resolve();
  await Promise.all([pending, logout]);
  assert.equal(renewals, 1);
  assert.deepEqual(calls, ['logout Bearer first-renewal']);
  assert.equal((await sessions.load(endpoint)).tokens, undefined);
});

test('a rejected token rotation can use a concurrent renewal only for the same login', async () => {
  for (const sameLogin of [true, false]) {
    const {endpoint, sessions, replacement} = await idleSession();
    const calls: string[] = [];
    const client = new HttpControlPlaneClient({endpoint, sessionStore: sessions, fetchImplementation: async (url, init) => {
      if (String(url).endsWith('/auth/refresh')) {
        await sessions.save({...replacement, authGeneration: sameLogin ? 'first' : 'second'});
        return jsonResponse({error: {code: 'invalid_refresh_token'}}, 401);
      }
      calls.push(new Headers(init?.headers).get('authorization') ?? '');
      return jsonResponse({homes: []});
    }});
    if (sameLogin) assert.deepEqual(await client.listHomes(), []);
    else await assert.rejects(client.listHomes(), error => error instanceof ControlPlaneError && error.code === 'session_changed');
    assert.deepEqual(calls, sameLogin ? ['Bearer other'] : []);
  }
});

test('local edge binding is home-scoped, persisted privately, and preferred for physical operations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-local-edge-client-'));
  roots.push(root);
  const sessionPath = join(root, 'session.json');
  const sessions = new SessionStore(
    sessionPath,
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
  });
  const requests: {
    readonly url: string;
    readonly method: string;
    readonly headers: Headers;
    readonly body?: string;
  }[] = [];
  let phoneActive = true;
  const authoredCamera = {
    id: 'camera-authored-1',
    home_id: 'home-1',
    name: 'Backyard',
    state: 'offline',
    source_kind: 'rtsp',
    profile: 'manual',
    calibrated: false,
    reprojection_error: null,
    cloud_inference_enabled: true,
    inference_fps: 5,
    last_frame_at: null,
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.toString()
          : input;
    const request = {
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      ...(typeof init.body === 'string' ? {body: init.body} : {}),
    };
    requests.push(request);
    if (
      url ===
      'https://control.example.test/api/v2/homes/home-1'
    ) {
      return jsonResponse({
        id: 'home-1',
        household_id: 'household-1',
        name: 'Home',
        role: 'owner',
        lifecycle: 'shadow',
        world_revision: 1,
        config_revision: 9,
        event_sequence: 4,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    if (
      url ===
      'https://control.example.test/api/v2/homes/home-1/cameras'
    ) {
      return jsonResponse({cameras: [authoredCamera]});
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes') {
      return jsonResponse({
        homes: [
          {
            id: 'home-1',
            name: 'Home',
            lifecycle: 'shadow',
            world_revision: 1,
            config_revision: 9,
            event_sequence: 4,
          },
        ],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/discover'
    ) {
      return jsonResponse({
        cameras: [
          {
            endpoint_reference: 'urn:uuid:camera-b',
            xaddrs: ['http://192.0.2.20/onvif/device_service'],
            scopes: [
              'onvif://www.onvif.org/name/Back_Patio',
              'onvif://www.onvif.org/hardware/Cam_2000',
            ],
          },
        ],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect'
    ) {
      return jsonResponse({id: 'camera-authored-1', state: 'offline'}, 201);
    }
    if (
      url ===
        'https://edge.example.test:7341/api/v2/homes/home-1/home-assistant' &&
      request.method === 'PUT'
    ) {
      return jsonResponse({
        configured: true,
        connected: true,
        state: 'online',
        reconnect_attempt: 0,
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/lights/candidates'
    ) {
      return jsonResponse({
        lights: [
          {
            entity_id: 'light.z_last',
            name: 'Z Last',
            reported_state: 'on',
            connected: true,
            observed_at: 1_753_000_000_001,
            selection_attestation: {
              payload: 'signed-z-payload',
              signature: 'signed-z-signature',
            },
          },
          {
            entity_id: 'light.a_first',
            name: 'A First',
            reported_state: 'off',
            connected: true,
            observed_at: 1_753_000_000_000,
            selection_attestation: {
              payload: 'signed-a-payload',
              signature: 'signed-a-signature',
            },
          },
        ],
      });
    }
    if (
      url ===
        'https://control.example.test/api/v2/homes/home-1/lights' &&
      request.method === 'POST'
    ) {
      return jsonResponse(
        {
          id: 'light-a',
          home_id: 'home-1',
          display_name: 'A First',
          entity_id: 'light.a_first',
          classification: 'indoor',
          zone_ids: [],
          inferred_occupancy_eligible: false,
          managed: false,
          desired_on: false,
          reported_state: 'off',
          connected: true,
          override_mode: 'auto',
          last_reason: null,
          observed_at: '2026-07-20T00:00:00.000Z',
        },
        201,
      );
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes/home-1/mobile-sessions') {
      return jsonResponse({sessions: [{session_id: 'phone', device_fingerprint: 'a'.repeat(64),
        created_at: '2026-07-20T00:00:00.000Z', expires_at: '2026-08-19T00:00:00.000Z', active: phoneActive}]});
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes/home-1/mobile-sessions/phone') {
      phoneActive = false;
      throw new Error('The receipt was interrupted after the edge committed.');
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/mobile-pairings'
    ) {
      return jsonResponse(
        {
          pairing_id: 'pairing-1',
          pairing_code: 'ABCD-EFGH',
          expires_at: '2026-07-20T01:05:00.000Z',
          edge_fingerprint: 'f'.repeat(64),
        },
        201,
      );
    }
    if (
      url ===
        'https://edge.example.test:7341/api/v2/homes/home-1/lease/release' &&
      request.method === 'POST'
    ) {
      return jsonResponse({
        active_lease: false,
        release_attestation: {
          payload: 'edge-release-payload',
          signature: 'edge-release-signature',
        },
      });
    }
    if (
      url ===
        'https://control.example.test/api/v2/homes/home-1/edge/release' &&
      request.method === 'POST'
    ) {
      return jsonResponse({
        released: true,
        home: {
          id: 'home-1',
          household_id: 'household-1',
          name: 'Home',
          role: 'owner',
          lifecycle: 'shadow',
          world_revision: 1,
          config_revision: 10,
          event_sequence: 5,
          created_at: '2026-07-20T00:00:00.000Z',
          updated_at: '2026-07-20T00:01:00.000Z',
        },
      });
    }
    return jsonResponse({error: {code: 'not_found'}}, 404);
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  const localToken = 'local-edge-token-private-value';
  assert.deepEqual(
    await client.connectLocalEdge(
      'home-1',
      'https://edge.example.test:7341/',
      localToken,
    ),
    {
      homeId: 'home-1',
      endpoint: 'https://edge.example.test:7341',
    },
  );
  const persistedText = await readFile(sessionPath, 'utf8');
  assert.doesNotMatch(
    persistedText,
    /cloud-access-token|cloud-refresh-token|local-edge-token-private-value/u,
  );
  const persisted = await sessions.load(
    'https://control.example.test',
  );
  assert.equal(persisted.localEdges?.['home-1']?.token, localToken);
  if (process.platform !== 'win32') {
    assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);
  }

  const homeAssistantToken = 'private-home-assistant-access-token';
  assert.deepEqual(
    await client.configureHomeAssistant(
      {
        baseUrl: 'http://homeassistant.local:8123',
        accessToken: homeAssistantToken,
      },
      'home-1',
    ),
    {
      configured: true,
      connected: true,
      state: 'online',
      reconnectAttempt: 0,
    },
  );
  const homeAssistantRequest = requests.find((request) =>
    request.url.endsWith('/home-assistant'),
  );
  assert.equal(homeAssistantRequest?.method, 'PUT');
  assert.equal(
    homeAssistantRequest?.headers.get('authorization'),
    `Bearer ${localToken}`,
  );
  assert.equal(
    typeof homeAssistantRequest?.headers.get('idempotency-key'),
    'string',
  );
  assert.deepEqual(JSON.parse(homeAssistantRequest?.body ?? ''), {
    base_url: 'http://homeassistant.local:8123',
    access_token: homeAssistantToken,
  });
  assert.equal(
    requests
      .filter((request) =>
        request.url.startsWith('https://control.example.test'),
      )
      .some((request) =>
        (request.body ?? '').includes(homeAssistantToken),
      ),
    false,
  );

  const discovery = await client.discoverCameras('home-1');
  assert.equal(discovery.source, 'local_edge');
  assert.equal(discovery.edgeEndpoint, 'https://edge.example.test:7341');
  assert.deepEqual(discovery.cameras, [
    {
      discoveryId: 'urn:uuid:camera-b',
      name: 'Back Patio',
      manufacturer: 'Unknown',
      model: 'Cam 2000',
      profiles: [],
      hostHint: '192.0.2.20',
    },
  ]);
  assert.equal(
    requests.some((request) =>
      request.url.endsWith('/cameras/discover') &&
      request.url.startsWith('https://control.example.test'),
    ),
    false,
  );

  const source: CameraSourceInput = {
    sourceAddress: 'rtsp://operator:camera-secret@192.0.2.20/live',
    username: 'operator',
    password: 'camera-secret',
    profileToken: 'low',
  };
  const connected = await client.connectCamera(
    'camera-authored-1',
    source,
    'home-1',
  );
  assert.equal(connected.camera.id, 'camera-authored-1');
  assert.equal(connected.edgeState, 'offline');
  assert.equal(JSON.stringify(connected).includes('camera-secret'), false);
  const physicalRequest = requests.find((request) =>
    request.url.endsWith('/cameras/connect'),
  );
  assert.ok(physicalRequest);
  assert.equal(
    physicalRequest.url,
    'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect',
  );
  assert.equal(
    physicalRequest.headers.get('authorization'),
    `Bearer ${localToken}`,
  );
  assert.equal(physicalRequest.headers.get('if-config-revision'), '9');
  assert.equal(typeof physicalRequest.headers.get('idempotency-key'), 'string');
  assert.deepEqual(JSON.parse(physicalRequest.body ?? ''), {
    camera_id: 'camera-authored-1',
    name: 'Backyard',
    source_kind: 'rtsp',
    source_address: source.sourceAddress,
    username: 'operator',
    password: 'camera-secret',
    profile_token: 'low',
    cloud_fallback_allowed: true,
  });
  const cloudRequests = requests.filter((request) =>
    request.url.startsWith('https://control.example.test'),
  );
  assert.equal(
    cloudRequests.some((request) =>
      (request.body ?? '').includes('camera-secret'),
    ),
    false,
  );

  const candidates = await client.lightCandidates('home-1');
  assert.deepEqual(candidates, {
    lights: [
      {
        entityId: 'light.a_first',
        name: 'A First',
        reportedState: 'off',
        connected: true,
        observedAt: 1_753_000_000_000,
        selectionAttestation: {
          payload: 'signed-a-payload',
          signature: 'signed-a-signature',
        },
      },
      {
        entityId: 'light.z_last',
        name: 'Z Last',
        reportedState: 'on',
        connected: true,
        observedAt: 1_753_000_000_001,
        selectionAttestation: {
          payload: 'signed-z-payload',
          signature: 'signed-z-signature',
        },
      },
    ],
    source: 'local_edge',
    edgeEndpoint: 'https://edge.example.test:7341',
  });

  const selectedLight = await client.addLight(
    {entityId: 'light.a_first', displayName: ''},
    'home-1',
  );
  assert.equal(selectedLight.entityId, 'light.a_first');
  const selectionRequest = requests.find(
    (request) =>
      request.url.endsWith('/homes/home-1/lights') &&
      request.method === 'POST',
  );
  assert.deepEqual(JSON.parse(selectionRequest?.body ?? ''), {
    entity_id: 'light.a_first',
    display_name: 'A First',
    candidate_attestation: {
      payload: 'signed-a-payload',
      signature: 'signed-a-signature',
    },
    expected_config_revision: 9,
  });

  assert.equal((await client.phoneSessions('home-1'))[0]?.active, true);
  await client.revokePhone('home-1', 'phone');
  await client.revokePhone('home-1', 'phone');
  assert.equal(requests.filter(r => r.method === 'DELETE' && r.url.endsWith('/mobile-sessions/phone')).length, 1);
  assert.equal((await client.phoneSessions('home-1'))[0]?.active, false);

  const pairing = await client.createMobilePairing('home-1');
  assert.deepEqual(pairing, {
    homeId: 'home-1',
    endpoint: 'https://edge.example.test:7341',
    pairingId: 'pairing-1',
    pairingCode: 'ABCD-EFGH',
    expiresAt: '2026-07-20T01:05:00.000Z',
    edgeFingerprint: 'f'.repeat(64),
  });
  const pairingRequest = requests.find((request) =>
    request.url.endsWith('/mobile-pairings'),
  );
  assert.deepEqual(JSON.parse(pairingRequest?.body ?? ''), {
    advertised_endpoint: 'https://edge.example.test:7341',
  });
  for (const request of requests.filter((candidate) =>
    candidate.url.startsWith('https://edge.example.test'),
  )) {
    assert.equal(request.headers.get('authorization'), `Bearer ${localToken}`);
  }

  const releasedHome = await client.releaseEdge('home-1');
  assert.equal(releasedHome.configRevision, 10);
  const releaseRequest = requests.find((request) =>
    request.url.endsWith('/homes/home-1/edge/release'),
  );
  assert.deepEqual(JSON.parse(releaseRequest?.body ?? ''), {
    release_attestation: {
      payload: 'edge-release-payload',
      signature: 'edge-release-signature',
    },
    expected_config_revision: 9,
  });
  assert.equal(
    (await sessions.load('https://control.example.test')).localEdges?.[
      'home-1'
    ],
    undefined,
  );
});

test('camera connect waits for the edge catalog before sending its secret only locally', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-camera-authoring-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
    localEdges: {
      'home-1': {
        endpoint: 'https://edge.example.test:7341',
        token: 'local-edge-secret',
      },
    },
  });
  const requests: Array<{
    url: string;
    method: string;
    body?: string;
  }> = [];
  const camera = {
    id: 'camera.world-entry',
    home_id: 'home-1',
    name: 'Entry camera',
    state: 'connecting',
    source_kind: 'rtsp',
    profile: 'manual',
    calibrated: false,
    reprojection_error: null,
    cloud_inference_enabled: false,
    inference_fps: 5,
    last_frame_at: null,
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    const request = {
      url,
      method: init.method ?? 'GET',
      ...(typeof init.body === 'string' ? {body: init.body} : {}),
    };
    requests.push(request);
    if (url.endsWith('/api/v2/homes/home-1')) {
      return jsonResponse({
        id: 'home-1',
        household_id: 'household-1',
        name: 'Home',
        role: 'manager',
        lifecycle: 'draft',
        world_revision: 1,
        config_revision: 5,
        event_sequence: 2,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    if (url.endsWith('/api/v2/homes/home-1/cameras')) {
      if (request.method === 'POST') return jsonResponse(camera, 201);
      return jsonResponse({cameras: []});
    }
    if (url === 'https://edge.example.test:7341/api/v2/homes') {
      return jsonResponse({
        homes: [{
          id: 'home-1',
          name: 'Home',
          lifecycle: 'draft',
          world_revision: 1,
          config_revision: requests.some(r => r.method === 'POST' && r.url.endsWith('/cameras')) ? 6 : 5,
          event_sequence: 2,
        }],
      });
    }
    if (
      url ===
      'https://edge.example.test:7341/api/v2/homes/home-1/cameras/connect'
    ) {
      return jsonResponse({id: camera.id, state: 'offline'}, 201);
    }
    return jsonResponse({error: {code: 'not_found'}}, 404);
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  const connected = await client.connectCamera(
    'camera.world-entry',
    {
      sourceAddress: 'rtsps://operator:private@camera.lan/low',
      username: 'operator',
      password: 'private',
      displayName: 'Entry camera',
      profile: 'manual',
    },
    'home-1',
  );
  assert.equal(connected.camera.id, 'camera.world-entry');
  const cloudAuthor = requests.find(
    (request) =>
      request.url ===
        'https://control.example.test/api/v2/homes/home-1/cameras' &&
      request.method === 'POST',
  );
  assert.deepEqual(JSON.parse(cloudAuthor?.body ?? ''), {
    camera_id: 'camera.world-entry',
    name: 'Entry camera',
    source_kind: 'rtsp',
    profile: 'manual',
    expected_config_revision: 5,
  });
  assert.doesNotMatch(cloudAuthor?.body ?? '', /camera\.lan|private|operator/u);
  const localBind = requests.find((request) =>
    request.url.endsWith('/cameras/connect'),
  );
  assert.match(localBind?.body ?? '', /camera\.lan/u);
  assert.match(localBind?.body ?? '', /private/u);
  // An intervening edit is not approval to bind a different catalog.
  const changed = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: async (url, init) => {
      if (String(url) === 'https://edge.example.test:7341/api/v2/homes') {
        return jsonResponse({homes: [{id: 'home-1', config_revision: 7}]});
      }
      return fakeFetch(url, init);
    },
  });
  await assert.rejects(changed.connectCamera('camera.world-entry',
    {sourceAddress: 'rtsp://camera.lan', username: 'operator', password: 'private'}, 'home-1'),
    /Refresh the property/);
  assert.equal(requests.filter(r => r.url.endsWith('/cameras/connect')).length, 1);
});

test('local edge binding rejects non-HTTPS origins, wrong homes, and Viewer access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-local-edge-denials-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
  });
  let role: 'owner' | 'manager' | 'viewer' = 'owner';
  const fakeFetch = (async (
    input: string | URL | Request,
  ): Promise<Response> => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.toString()
          : input;
    if (url.startsWith('https://control.example.test')) {
      return jsonResponse({
        id: 'home-1',
        role,
        name: 'Home',
        household_id: 'household-1',
        lifecycle: 'shadow',
        world_revision: 0,
        config_revision: 1,
        event_sequence: 0,
        created_at: '2026-07-20T00:00:00.000Z',
        updated_at: '2026-07-20T00:00:00.000Z',
      });
    }
    return jsonResponse({
      homes: [
        {
          id: 'another-home',
          config_revision: 1,
        },
      ],
    });
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });
  await assert.rejects(
    client.connectLocalEdge(
      'home-1',
      'http://edge.example.test:7341',
      'valid-local-edge-token',
    ),
    /must use https/u,
  );
  await assert.rejects(
    client.connectLocalEdge(
      'home-1',
      'https://edge.example.test:7341',
      'valid-local-edge-token',
    ),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'local_edge_home_mismatch',
  );
  role = 'manager';
  await assert.rejects(
    client.createMobilePairing('home-1'),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'forbidden',
  );
  role = 'viewer';
  await assert.rejects(
    client.connectLocalEdge(
      'home-1',
      'https://edge.example.test:7341',
      'valid-local-edge-token',
    ),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'forbidden',
  );
});

test('Owner lifecycle and camera consent mutations carry optimistic revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-owner-actions-'));
  roots.push(root);
  const sessions = new SessionStore(
    join(root, 'session.json'),
    new TestSessionProtector(),
  );
  await sessions.save({
    endpoint: 'https://control.example.test',
    selectedHomeId: 'home-1',
    tokens: {
      accessToken: 'cloud-access-token',
      accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
      refreshToken: 'cloud-refresh-token',
      refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
    },
  });
  const mutations: Array<{
    url: string;
    body: Record<string, unknown>;
    idempotencyKey: string | null;
  }> = [];
  const home = {
    id: 'home-1',
    household_id: 'household-1',
    name: 'Home',
    role: 'owner',
    lifecycle: 'shadow',
    world_revision: 3,
    config_revision: 7,
    event_sequence: 9,
    created_at: '2026-07-20T00:00:00.000Z',
    updated_at: '2026-07-20T00:00:00.000Z',
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    if ((init.method ?? 'GET') === 'GET') return jsonResponse(home);
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    mutations.push({
      url,
      body,
      idempotencyKey: headers.get('idempotency-key'),
    });
    if (url.endsWith('/lifecycle')) {
      return jsonResponse({...home, lifecycle: body.lifecycle});
    }
    return jsonResponse({
      id: 'camera-1',
      home_id: 'home-1',
      name: 'Backyard',
      state: 'online',
      source_kind: 'onvif',
      profile: 'T',
      calibrated: true,
      reprojection_error: 0.3,
      cloud_inference_enabled: body.enabled,
      inference_fps: 5,
      last_frame_at: null,
    });
  }) as typeof fetch;
  const client = new HttpControlPlaneClient({
    endpoint: 'https://control.example.test',
    sessionStore: sessions,
    fetchImplementation: fakeFetch,
  });

  assert.equal((await client.setHomeLifecycle('active')).lifecycle, 'active');
  assert.equal(
    (await client.setCameraCloudInference('camera-1', true))
      .cloudInferenceEnabled,
    true,
  );
  assert.deepEqual(
    mutations.map((mutation) => mutation.body),
    [
      {lifecycle: 'active', expected_config_revision: 7},
      {enabled: true, expected_config_revision: 7},
    ],
  );
  assert.ok(
    mutations.every(
      (mutation) =>
        typeof mutation.idempotencyKey === 'string' &&
        mutation.idempotencyKey.length > 0,
    ),
  );
});
