import {createHash} from 'node:crypto';
import type {DeviceIdentity} from './device-identity.js';
import type {SecretStore} from './secret-store.js';

const claimSecretReference = 'cloud-edge-claim';

export interface EdgeCloudClaim {
  readonly edgeId: string;
  readonly homeId: string;
  readonly edgeCredential: string;
}

export interface EdgeCloudConfiguration extends EdgeCloudClaim {
  readonly eventsEndpoint: string;
}

export async function resolveEdgeCloudConfiguration(options: {
  readonly secrets: SecretStore;
  readonly identity: DeviceIdentity;
  readonly controlPlaneUrl?: string;
  readonly eventsEndpoint?: string;
  readonly pairingCode?: string;
  readonly edgeId?: string;
  readonly edgeCredential?: string;
  readonly version?: string;
  readonly architecture?: string;
  readonly fetchImplementation?: typeof fetch;
  readonly allowInsecureTransport?: boolean;
}): Promise<EdgeCloudConfiguration | undefined> {
  const explicit =
    options.edgeId && options.edgeCredential
      ? {
          edgeId: options.edgeId,
          homeId: '',
          edgeCredential: options.edgeCredential,
        }
      : undefined;
  if ((options.edgeId && !options.edgeCredential) ||
      (!options.edgeId && options.edgeCredential)) {
    throw new Error(
      'LUMEN_EDGE_ID and LUMEN_EDGE_SESSION_TOKEN must be configured together.',
    );
  }

  let claim = explicit ?? await loadClaim(options.secrets);
  if (options.pairingCode && !claim) {
    if (!options.controlPlaneUrl) {
      throw new Error(
        'LUMEN_CONTROL_PLANE_URL is required with LUMEN_EDGE_PAIRING_CODE.',
      );
    }
    claim = await claimEdge({
      controlPlaneUrl: options.controlPlaneUrl,
      pairingCode: options.pairingCode,
      identity: options.identity,
      version: options.version ?? '0.9.0',
      architecture: options.architecture ?? process.arch,
      ...(options.fetchImplementation
        ? {fetchImplementation: options.fetchImplementation}
        : {}),
      ...(options.allowInsecureTransport !== undefined
        ? {allowInsecureTransport: options.allowInsecureTransport}
        : {}),
    });
    await options.secrets.set(claimSecretReference, JSON.stringify(claim));
  }
  if (!claim) return undefined;

  const eventsEndpoint =
    options.eventsEndpoint ??
    (options.controlPlaneUrl
      ? eventsUrl(options.controlPlaneUrl)
      : undefined);
  if (!eventsEndpoint) {
    throw new Error(
      'LUMEN_CLOUD_EDGE_URL or LUMEN_CONTROL_PLANE_URL is required for a paired edge.',
    );
  }
  const eventsUrlValue = new URL(eventsEndpoint);
  if (!['ws:', 'wss:'].includes(eventsUrlValue.protocol)) {
    throw new Error('Cloud edge event URL must use WS or WSS.');
  }
  if (
    eventsUrlValue.protocol !== 'wss:' &&
    !insecureTransportAllowed(options.allowInsecureTransport)
  ) {
    throw new Error('Production cloud edge event URL must use WSS.');
  }
  return {...claim, eventsEndpoint};
}

export async function claimEdge(options: {
  readonly controlPlaneUrl: string;
  readonly pairingCode: string;
  readonly identity: DeviceIdentity;
  readonly version: string;
  readonly architecture: string;
  readonly fetchImplementation?: typeof fetch;
  readonly allowInsecureTransport?: boolean;
}): Promise<EdgeCloudClaim> {
  const endpoint = new URL(options.controlPlaneUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error('Control-plane pairing URL must use HTTP or HTTPS.');
  }
  if (
    endpoint.protocol !== 'https:' &&
    !insecureTransportAllowed(options.allowInsecureTransport)
  ) {
    throw new Error('Production control-plane pairing must use HTTPS.');
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/u, '')}/api/v2/edges/claim`;
  endpoint.search = '';
  endpoint.hash = '';
  const pairingCode = options.pairingCode.trim().toUpperCase();
  if (!pairingCode) throw new Error('Pairing code is required.');
  const challenge = Buffer.from(
    `lumensight-edge-claim-v2\0${pairingCode}\0${options.version}\0${options.architecture}`,
    'utf8',
  );
  const signature = options.identity.signChallenge(challenge);
  const idempotencyKey = createHash('sha256')
    .update(options.identity.publicKey)
    .update('\0')
    .update(pairingCode)
    .digest('hex');
  const request = options.fetchImplementation ?? fetch;
  const response = await request(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      pairing_code: pairingCode,
      version: options.version,
      architecture: options.architecture,
      public_key: options.identity.publicKey,
      signature,
    }),
  });
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(
      `Edge claim failed with HTTP ${response.status}: ${errorMessage(body)}`,
    );
  }
  const edgeId = stringField(body, 'edge_id');
  const homeId = stringField(body, 'home_id');
  const edgeCredential = stringField(body, 'edge_credential');
  return {edgeId, homeId, edgeCredential};
}

async function loadClaim(secrets: SecretStore): Promise<EdgeCloudClaim | undefined> {
  try {
    const value = JSON.parse(
      await secrets.get(claimSecretReference),
    ) as Record<string, unknown>;
    return {
      edgeId: stringField(value, 'edgeId'),
      homeId: stringField(value, 'homeId'),
      edgeCredential: stringField(value, 'edgeCredential'),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function eventsUrl(controlPlaneUrl: string): string {
  const value = new URL(controlPlaneUrl);
  value.protocol = value.protocol === 'https:' ? 'wss:' : 'ws:';
  value.pathname = `${value.pathname.replace(/\/$/u, '')}/api/v2/events`;
  value.search = '';
  value.hash = '';
  return value.toString();
}

function stringField(value: Record<string, unknown>, key: string): string {
  const result = value[key];
  if (typeof result !== 'string' || !result) {
    throw new Error(`Edge claim response is missing ${key}.`);
  }
  return result;
}

function errorMessage(value: Record<string, unknown>): string {
  const error = value.error;
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string') return message;
  }
  return 'pairing was rejected';
}

function insecureTransportAllowed(explicit?: boolean): boolean {
  return explicit ?? process.env.NODE_ENV !== 'production';
}
