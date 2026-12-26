import assert from 'node:assert/strict';
import {generateKeyPairSync, sign, type KeyObject} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type WebSocket from 'ws';
import {EdgeEnvelope} from '../../shared/generated/lumen_v2.js';
import {generateTotp} from '../security.js';

export async function registerOwner(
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

export function authenticated(
  accessToken: string,
  idempotencyKey?: string,
): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    ...(idempotencyKey ? {'idempotency-key': idempotencyKey} : {}),
  };
}

export function collectSocketMessages(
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

export function collectBinaryEdgeEnvelopes(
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

export function edgeClaimProof(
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

export function edgeReleaseAttestation(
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
