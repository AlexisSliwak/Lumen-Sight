import assert from 'node:assert/strict';
import type {FastifyInstance} from 'fastify';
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
