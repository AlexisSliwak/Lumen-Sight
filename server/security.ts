import {
  argon2,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
  type Argon2Parameters,
} from 'node:crypto';
import type {AuthTokens} from '../shared/contracts.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ACCESS_TOKEN_SECONDS = 15 * 60;
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;

export interface PasswordHash {
  readonly algorithm: 'argon2id';
  readonly salt: string;
  readonly digest: string;
  readonly memory: number;
  readonly passes: number;
  readonly parallelism: number;
}

/** Keep password derivation serial without occupying a control-state writer. */
export class PasswordWork {
  #tail: Promise<void> = Promise.resolve();

  constructor(private readonly implementation = {hash: hashPassword, verify: verifyPassword}) {}

  hash(password: string): Promise<PasswordHash> {
    return this.#run(() => this.implementation.hash(password));
  }

  verify(password: string, stored: PasswordHash): Promise<boolean> {
    return this.#run(() => this.implementation.verify(password, stored));
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

export function samePasswordHash(left: PasswordHash, right: PasswordHash): boolean {
  return left.algorithm === right.algorithm && left.salt === right.salt &&
    left.digest === right.digest && left.memory === right.memory &&
    left.passes === right.passes && left.parallelism === right.parallelism;
}

export interface AccessClaims {
  readonly subject: string;
  readonly sessionId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

function encodeBase32(value: Uint8Array): string {
  let bits = 0;
  let accumulator = 0;
  let output = '';
  for (const byte of value) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(accumulator >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(accumulator << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(value: string): Buffer {
  let bits = 0;
  let accumulator = 0;
  const bytes: number[] = [];
  for (const character of value.toUpperCase().replace(/=+$/u, '')) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index < 0) throw new Error('Invalid base32 value.');
    accumulator = (accumulator << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((accumulator >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function constantTimeTextEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

function derivePassword(parameters: Argon2Parameters): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', parameters, (error, digest) => {
      if (error) reject(error);
      else resolve(digest);
    });
  });
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  if (password.length < 12) {
    throw new Error('Password must contain at least 12 characters.');
  }
  const salt = randomBytes(16);
  const memory = 19_456;
  const passes = 3;
  const parallelism = 2;
  const digest = await derivePassword({
    message: password,
    nonce: salt,
    parallelism,
    tagLength: 32,
    memory,
    passes,
  });
  return {
    algorithm: 'argon2id',
    salt: salt.toString('base64url'),
    digest: digest.toString('base64url'),
    memory,
    passes,
    parallelism,
  };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const digest = await derivePassword({
    message: password,
    nonce: Buffer.from(stored.salt, 'base64url'),
    parallelism: stored.parallelism,
    tagLength: 32,
    memory: stored.memory,
    passes: stored.passes,
  });
  return constantTimeTextEqual(digest.toString('base64url'), stored.digest);
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('base64url');
}

export function createTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

function secretEncryptionKey(signingSecret: string): Buffer {
  return createHash('sha256')
    .update('lumensight-control-secret-v1\0')
    .update(signingSecret)
    .digest();
}

export function sealSecret(value: string, signingSecret: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    secretEncryptionKey(signingSecret),
    nonce,
  );
  const ciphertext = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  return [
    'v1',
    nonce.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

export function openSecret(value: string, signingSecret: string): string {
  const [version, nonce, tag, ciphertext, extra] = value.split('.');
  if (version !== 'v1' || !nonce || !tag || !ciphertext || extra) {
    throw new Error('Invalid encrypted secret.');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    secretEncryptionKey(signingSecret),
    Buffer.from(nonce, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export function generateTotp(
  secret: string,
  unixMilliseconds = Date.now(),
): string {
  const counter = Math.floor(unixMilliseconds / 30_000);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', decodeBase32(secret))
    .update(message)
    .digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotp(
  secret: string,
  code: string,
  unixMilliseconds = Date.now(),
): boolean {
  return [-1, 0, 1].some((window) =>
    constantTimeTextEqual(
      generateTotp(secret, unixMilliseconds + window * 30_000),
      code,
    ),
  );
}

export function createRecoveryCodes(count = 8): readonly string[] {
  return Array.from({length: count}, () => {
    const value = randomBytes(10).toString('hex').toUpperCase();
    return `${value.slice(0, 5)}-${value.slice(5, 10)}-${value.slice(10, 15)}-${value.slice(15)}`;
  });
}

function signPayload(payload: string, signingSecret: string): string {
  return createHmac('sha256', signingSecret).update(payload).digest('base64url');
}

export function createAccessToken(
  userId: string,
  sessionId: string,
  signingSecret: string,
  now = Date.now(),
): {readonly token: string; readonly expiresAt: string} {
  const claims: AccessClaims = {
    subject: userId,
    sessionId,
    issuedAt: Math.floor(now / 1000),
    expiresAt: Math.floor(now / 1000) + ACCESS_TOKEN_SECONDS,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return {
    token: `${payload}.${signPayload(payload, signingSecret)}`,
    expiresAt: new Date(claims.expiresAt * 1000).toISOString(),
  };
}

export function verifyAccessToken(
  token: string,
  signingSecret: string,
  now = Date.now(),
): AccessClaims | undefined {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return undefined;
  if (!constantTimeTextEqual(signPayload(payload, signingSecret), signature)) {
    return undefined;
  }
  try {
    const claims = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as Partial<AccessClaims>;
    if (
      typeof claims.subject !== 'string' ||
      typeof claims.sessionId !== 'string' ||
      typeof claims.issuedAt !== 'number' ||
      typeof claims.expiresAt !== 'number' ||
      claims.expiresAt <= Math.floor(now / 1000)
    ) {
      return undefined;
    }
    return claims as AccessClaims;
  } catch {
    return undefined;
  }
}

export function createRefreshToken(): {
  readonly token: string;
  readonly hash: string;
  readonly expiresAt: string;
} {
  const token = randomBytes(48).toString('base64url');
  return {
    token,
    hash: sha256(token),
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_SECONDS * 1000).toISOString(),
  };
}

export function issueTokens(
  userId: string,
  sessionId: string,
  signingSecret: string,
): {
  readonly tokens: AuthTokens;
  readonly refreshHash: string;
} {
  const access = createAccessToken(userId, sessionId, signingSecret);
  const refresh = createRefreshToken();
  return {
    tokens: {
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: refresh.token,
      refreshTokenExpiresAt: refresh.expiresAt,
    },
    refreshHash: refresh.hash,
  };
}

export function randomUserCode(): string {
  const value = randomBytes(4).toString('hex').toUpperCase();
  return `${value.slice(0, 4)}-${value.slice(4)}`;
}

export function redactSecrets(value: unknown): unknown {
  const secretPattern =
    /password|secret|token|authorization|credential|camera_url|rtsp|private_key/iu;
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      secretPattern.test(key) ? '[REDACTED]' : redactSecrets(entry),
    ]),
  );
}
