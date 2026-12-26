import assert from 'node:assert/strict';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises';
import {dirname} from 'node:path';
import WebSocket from 'ws';
import {closeSocket, waitForSocketOpen} from './socket-lifecycle.js';
import {
  HttpControlPlaneClient,
} from '../../cli/services/control-plane.js';
import {
  SessionStore,
  type CliSession,
  type SessionProtector,
} from '../../cli/services/session-store.js';
import {generateTotp} from '../../server/security.js';
import type {
  AuthTokens,
  RuntimeSnapshot as DomainRuntimeSnapshot,
} from '../../shared/contracts.js';
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  LIVE_PROTOBUF_SUBPROTOCOL,
} from '../../shared/protocol-v2.js';
import {fromWire, toWire} from '../../shared/wire.js';
import {
  CameraConnectionState,
  EdgeEnvelope,
  LightOverrideMode,
  LiveEnvelope,
  ReportedLightState,
  SectionClassification,
  SectionOccupancyConfidence,
  ZoneTransitionState,
  type RuntimeSnapshot as ProtoRuntimeSnapshot,
} from '../../shared/generated/lumen_v2.js';

const CONTROL_URL = requiredEnvironment('LUMEN_E2E_CONTROL_URL').replace(
  /\/$/u,
  '',
);
const WORKER_SECRET = requiredEnvironment('LUMEN_E2E_WORKER_SECRET');
const STATE_KEY_FILE = requiredEnvironment('LUMEN_E2E_STATE_KEY_FILE');
const STATE_PATH = requiredEnvironment('LUMEN_E2E_STATE_PATH');
const CLI_SESSION_PATH = requiredEnvironment('LUMEN_E2E_CLI_SESSION_PATH');
const API_PREFIX = '/api/v2';
const PHASE = process.argv[2];
const WORLD_CONTENT = Buffer.from(
  'LumenSight rollout E2E deterministic schema-v3 snapshot\n',
  'utf8',
);

type JsonObject = Record<string, unknown>;
type RequestMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

interface PendingEdgeEvent {
  readonly outboxId: number;
  readonly sequence: number;
  readonly kind:
    | 'portal_crossing'
    | 'camera_calibrated'
    | 'camera_state'
    | 'section_occupancy'
    | 'zone_runtime'
    | 'light_runtime';
  readonly payload: JsonObject;
}

interface RolloutState {
  readonly version: 1;
  readonly tokens: AuthTokens;
  readonly householdId: string;
  readonly homeId: string;
  readonly isolatedHomeId: string;
  readonly edgeId: string;
  readonly edgeCredential: string;
  readonly edgePrivateKeyPem: string;
  readonly edgePublicKeyPem: string;
  readonly lightId: string;
  readonly cameraId: string;
  readonly worldContentBase64: string;
  readonly worldDigest: string;
  configRevision: number;
  worldRevision: number;
  edgeSequence: number;
  nextOutboxId: number;
  lastHomeEventSequence: number;
  outbox: PendingEdgeEvent[];
}

interface EncryptedEnvelope {
  readonly version: 1;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function accessToken(state: RolloutState): string {
  return state.tokens.accessToken;
}

async function stateKey(): Promise<Buffer> {
  const key = await readFile(STATE_KEY_FILE);
  if (key.length !== 32) {
    throw new Error('The rollout state key must contain exactly 32 bytes.');
  }
  return key;
}

function encryptText(
  plaintext: string,
  key: Buffer,
  context: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const envelope: EncryptedEnvelope = {
    version: 1,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
}

function decryptText(
  encoded: string,
  key: Buffer,
  context: string,
): string {
  const envelope = JSON.parse(
    Buffer.from(encoded, 'base64url').toString('utf8'),
  ) as Partial<EncryptedEnvelope>;
  if (
    envelope.version !== 1 ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    throw new Error('The encrypted rollout envelope is invalid.');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(envelope.iv, 'base64url'),
  );
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

async function saveState(state: RolloutState): Promise<void> {
  const key = await stateKey();
  const protectedState = encryptText(
    JSON.stringify(state),
    key,
    'lumensight-rollout-state-v1',
  );
  await mkdir(dirname(STATE_PATH), {recursive: true});
  const temporary = `${STATE_PATH}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${protectedState}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(temporary, 0o600);
  await rename(temporary, STATE_PATH);
  key.fill(0);
}

async function loadState(): Promise<RolloutState> {
  const key = await stateKey();
  const protectedState = (await readFile(STATE_PATH, 'utf8')).trim();
  const decoded = JSON.parse(
    decryptText(
      protectedState,
      key,
      'lumensight-rollout-state-v1',
    ),
  ) as Partial<RolloutState>;
  key.fill(0);
  if (
    decoded.version !== 1 ||
    typeof decoded.homeId !== 'string' ||
    typeof decoded.isolatedHomeId !== 'string' ||
    typeof decoded.edgeId !== 'string' ||
    typeof decoded.edgeCredential !== 'string' ||
    typeof decoded.edgePrivateKeyPem !== 'string' ||
    typeof decoded.edgePublicKeyPem !== 'string' ||
    typeof decoded.lightId !== 'string' ||
    typeof decoded.cameraId !== 'string' ||
    typeof decoded.configRevision !== 'number' ||
    typeof decoded.worldRevision !== 'number' ||
    typeof decoded.edgeSequence !== 'number' ||
    typeof decoded.nextOutboxId !== 'number' ||
    typeof decoded.lastHomeEventSequence !== 'number' ||
    !Array.isArray(decoded.outbox) ||
    typeof decoded.tokens !== 'object' ||
    decoded.tokens === null
  ) {
    throw new Error('The persisted rollout state is invalid.');
  }
  return decoded as RolloutState;
}

class EncryptedSessionProtector implements SessionProtector {
  readonly protection = 'windows-dpapi-current-user' as const;
  readonly #key: Buffer;

  constructor(key: Buffer) {
    this.#key = Buffer.from(key);
  }

  async protect(reference: string, plaintext: string): Promise<string> {
    return encryptText(
      plaintext,
      this.#key,
      `lumensight-rollout-cli:${reference}`,
    );
  }

  async unprotect(
    reference: string,
    protectedPayload?: string,
  ): Promise<string> {
    if (!protectedPayload) {
      throw new Error('The protected rollout CLI session is missing.');
    }
    return decryptText(
      protectedPayload,
      this.#key,
      `lumensight-rollout-cli:${reference}`,
    );
  }
}

async function cliFor(tokens?: AuthTokens): Promise<HttpControlPlaneClient> {
  const key = await stateKey();
  const sessions = new SessionStore(
    CLI_SESSION_PATH,
    new EncryptedSessionProtector(key),
  );
  key.fill(0);
  if (tokens) {
    const session: CliSession = {endpoint: CONTROL_URL, tokens};
    await sessions.save(session);
  }
  return new HttpControlPlaneClient({
    endpoint: CONTROL_URL,
    sessionStore: sessions,
  });
}

async function requestJson<T>(
  path: string,
  options: {
    readonly method?: RequestMethod;
    readonly body?: unknown;
    readonly bearer?: string;
    readonly idempotencyKey?: string;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  const response = await fetch(`${CONTROL_URL}${API_PREFIX}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined
      ? {}
      : {body: JSON.stringify(toWire(options.body))}),
  });
  const text = await response.text();
  let decoded: unknown;
  try {
    decoded = text ? fromWire(JSON.parse(text) as unknown) : undefined;
  } catch {
    throw new Error(
      `Control-plane ${options.method ?? 'GET'} failed with a malformed response (${response.status}).`,
    );
  }
  if (!response.ok) {
    const record =
      typeof decoded === 'object' && decoded !== null
        ? (decoded as {readonly error?: {readonly code?: unknown}})
        : undefined;
    const code =
      typeof record?.error?.code === 'string'
        ? record.error.code
        : 'request_failed';
    throw new Error(
      `Control-plane ${options.method ?? 'GET'} failed (${response.status}, ${code}).`,
    );
  }
  return decoded as T;
}

async function requestWorld(
  homeId: string,
  bearer: string,
): Promise<{readonly content: Buffer; readonly etag: string | null}> {
  const response = await fetch(
    `${CONTROL_URL}${API_PREFIX}/homes/${encodeURIComponent(homeId)}/world`,
    {
      headers: {
        Accept: 'application/octet-stream',
        Authorization: `Bearer ${bearer}`,
      },
    },
  );
  if (!response.ok) {
    throw new Error(`World snapshot download failed (${response.status}).`);
  }
  return {
    content: Buffer.from(await response.arrayBuffer()),
    etag: response.headers.get('etag'),
  };
}

function edgeClaimProof(
  pairingCode: string,
  privateKey: KeyObject,
  publicKeyPem: string,
): {readonly publicKey: string; readonly signature: string} {
  const claim =
    `lumensight-edge-claim-v2\0${pairingCode.toUpperCase()}` +
    '\x000.9.0\x00linux-x64';
  return {
    publicKey: publicKeyPem,
    signature: sign(null, Buffer.from(claim, 'utf8'), privateKey).toString(
      'base64url',
    ),
  };
}

function selectedLightAttestation(
  homeId: string,
  privateKey: KeyObject,
): {
  readonly candidate: {
    readonly entityId: string;
    readonly name: string;
    readonly reportedState: 'on';
    readonly connected: true;
    readonly observedAt: number;
  };
  readonly attestation: {
    readonly payload: string;
    readonly signature: string;
  };
} {
  // This is the deterministic Home Assistant fixture. Selection is explicit:
  // no endpoint imports all entities and no camera event creates a light.
  const candidate = {
    entityId: 'light.entry',
    name: 'Entry Light',
    reportedState: 'on' as const,
    connected: true as const,
    observedAt: Date.now(),
  };
  const payload = Buffer.from(
    JSON.stringify(
      toWire({
        version: 1,
        homeId,
        ...candidate,
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    ),
    'utf8',
  );
  return {
    candidate,
    attestation: {
      payload: payload.toString('base64url'),
      signature: sign(null, payload, privateKey).toString('base64url'),
    },
  };
}

class SimulatedPropertyEdge {
  readonly #state: RolloutState;
  readonly #socket: WebSocket;
  readonly #queued: EdgeEnvelope[] = [];
  readonly #waiters: Array<{
    readonly predicate: (envelope: EdgeEnvelope) => boolean;
    readonly resolve: (envelope: EdgeEnvelope) => void;
    readonly reject: (error: Error) => void;
    readonly timeout: NodeJS.Timeout;
  }> = [];
  #failure: Error | undefined;

  private constructor(state: RolloutState, socket: WebSocket) {
    this.#state = state;
    this.#socket = socket;
    socket.on('message', (raw, binary) => {
      if (!binary) {
        this.#fail(new Error('The edge protobuf stream emitted text.'));
        return;
      }
      let envelope: EdgeEnvelope;
      try {
        envelope = EdgeEnvelope.decode(Buffer.from(raw as Buffer));
      } catch {
        this.#fail(new Error('The edge protobuf stream emitted invalid data.'));
        return;
      }
      if (envelope.payload?.$case === 'command') {
        this.#acknowledgeCommand(envelope);
        return;
      }
      const index = this.#waiters.findIndex((waiter) =>
        waiter.predicate(envelope),
      );
      if (index >= 0) {
        const [waiter] = this.#waiters.splice(index, 1);
        if (waiter) {
          clearTimeout(waiter.timeout);
          waiter.resolve(envelope);
        }
      } else {
        this.#queued.push(envelope);
      }
    });
    socket.on('error', () => {
      this.#fail(new Error('The simulated edge stream failed.'));
    });
    socket.on('close', () => this.#fail(new Error('The simulated edge stream closed.')));
  }

  static async connect(state: RolloutState): Promise<SimulatedPropertyEdge> {
    const endpoint = new URL(`${CONTROL_URL}${API_PREFIX}/events`);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(
      endpoint,
      EDGE_PROTOBUF_SUBPROTOCOL,
      {
        headers: {
          Authorization: `Bearer ${state.edgeCredential}`,
          'X-Lumen-Edge-Id': state.edgeId,
        },
      },
    );
    const edge = new SimulatedPropertyEdge(state, socket);
    try {
      await waitForSocketOpen(socket);
      assert.equal(socket.protocol, EDGE_PROTOBUF_SUBPROTOCOL);
      socket.send(
        EdgeEnvelope.encode({
          homeId: '',
          edgeId: state.edgeId,
          sequence: state.edgeSequence,
          idempotencyKey: '',
          outboxId: 0,
          payload: {
            $case: 'hello',
            value: {
              edgeId: state.edgeId,
              version: '0.9.0',
              challengeSignature: new Uint8Array(),
              cachedHomeIds: [state.homeId],
              resumeAfterSequence: state.edgeSequence,
              homes: [
                {
                  homeId: state.homeId,
                  eventSequence: state.edgeSequence,
                  worldRevision: state.worldRevision,
                  configRevision: state.configRevision,
                },
              ],
              protocolVersion: 2,
            },
          },
        }).finish(),
        {binary: true},
      );
      const ready = await edge.waitFor(
        (envelope) => envelope.payload?.$case === 'ready',
      );
      assert.equal(ready.payload?.$case, 'ready');
      if (ready.payload?.$case !== 'ready') {
        throw new Error('The control plane did not grant an edge lease.');
      }
      const expectation = ready.payload.value.homes.find(
        (home) => home.homeId === state.homeId,
      );
      assert.ok(expectation);
      assert.equal(expectation.expectedSequence, state.edgeSequence + 1);
      return edge;
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  async publish(event: PendingEdgeEvent): Promise<void> {
    if (event.sequence !== this.#state.edgeSequence + 1) {
      throw new Error('The simulated edge outbox sequence is not contiguous.');
    }
    this.#socket.send(this.#encodedEvent(event), {binary: true});
    const acknowledgement = await this.waitFor(
      (envelope) =>
        envelope.payload?.$case === 'outboxAck' &&
        envelope.payload.value.outboxIds.includes(event.outboxId),
    );
    assert.equal(acknowledgement.payload?.$case, 'outboxAck');
    this.#state.edgeSequence = event.sequence;
  }

  async close(): Promise<void> {
    await closeSocket(this.#socket, 'rollout phase complete');
  }

  #acknowledgeCommand(envelope: EdgeEnvelope): void {
    if (envelope.payload?.$case !== 'command') return;
    const command = envelope.payload.value;
    const input = fromWire(JSON.parse(Buffer.from(command.payloadJson).toString('utf8')) as unknown);
    assert.ok(input && typeof input === 'object');
    const configRevision = command.expectedConfigRevision + (command.action === 'home.sync' ? 0 : 1);
    let receipt: JsonObject;
    switch (command.action) {
      case 'home.sync': {
        assert.ok('home' in input && input.home && typeof input.home === 'object' && 'lifecycle' in input.home);
        receipt = {lifecycle: input.home.lifecycle, configRevision};
        break;
      }
      case 'camera.calibrate':
        receipt = {calibrated: true, eyeCalibrated: false, reprojectionError: 0.25};
        break;
      case 'camera.cloud_inference':
        assert.ok('enabled' in input && typeof input.enabled === 'boolean');
        receipt = {enabled: input.enabled};
        break;
      case 'light.add':
        receipt = {completed: true};
        break;
      default:
        throw new Error(`Unsupported rollout command: ${command.action}`);
    }
    this.#socket.send(
      EdgeEnvelope.encode({
        homeId: command.homeId,
        edgeId: this.#state.edgeId,
        sequence: this.#state.edgeSequence,
        idempotencyKey: command.idempotencyKey,
        outboxId: 0,
        payload: {
          $case: 'commandResult',
          value: {
            homeId: command.homeId,
            idempotencyKey: command.idempotencyKey,
            ok: true,
            resultJson: Buffer.from(
              JSON.stringify(toWire(receipt)),
              'utf8',
            ),
            errorCode: '',
            errorMessage: '',
            configRevision,
            eventSequence: this.#state.edgeSequence,
          },
        },
      }).finish(),
      {binary: true},
    );
  }

  #encodedEvent(event: PendingEdgeEvent): Uint8Array {
    const emittedAt = Date.now();
    let payload:
      | {
        readonly $case: 'adapterPayloadJson';
        readonly value: Uint8Array;
      }
      | {
        readonly $case: 'camera';
        readonly value: {
          readonly homeId: string;
          readonly cameraId: string;
          readonly name: string;
          readonly connection: CameraConnectionState;
          readonly calibrated: boolean;
          readonly eyeCalibrated: boolean;
          readonly lastFrameAtUnixMs?: number;
          readonly cloudInferenceEnabled: boolean;
          readonly cloudInferenceActive: boolean;
          readonly observedAtUnixMs: number;
          readonly diagnostic: string;
        };
      }
      | {
        readonly $case: 'occupancy';
        readonly value: {
          readonly homeId: string;
          readonly sectionId: string;
          readonly name: string;
          readonly count: number;
          readonly confidence: SectionOccupancyConfidence;
          readonly lastEvidenceMonotonicMs: number;
          readonly outdoorExpiryMonotonicMs: number;
          readonly classification: SectionClassification;
          readonly inferredOccupancyEnabled: boolean;
        };
      }
      | {
        readonly $case: 'zone';
        readonly value: {
          readonly homeId: string;
          readonly zoneId: string;
          readonly transition: ZoneTransitionState;
          readonly activationReasons: string[];
        };
      }
      | {
        readonly $case: 'light';
        readonly value: {
          readonly homeId: string;
          readonly lightId: string;
          readonly name: string;
          readonly desiredOn: boolean;
          readonly reported: ReportedLightState;
          readonly overrideMode: LightOverrideMode;
          readonly connected: boolean;
          readonly lastReason: string;
          readonly observedAtUnixMs: number;
          readonly zoneIds: string[];
          readonly outside: boolean;
          readonly inferredOccupancyEligible: boolean;
        };
      };
    switch (event.kind) {
      case 'portal_crossing':
        payload = {
          $case: 'adapterPayloadJson',
          value: Buffer.from(JSON.stringify(toWire(event.payload)), 'utf8'),
        };
        break;
      case 'camera_calibrated':
      case 'camera_state':
        payload = {
          $case: 'camera',
          value: {
            homeId: this.#state.homeId,
            cameraId: this.#state.cameraId,
            name: 'Entry Camera',
            connection:
              event.payload.state === 'degraded'
                ? CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED
                : CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE,
            calibrated: true,
            eyeCalibrated: false,
            ...(event.payload.acceptedFrame === true ? {lastFrameAtUnixMs: emittedAt} : {}),
            cloudInferenceEnabled: true,
            cloudInferenceActive:
              event.payload.cloudInferenceActive === true,
            observedAtUnixMs: emittedAt,
            diagnostic:
              typeof event.payload.diagnostic === 'string'
                ? event.payload.diagnostic
                : 'Calibrated simulated source',
          },
        };
        break;
      case 'section_occupancy':
        payload = {
          $case: 'occupancy',
          value: {
            homeId: this.#state.homeId,
            sectionId: 'blind-entry',
            name: 'Blind Entry',
            count: 1,
            confidence:
              SectionOccupancyConfidence
                .SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED,
            lastEvidenceMonotonicMs: 4_000,
            outdoorExpiryMonotonicMs: 0,
            classification:
              SectionClassification.SECTION_CLASSIFICATION_INDOOR,
            inferredOccupancyEnabled: true,
          },
        };
        break;
      case 'zone_runtime':
        payload = {
          $case: 'zone',
          value: {
            homeId: this.#state.homeId,
            zoneId: 'zone-entry',
            transition: ZoneTransitionState.ZONE_TRANSITION_STATE_ON,
            activationReasons: ['blind_occupancy'],
          },
        };
        break;
      case 'light_runtime':
        payload = {
          $case: 'light',
          value: {
            homeId: this.#state.homeId,
            lightId: this.#state.lightId,
            name: 'Entry Light',
            desiredOn: true,
            reported: ReportedLightState.REPORTED_LIGHT_STATE_ON,
            overrideMode: LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO,
            connected: true,
            lastReason: 'blind_occupancy',
            observedAtUnixMs: emittedAt,
            zoneIds: ['zone-entry'],
            outside: false,
            inferredOccupancyEligible: true,
          },
        };
        break;
    }
    return EdgeEnvelope.encode({
      homeId: this.#state.homeId,
      edgeId: this.#state.edgeId,
      sequence: event.sequence,
      idempotencyKey: '',
      outboxId: event.outboxId,
      payload: {
        $case: 'runtimeEvent',
        value: {
          homeId: this.#state.homeId,
          sequence: event.sequence,
          worldRevision: this.#state.worldRevision,
          configRevision: this.#state.configRevision,
          emittedAtUnixMs: emittedAt,
          kind: event.kind,
          payload,
        },
      },
    }).finish();
  }

  async waitFor(
    predicate: (envelope: EdgeEnvelope) => boolean,
  ): Promise<EdgeEnvelope> {
    if (this.#failure) throw this.#failure;
    const index = this.#queued.findIndex(predicate);
    if (index >= 0) {
      const [envelope] = this.#queued.splice(index, 1);
      if (envelope) return envelope;
    }
    return await new Promise<EdgeEnvelope>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timeout: setTimeout(() => {
          const waiterIndex = this.#waiters.indexOf(waiter);
          if (waiterIndex >= 0) this.#waiters.splice(waiterIndex, 1);
          reject(new Error('Timed out waiting for edge protobuf control.'));
        }, 10_000),
      };
      this.#waiters.push(waiter);
    });
  }

  #fail(error: Error): void {
    if (this.#failure) return;
    this.#failure = error;
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
  }
}

class LiveProtocolClient {
  readonly #socket: WebSocket;
  readonly #snapshots: ProtoRuntimeSnapshot[] = [];
  readonly #waiters: Array<{
    readonly predicate: (snapshot: ProtoRuntimeSnapshot) => boolean;
    readonly resolve: (snapshot: ProtoRuntimeSnapshot) => void;
    readonly reject: (error: Error) => void;
    readonly timeout: NodeJS.Timeout;
  }> = [];
  readonly #afterSequence: number;
  #lastSequence: number;
  #ready = false;
  #resync = false;
  #failure: Error | undefined;

  private constructor(
    socket: WebSocket,
    afterSequence: number,
  ) {
    this.#socket = socket;
    this.#afterSequence = afterSequence;
    this.#lastSequence = afterSequence;
    socket.on('message', (raw, binary) => {
      if (!binary) {
        this.#fail(new Error('The live protobuf stream emitted text.'));
        return;
      }
      let envelope: LiveEnvelope;
      try {
        envelope = LiveEnvelope.decode(Buffer.from(raw as Buffer));
      } catch {
        this.#fail(new Error('The live protobuf stream emitted invalid data.'));
        return;
      }
      switch (envelope.payload?.$case) {
        case 'ready':
          this.#ready = true;
          break;
        case 'resyncRequired':
          this.#resync = true;
          break;
        case 'runtimeSnapshot':
          this.#lastSequence = envelope.sequence;
          this.#dispatch(envelope.payload.value);
          break;
        case 'runtimeEvent': {
          if (envelope.sequence !== this.#lastSequence + 1) {
            this.#fail(
              new Error('The resumed live event sequence is not contiguous.'),
            );
            return;
          }
          this.#lastSequence = envelope.sequence;
          if (envelope.payload.value.payload?.$case === 'snapshot') {
            this.#dispatch(envelope.payload.value.payload.value);
          }
          break;
        }
      }
    });
    socket.on('error', () => {
      this.#fail(new Error('The live protobuf stream failed.'));
    });
    socket.on('close', () => this.#fail(new Error('The live protobuf stream closed.')));
  }

  static async connect(
    homeId: string,
    bearer: string,
    afterSequence: number,
  ): Promise<LiveProtocolClient> {
    const endpoint = new URL(
      `${CONTROL_URL}${API_PREFIX}/homes/${encodeURIComponent(homeId)}/events`,
    );
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    endpoint.searchParams.set('after_sequence', String(afterSequence));
    const socket = new WebSocket(endpoint, LIVE_PROTOBUF_SUBPROTOCOL, {
      headers: {Authorization: `Bearer ${bearer}`},
    });
    const client = new LiveProtocolClient(socket, afterSequence);
    try {
      await waitForSocketOpen(socket);
      assert.equal(socket.protocol, LIVE_PROTOBUF_SUBPROTOCOL);
      const deadline = Date.now() + 10_000;
      while (!client.#ready && Date.now() < deadline) {
        if (client.#failure) throw client.#failure;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!client.#ready) throw new Error('The live stream did not become ready.');
      return client;
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  get resyncRequired(): boolean {
    return this.#resync;
  }

  get lastSequence(): number {
    return this.#lastSequence;
  }

  get resumedFrom(): number {
    return this.#afterSequence;
  }

  async snapshot(
    predicate: (snapshot: ProtoRuntimeSnapshot) => boolean = () => true,
  ): Promise<ProtoRuntimeSnapshot> {
    if (this.#failure) throw this.#failure;
    const index = this.#snapshots.findIndex(predicate);
    if (index >= 0) {
      const [snapshot] = this.#snapshots.splice(index, 1);
      if (snapshot) return snapshot;
    }
    return await new Promise<ProtoRuntimeSnapshot>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timeout: setTimeout(() => {
          const waiterIndex = this.#waiters.indexOf(waiter);
          if (waiterIndex >= 0) this.#waiters.splice(waiterIndex, 1);
          reject(new Error('Timed out waiting for a live runtime snapshot.'));
        }, 10_000),
      };
      this.#waiters.push(waiter);
    });
  }

  async close(): Promise<void> {
    await closeSocket(this.#socket, 'rollout parity checked');
  }

  #dispatch(snapshot: ProtoRuntimeSnapshot): void {
    const index = this.#waiters.findIndex((waiter) =>
      waiter.predicate(snapshot),
    );
    if (index >= 0) {
      const [waiter] = this.#waiters.splice(index, 1);
      if (waiter) {
        clearTimeout(waiter.timeout);
        waiter.resolve(snapshot);
      }
    } else {
      this.#snapshots.push(snapshot);
    }
  }

  #fail(error: Error): void {
    if (this.#failure) return;
    this.#failure = error;
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
  }
}

function nextEvent(
  state: RolloutState,
  kind: PendingEdgeEvent['kind'],
  payload: JsonObject,
): PendingEdgeEvent {
  const event = {
    outboxId: state.nextOutboxId,
    sequence: state.edgeSequence + state.outbox.length + 1,
    kind,
    payload,
  } satisfies PendingEdgeEvent;
  state.nextOutboxId += 1;
  return event;
}

async function publishNow(
  state: RolloutState,
  edge: SimulatedPropertyEdge,
  kind: PendingEdgeEvent['kind'],
  payload: JsonObject,
): Promise<void> {
  const event = nextEvent(state, kind, payload);
  await edge.publish(event);
}

function assertRuntimeParity(
  domain: DomainRuntimeSnapshot,
  protobuf: ProtoRuntimeSnapshot,
  state: RolloutState,
  expectedCamera: 'online' | 'degraded',
): void {
  assert.equal(protobuf.homeId, state.homeId);
  assert.equal(protobuf.eventSequence, domain.eventSequence);
  assert.equal(protobuf.worldRevision, domain.worldRevision);
  assert.equal(protobuf.configRevision, domain.configRevision);

  const domainCamera = domain.cameras.find(
    (camera) => camera.id === state.cameraId,
  );
  const protoCamera = protobuf.cameras.find(
    (camera) => camera.cameraId === state.cameraId,
  );
  assert.ok(domainCamera);
  assert.ok(protoCamera);
  assert.equal(domainCamera.state, expectedCamera);
  assert.equal(
    protoCamera.connection,
    expectedCamera === 'degraded'
      ? CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED
      : CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE,
  );
  assert.equal(domainCamera.calibrated, true);
  assert.equal(protoCamera.calibrated, true);
  assert.equal(domainCamera.cloudInferenceEnabled, true);
  assert.equal(protoCamera.cloudInferenceEnabled, true);
  assert.equal(domainCamera.cloudInferenceActive, false);
  assert.equal(protoCamera.cloudInferenceActive, false);
  assert.ok(domainCamera.lastFrameAt);
  assert.equal(protoCamera.lastFrameAtUnixMs, Date.parse(domainCamera.lastFrameAt));
  assert.equal(domainCamera.eyeCalibrated, false);
  assert.equal(protoCamera.eyeCalibrated, false);

  const domainOccupancy = domain.occupancy.find(
    (section) => section.sectionId === 'blind-entry',
  );
  const protoOccupancy = protobuf.occupancy.find(
    (section) => section.sectionId === 'blind-entry',
  );
  assert.ok(domainOccupancy);
  assert.ok(protoOccupancy);
  assert.equal(domainOccupancy.count, 1);
  assert.equal(protoOccupancy.count, 1);
  assert.equal(domainOccupancy.confidence, 'confirmed');
  assert.equal(
    protoOccupancy.confidence,
    SectionOccupancyConfidence.SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED,
  );

  const domainZone = domain.zones.find((zone) => zone.id === 'zone-entry');
  const protoZone = protobuf.zones.find(
    (zone) => zone.zoneId === 'zone-entry',
  );
  assert.ok(domainZone);
  assert.ok(protoZone);
  assert.equal(domainZone.transition, 'on');
  assert.deepEqual(domainZone.reasons, ['blind_occupancy']);
  assert.equal(
    protoZone.transition,
    ZoneTransitionState.ZONE_TRANSITION_STATE_ON,
  );
  assert.deepEqual(protoZone.activationReasons, ['blind_occupancy']);

  const domainLight = domain.lights.find(
    (light) => light.id === state.lightId,
  );
  const protoLight = protobuf.lights.find(
    (light) => light.lightId === state.lightId,
  );
  assert.ok(domainLight);
  assert.ok(protoLight);
  assert.equal(domainLight.reportedState, 'on');
  assert.equal(domainLight.desiredOn, true);
  assert.equal(domainLight.lastReason, 'blind_occupancy');
  assert.equal(protoLight.reported, ReportedLightState.REPORTED_LIGHT_STATE_ON);
  assert.equal(protoLight.desiredOn, true);
  assert.equal(protoLight.lastReason, 'blind_occupancy');
}

async function authorizeCloudInference(
  state: RolloutState,
  homeId = state.homeId,
): Promise<boolean> {
  const response = await requestJson<{readonly allowed: boolean}>(
    '/internal/inference/authorize',
    {
      method: 'POST',
      bearer: WORKER_SECRET,
      headers: {'X-Lumen-Edge-Credential': state.edgeCredential},
      body: {
        homeId,
        cameraId: state.cameraId,
        edgeId: state.edgeId,
      },
    },
  );
  return response.allowed;
}

async function bootstrap(): Promise<void> {
  const email = `rollout-${randomUUID()}@example.test`;
  const password = `Rollout-${randomBytes(24).toString('base64url')}`;
  const registration = await requestJson<{
    readonly householdId: string;
    readonly totpSecret: string;
  }>('/auth/register', {
    method: 'POST',
    body: {
      email,
      password,
      householdName: 'Rollout Household',
    },
  });
  const tokens = await requestJson<AuthTokens>('/auth/totp/verify', {
    method: 'POST',
    body: {
      email,
      password,
      code: generateTotp(registration.totpSecret),
    },
  });
  const cli = await cliFor(tokens);
  const primary = await cli.createHome({name: 'Primary Property'});
  const isolated = await cli.createHome({name: 'Isolated Property'});
  const homes = await cli.listHomes();
  assert.deepEqual(
    new Set(homes.map((home) => home.id)),
    new Set([primary.home.id, isolated.home.id]),
  );
  assert.equal(primary.lights.length, 0);
  assert.equal(isolated.lights.length, 0);

  const pairing = await cli.pairEdge(primary.home.id);
  const identity = generateKeyPairSync('ed25519');
  const publicKeyPem = identity.publicKey
    .export({type: 'spki', format: 'pem'})
    .toString();
  const privateKeyPem = identity.privateKey
    .export({type: 'pkcs8', format: 'pem'})
    .toString();
  const claimed = await requestJson<{
    readonly edgeId: string;
    readonly edgeCredential: string;
  }>('/edges/claim', {
    method: 'POST',
    idempotencyKey: `rollout-claim-${randomUUID()}`,
    body: {
      pairingCode: pairing.pairingCode,
      version: '0.9.0',
      architecture: 'linux-x64',
      ...edgeClaimProof(
        pairing.pairingCode,
        identity.privateKey,
        publicKeyPem,
      ),
    },
  });

  const temporaryState: RolloutState = {
    version: 1,
    tokens,
    householdId: registration.householdId,
    homeId: primary.home.id,
    isolatedHomeId: isolated.home.id,
    edgeId: claimed.edgeId,
    edgeCredential: claimed.edgeCredential,
    edgePrivateKeyPem: privateKeyPem,
    edgePublicKeyPem: publicKeyPem,
    lightId: '',
    cameraId: '',
    worldContentBase64: WORLD_CONTENT.toString('base64'),
    worldDigest: '',
    configRevision: pairing.home.configRevision,
    worldRevision: 0,
    edgeSequence: 0,
    nextOutboxId: 1,
    lastHomeEventSequence: 0,
    outbox: [],
  };
  const edge = await SimulatedPropertyEdge.connect(temporaryState);
  try {
    const selected = selectedLightAttestation(
      temporaryState.homeId,
      identity.privateKey,
    );
    const addedLight = await requestJson<{readonly id: string}>(
      `/homes/${encodeURIComponent(temporaryState.homeId)}/lights`,
      {
        method: 'POST',
        bearer: tokens.accessToken,
        idempotencyKey: `rollout-light-${randomUUID()}`,
        body: {
          entityId: selected.candidate.entityId,
          displayName: selected.candidate.name,
          candidateAttestation: selected.attestation,
          expectedConfigRevision: pairing.home.configRevision,
        },
      },
    );
    (temporaryState as {lightId: string}).lightId = addedLight.id;

    const afterLight = await cli.homeStatus(temporaryState.homeId);
    const camera = await requestJson<{readonly id: string}>(
      `/homes/${encodeURIComponent(temporaryState.homeId)}/cameras`,
      {
        method: 'POST',
        bearer: tokens.accessToken,
        idempotencyKey: `rollout-camera-${randomUUID()}`,
        body: {
          name: 'Entry Camera',
          sourceKind: 'onvif',
          profile: 'T',
          expectedConfigRevision: afterLight.configRevision,
        },
      },
    );
    (temporaryState as {cameraId: string}).cameraId = camera.id;

    const afterCamera = await cli.homeStatus(temporaryState.homeId);
    await requestJson(
      `/homes/${encodeURIComponent(temporaryState.homeId)}/cameras/${encodeURIComponent(camera.id)}/calibrate`,
      {
        method: 'POST',
        bearer: tokens.accessToken,
        idempotencyKey: `rollout-calibration-${randomUUID()}`,
        body: {
          expectedConfigRevision: afterCamera.configRevision,
          correspondences: [
            {imageX: 0, imageY: 0, worldX: 0, worldZ: 0},
            {imageX: 640, imageY: 0, worldX: 4, worldZ: 0},
            {imageX: 640, imageY: 480, worldX: 4, worldZ: 3},
            {imageX: 0, imageY: 480, worldX: 0, worldZ: 3},
          ],
          floorY: 0,
          forwardWorld: [0, 0, 1],
        },
      },
    );

    const afterCalibration = await cli.homeStatus(temporaryState.homeId);
    await requestJson(
      `/homes/${encodeURIComponent(temporaryState.homeId)}/cameras/${encodeURIComponent(camera.id)}/cloud-inference`,
      {
        method: 'POST',
        bearer: tokens.accessToken,
        idempotencyKey: `rollout-cloud-consent-${randomUUID()}`,
        body: {
          enabled: true,
          expectedConfigRevision: afterCalibration.configRevision,
        },
      },
    );

    const afterCloudConsent = await cli.homeStatus(temporaryState.homeId);
    temporaryState.configRevision = afterCloudConsent.configRevision;
    const world = await requestJson<{
      readonly digest: string;
      readonly worldRevision: number;
    }>(
      `/edges/${encodeURIComponent(temporaryState.edgeId)}` +
        `/homes/${encodeURIComponent(temporaryState.homeId)}/world`,
      {
      method: 'PUT',
      bearer: temporaryState.edgeCredential,
      idempotencyKey: `rollout-world-${randomUUID()}`,
      headers: {'X-Lumen-Edge-Id': temporaryState.edgeId},
      body: {
        expectedWorldRevision: 0,
        contentBase64: temporaryState.worldContentBase64,
      },
      },
    );
    (temporaryState as {worldDigest: string}).worldDigest = world.digest;
    temporaryState.worldRevision = world.worldRevision;
    assert.equal(world.worldRevision, 1);
    assert.equal(
      world.digest,
      createHash('sha256').update(WORLD_CONTENT).digest('hex'),
    );

    await publishNow(temporaryState, edge, 'portal_crossing', {
      portalId: 'entry-to-blind-entry',
      trackId: 'anonymous-track-1',
      fromSectionId: 'covered-entry',
      toSectionId: 'blind-entry',
      duplicateEvidenceCollapsed: true,
    });
    await publishNow(temporaryState, edge, 'camera_calibrated', {});
    await publishNow(temporaryState, edge, 'camera_state', {
      state: 'online', acceptedFrame: true, cloudInferenceActive: false,
    });
    await publishNow(temporaryState, edge, 'section_occupancy', {
      sectionId: 'blind-entry',
      count: 1,
    });
    await publishNow(temporaryState, edge, 'zone_runtime', {
      zoneId: 'zone-entry',
      reason: 'blind_occupancy',
    });
    await publishNow(temporaryState, edge, 'light_runtime', {
      lightId: temporaryState.lightId,
      reportedState: 'on',
      desiredOn: true,
    });

    assert.equal(await authorizeCloudInference(temporaryState), true);
    assert.equal(
      await authorizeCloudInference(
        temporaryState,
        temporaryState.isolatedHomeId,
      ),
      false,
    );

    const status = await cli.homeStatus(temporaryState.homeId);
    const isolatedStatus = await cli.homeStatus(
      temporaryState.isolatedHomeId,
    );
    assert.equal(status.edge.id, temporaryState.edgeId);
    assert.equal(status.edge.state, 'online');
    assert.equal(isolatedStatus.edge.id, null);
    assert.equal(isolatedStatus.edge.state, 'unpaired');
    assert.equal(isolatedStatus.cameras.length, 0);
    assert.equal(isolatedStatus.lights.length, 0);
    assert.equal(isolatedStatus.occupancy.length, 0);

    const mobile = await LiveProtocolClient.connect(
      temporaryState.homeId,
      tokens.accessToken,
      0,
    );
    const editor = await LiveProtocolClient.connect(
      temporaryState.homeId,
      tokens.accessToken,
      0,
    );
    const isolatedMobile = await LiveProtocolClient.connect(
      temporaryState.isolatedHomeId,
      tokens.accessToken,
      1,
    );
    try {
      const [mobileSnapshot, editorSnapshot, isolatedSnapshot] =
        await Promise.all([
          mobile.snapshot().catch((error: unknown) => {
            throw new Error('Mobile bootstrap snapshot was not received.', {
              cause: error,
            });
          }),
          editor.snapshot().catch((error: unknown) => {
            throw new Error('Editor bootstrap snapshot was not received.', {
              cause: error,
            });
          }),
          isolatedMobile.snapshot().catch((error: unknown) => {
            throw new Error('Isolated-home snapshot was not received.', {
              cause: error,
            });
          }),
        ]);
      assert.deepEqual(mobileSnapshot, editorSnapshot);
      assertRuntimeParity(
        status,
        mobileSnapshot,
        temporaryState,
        'online',
      );
      assert.equal(isolatedSnapshot.cameras.length, 0);
      assert.equal(isolatedSnapshot.lights.length, 0);
      assert.equal(isolatedSnapshot.occupancy.length, 0);
      assert.equal(isolatedMobile.resyncRequired, true);
    } finally {
      await Promise.all([
        mobile.close(),
        editor.close(),
        isolatedMobile.close(),
      ]);
    }

    temporaryState.lastHomeEventSequence = status.eventSequence;
    await saveState(temporaryState);
  } finally {
    await edge.close();
  }
  process.stdout.write(
    'rollout bootstrap passed (two homes, explicit light, calibrated camera, protobuf parity)\n',
  );
}

async function offline(): Promise<void> {
  const state = await loadState();
  assert.equal(state.outbox.length, 0);
  let controlPlaneUnavailable = false;
  try {
    const response = await fetch(`${CONTROL_URL}/healthz`, {
      signal: AbortSignal.timeout(1_500),
    });
    controlPlaneUnavailable = !response.ok;
  } catch {
    controlPlaneUnavailable = true;
  }
  assert.equal(controlPlaneUnavailable, true);
  state.outbox.push(
    nextEvent(state, 'camera_state', {
      state: 'degraded',
      cloudInferenceActive: false,
      diagnostic: 'Cloud inference unavailable; no observation fabricated',
    }),
  );
  await saveState(state);
  process.stdout.write(
    'rollout offline phase passed (encrypted edge outbox persisted)\n',
  );
}

async function recover(): Promise<void> {
  const state = await loadState();
  assert.equal(state.outbox.length, 1);
  const restoredPrivateKey = createPrivateKey(state.edgePrivateKeyPem);
  const restoredPublicKey = createPublicKey(restoredPrivateKey)
    .export({type: 'spki', format: 'pem'})
    .toString();
  assert.equal(restoredPublicKey, state.edgePublicKeyPem);
  const cli = await cliFor();
  const homes = await cli.listHomes();
  assert.deepEqual(
    new Set(homes.map((home) => home.id)),
    new Set([state.homeId, state.isolatedHomeId]),
  );
  const restoredWorld = await requestWorld(
    state.homeId,
    accessToken(state),
  );
  assert.deepEqual(
    restoredWorld.content,
    Buffer.from(state.worldContentBase64, 'base64'),
  );
  assert.equal(restoredWorld.etag, `"${state.worldDigest}"`);

  const mobile = await LiveProtocolClient.connect(
    state.homeId,
    accessToken(state),
    state.lastHomeEventSequence,
  );
  const editor = await LiveProtocolClient.connect(
    state.homeId,
    accessToken(state),
    state.lastHomeEventSequence,
  );
  const edge = await SimulatedPropertyEdge.connect(state);
  try {
    // Edge readiness acknowledges hello processing, not live-client delivery.
    // Observe that event before replay so this tests contiguous recovery.
    const reconnected = (snapshot: ProtoRuntimeSnapshot): boolean =>
      snapshot.eventSequence === state.lastHomeEventSequence + 1 &&
      snapshot.edge?.connected === true;
    await Promise.all([
      mobile.snapshot(reconnected),
      editor.snapshot(reconnected),
    ]);
    for (const event of [...state.outbox]) {
      await edge.publish(event);
      state.outbox.shift();
      await saveState(state);
    }
    assert.equal(state.outbox.length, 0);

    const degraded = (snapshot: ProtoRuntimeSnapshot): boolean =>
      snapshot.cameras.some(
        (camera) =>
          camera.cameraId === state.cameraId &&
          camera.connection ===
            CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED,
      );
    const [mobileSnapshot, editorSnapshot] = await Promise.all([
      mobile.snapshot(degraded),
      editor.snapshot(degraded),
    ]);
    assert.equal(mobile.resumedFrom, state.lastHomeEventSequence);
    assert.equal(editor.resumedFrom, state.lastHomeEventSequence);
    assert.equal(mobile.resyncRequired, false);
    assert.equal(editor.resyncRequired, false);
    assert.deepEqual(mobileSnapshot, editorSnapshot);

    const status = await cli.homeStatus(state.homeId);
    assertRuntimeParity(status, mobileSnapshot, state, 'degraded');
    assert.equal(status.eventSequence, mobile.lastSequence);
    state.lastHomeEventSequence = status.eventSequence;

    const heartbeat = await requestJson<{
      readonly leaseExpiresAt: string;
    }>(`/edges/${encodeURIComponent(state.edgeId)}/heartbeat`, {
      method: 'POST',
      bearer: state.edgeCredential,
      headers: {'X-Lumen-Edge-Id': state.edgeId},
      idempotencyKey: `rollout-heartbeat-${randomUUID()}`,
      body: {version: '0.9.0', architecture: 'linux-x64'},
    });
    assert.ok(Date.parse(heartbeat.leaseExpiresAt) > Date.now());
    assert.equal(await authorizeCloudInference(state), true);

    const isolated = await cli.homeStatus(state.isolatedHomeId);
    assert.equal(status.edge.id, state.edgeId);
    assert.equal(status.edge.state, 'online');
    assert.equal(isolated.edge.id, null);
    assert.equal(isolated.edge.state, 'unpaired');
    assert.equal(isolated.cameras.length, 0);
    assert.equal(isolated.lights.length, 0);
    assert.equal(isolated.occupancy.length, 0);
    await saveState(state);
  } finally {
    await Promise.all([edge.close(), mobile.close(), editor.close()]);
  }
  process.stdout.write(
    'rollout recovery passed (durable cloud restart, edge resume, exact outbox ack, live sequence resume)\n',
  );
}

switch (PHASE) {
  case 'bootstrap':
    await bootstrap();
    break;
  case 'offline':
    await offline();
    break;
  case 'recover':
    await recover();
    break;
  default:
    throw new Error('Expected rollout phase bootstrap, offline, or recover.');
}
