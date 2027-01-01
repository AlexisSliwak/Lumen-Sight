import {createHash} from 'node:crypto';
import metadata from '../package.json' with {type: 'json'};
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
  readonly expectedHomeId?: string;
  readonly controlPlaneUrl?: string;
  readonly eventsEndpoint?: string;
  readonly pairingCode?: string;
  readonly releasedEdgeId?: string;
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
  if (claim) checkHome(options.expectedHomeId, claim.homeId);
  if (options.pairingCode && (!claim || (!explicit && claim.edgeId === options.releasedEdgeId))) {
    if (!options.controlPlaneUrl) {
      throw new Error(
        'LUMEN_CONTROL_PLANE_URL is required with LUMEN_EDGE_PAIRING_CODE.',
      );
    }
    claim = await claimEdge({
      controlPlaneUrl: options.controlPlaneUrl,
      pairingCode: options.pairingCode,
      identity: options.identity,
      ...(options.expectedHomeId !== undefined ? {expectedHomeId: options.expectedHomeId} : {}),
      version: options.version ?? metadata.version,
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
  if (!claim) {
    if (options.expectedHomeId !== undefined) {
      throw new Error('This property needs a pairing code to start its controller.');
    }
    return undefined;
  }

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
  readonly expectedHomeId?: string;
  readonly version: string;
  readonly architecture: string;
  readonly fetchImplementation?: typeof fetch;
  readonly allowInsecureTransport?: boolean;
}): Promise<EdgeCloudClaim> {
  const endpoint = new URL(options.controlPlaneUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error('Control-plane pairing URL must use HTTP or HTTPS.');
  }
  if (endpoint.username || endpoint.password) {
    throw new Error('Control-plane pairing URL cannot contain credentials.');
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
  const fields = ['lumensight-edge-claim-v2', pairingCode, options.version, options.architecture];
  if (options.expectedHomeId !== undefined) {
    checkHome(options.expectedHomeId);
    fields.push(options.expectedHomeId);
  }
  if (fields.some(value => value.includes('\0'))) throw new Error('Invalid edge pairing fields.');
  const challenge = Buffer.from(fields.join('\0'), 'utf8');
  const signature = options.identity.signChallenge(challenge);
  const idempotencyKey = createHash('sha256')
    .update(options.identity.publicKey)
    .update('\0')
    .update(pairingCode)
    .update(options.expectedHomeId ? `\0${options.expectedHomeId}` : '')
    .digest('hex');
  const request = options.fetchImplementation ?? fetch;
  const response = await request(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      pairing_code: pairingCode,
      ...(options.expectedHomeId ? {expected_home_id: options.expectedHomeId} : {}),
      version: options.version,
      architecture: options.architecture,
      public_key: options.identity.publicKey,
      signature,
    }),
  });
  const body = await claimResponse(response);
  const edgeId = stringField(body, 'edge_id');
  const homeId = stringField(body, 'home_id');
  checkHome(options.expectedHomeId, homeId);
  const edgeCredential = stringField(body, 'edge_credential');
  return {edgeId, homeId, edgeCredential};
}

async function loadClaim(secrets: SecretStore): Promise<EdgeCloudClaim | undefined> {
  try {
    const value = parseClaim(await secrets.get(claimSecretReference));
    return {
      edgeId: stringField(value, 'edgeId'),
      homeId: stringField(value, 'homeId'),
      edgeCredential: stringField(value, 'edgeCredential'),
    };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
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

function checkHome(expected: string | undefined, actual?: string): void {
  if (expected !== undefined && (
    !expected.trim() || expected !== expected.trim() || expected.includes('\0') ||
    (actual !== undefined && expected !== actual)
  )) {
    throw new Error('The controller claim does not match the selected property.');
  }
}

async function claimResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Edge claim failed with HTTP ${response.status}. Check the pairing code and property.`);
  }
  const bytes = Buffer.alloc(64 * 1024);
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing edge claim response.');
  let used = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length > bytes.length - used) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Oversized edge claim response.');
      }
      bytes.set(chunk.value, used);
      used += chunk.value.length;
    }
    // A parser error can include the credential in its input preview.
    return parseClaim(bytes.toString('utf8', 0, used));
  } finally {
    bytes.fill(0, 0, used);
    reader.releaseLock();
  }
}

function parseClaim(payload: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new Error('Invalid edge claim data.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid edge claim data.');
  }
  return Object.fromEntries(Object.entries(value));
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== 'string' || !field) {
    throw new Error(`Edge claim response is missing ${key}.`);
  }
  return field;
}

function insecureTransportAllowed(explicit?: boolean): boolean {
  return explicit ?? process.env.NODE_ENV !== 'production';
}
