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
import {generateTotp} from '../security.js';
import {
  ControlRepository,
  MemoryEventBus,
  MemorySnapshotStore,
  MemoryStatePersistence,
  type SnapshotStore,
} from '../store.js';

const applications: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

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

async function applicationWithRepository(): Promise<{
  readonly app: FastifyInstance;
  readonly repository: ControlRepository;
}> {
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({
    repository,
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

async function registerOwner(
  app: FastifyInstance,
  email = 'owner@example.test',
): Promise<{
  readonly accessToken: string;
  readonly householdId: string;
  readonly recoveryCode: string;
  readonly totpSecret: string;
}> {
  const password = 'correct horse battery staple';
  const registration = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/register',
    payload: {
      email,
      password,
      household_name: 'Test Household',
    },
  });
  assert.equal(registration.statusCode, 201, registration.body);
  const enrolled = registration.json<{
    household_id: string;
    totp_secret: string;
    recovery_codes: string[];
  }>();
  assert.equal(enrolled.recovery_codes.length, 8);
  const verification = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/totp/verify',
    payload: {
      email,
      password,
      code: generateTotp(enrolled.totp_secret),
    },
  });
  assert.equal(verification.statusCode, 200, verification.body);
  return {
    accessToken: verification.json<{access_token: string}>().access_token,
    householdId: enrolled.household_id,
    recoveryCode: enrolled.recovery_codes[0]!,
    totpSecret: enrolled.totp_secret,
  };
}

function authenticated(
  accessToken: string,
  idempotencyKey?: string,
): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    ...(idempotencyKey ? {'idempotency-key': idempotencyKey} : {}),
  };
}

function collectSocketMessages(
  socket: WebSocket,
): () => Promise<Record<string, unknown>> {
  const messages: Record<string, unknown>[] = [];
  const waiters: ((message: Record<string, unknown>) => void)[] = [];
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString()) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  return async () => {
    const available = messages.shift();
    if (available) return available;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const consume = (message: Record<string, unknown>) => {
        clearTimeout(timeout);
        resolve(message);
      };
      const timeout = setTimeout(() => {
        const index = waiters.indexOf(consume);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a WebSocket message.'));
      }, 2_000);
      waiters.push(consume);
    });
  };
}

function collectBinaryEdgeEnvelopes(
  socket: WebSocket,
): () => Promise<ReturnType<typeof EdgeEnvelope.decode>> {
  const messages: ReturnType<typeof EdgeEnvelope.decode>[] = [];
  const waiters: Array<
    (message: ReturnType<typeof EdgeEnvelope.decode>) => void
  > = [];
  let protocolError: Error | undefined;
  socket.on('message', (raw, isBinary) => {
    if (!isBinary) {
      protocolError = new Error(
        'Negotiated edge protocol emitted a non-binary frame.',
      );
      return;
    }
    const message = EdgeEnvelope.decode(Buffer.from(raw as Buffer));
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  return async () => {
    if (protocolError) throw protocolError;
    const available = messages.shift();
    if (available) return available;
    return new Promise<ReturnType<typeof EdgeEnvelope.decode>>(
      (resolve, reject) => {
        const consume = (
          message: ReturnType<typeof EdgeEnvelope.decode>,
        ) => {
          clearTimeout(timeout);
          if (protocolError) reject(protocolError);
          else resolve(message);
        };
        const timeout = setTimeout(() => {
          const index = waiters.indexOf(consume);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for a binary edge envelope.'));
        }, 2_000);
        waiters.push(consume);
      },
    );
  };
}

function edgeClaimProof(
  pairingCode: string,
  version: string,
  architecture: string,
  identity = generateKeyPairSync('ed25519') as {
    readonly publicKey: KeyObject;
    readonly privateKey: KeyObject;
  },
): {readonly public_key: string; readonly signature: string} {
  const publicKey = identity.publicKey
    .export({format: 'pem', type: 'spki'})
    .toString();
  const message =
    `lumensight-edge-claim-v2\0${pairingCode.toUpperCase()}` +
    `\0${version}\0${architecture}`;
  return {
    public_key: publicKey,
    signature: sign(null, Buffer.from(message, 'utf8'), identity.privateKey).toString(
      'base64url',
    ),
  };
}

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

function edgeReleaseAttestation(
  identity: {readonly privateKey: KeyObject},
  homeId: string,
  edgeId: string,
): {readonly payload: string; readonly signature: string} {
  const payload = Buffer.from(
    JSON.stringify({
      version: 1,
      action: 'release',
      home_id: homeId,
      edge_id: edgeId,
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
  const addedLight = await app.inject({
    method: 'POST',
    url: `/api/v2/homes/${snapshot.home.id}/lights`,
    headers: authenticated(owner.accessToken, 'explicit-light-01'),
    payload: {
      entity_id: 'light.entry',
      display_name: 'Entry',
      candidate_attestation: lightCandidateAttestation(
        identity,
        snapshot.home.id,
        {
          entityId: 'light.entry',
          name: 'Entry',
          reportedState: 'on',
          connected: true,
        },
      ),
      expected_config_revision: paired.home.config_revision,
    },
  });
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

  const mode = await app.inject({
    method: 'PATCH',
    url: `/api/v2/homes/${snapshot.home.id}/lights/${lightId}/mode`,
    headers: authenticated(owner.accessToken, 'mobile-light-mode'),
    payload: {mode: 'forced_off'},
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
  assert.equal(reconciled.statusCode, 200, reconciled.body);
  assert.equal(reconciled.json<{count: number}>().count, 0);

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
      summary: {...current.summary, lifecycle: 'shadow'},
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
    queued.map((command) => command.command.payload),
    [
      {lifecycle: 'active'},
      {lifecycle: 'active'},
      {lifecycle: 'shadow'},
    ],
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
  const app = await application();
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
      name: 'zone-office',
      section_id: null,
      transition: 'pending_off',
      active: true,
      reasons: ['blind_occupancy'],
    }],
  );
  socket.close();
});
