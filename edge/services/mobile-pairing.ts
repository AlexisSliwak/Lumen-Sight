import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from 'node:crypto';
import type {DeviceIdentity} from './device-identity.js';
import type {EdgeStore} from './store.js';

const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const codeAlphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const MOBILE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface MobileSessionSummary {
  readonly sessionId: string;
  readonly deviceFingerprint: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
  readonly active: boolean;
}

export class MobilePairingAuthority {
  readonly #store: EdgeStore;
  readonly #identity: DeviceIdentity;
  readonly #sessionTtlMs: number;

  constructor(
    store: EdgeStore,
    identity: DeviceIdentity,
    options: {readonly sessionTtlMs?: number} = {},
  ) {
    this.#store = store;
    this.#identity = identity;
    this.#sessionTtlMs = options.sessionTtlMs ?? MOBILE_SESSION_TTL_MS;
    if (!Number.isSafeInteger(this.#sessionTtlMs) || this.#sessionTtlMs <= 0) {
      throw new Error('Mobile session TTL must be a positive integer.');
    }
  }

  create(
    homeId: string,
    advertisedEndpoint: string,
    now = Date.now(),
  ): {
    readonly pairingId: string;
    readonly pairingCode: string;
    readonly expiresAt: number;
    readonly edgeFingerprint: string;
  } {
    if (!this.#store.home(homeId)) throw new Error(`Unknown home: ${homeId}`);
    const endpoint = secureEndpoint(advertisedEndpoint);
    const pairingId = randomUUID();
    const pairingCode = readableCode();
    const expiresAt = now + 5 * 60 * 1000;
    this.#store.createMobilePairing({
      id: pairingId,
      homeId,
      codeHash: digest(pairingCode),
      challenge: randomBytes(32).toString('base64url'),
      endpoint,
      expiresAt,
    });
    return {
      pairingId,
      pairingCode,
      expiresAt,
      edgeFingerprint: this.#identity.fingerprint(),
    };
  }

  challenge(
    homeId: string,
    pairingCode: string,
    devicePublicKey: string,
    now = Date.now(),
  ): {
    readonly pairingId: string;
    readonly challenge: string;
    readonly edgePublicKey: string;
    readonly edgeFingerprint: string;
    readonly expiresAt: number;
  } {
    validateRawEd25519PublicKey(devicePublicKey);
    const pairing = this.#store.bindMobilePairing(
      homeId,
      digest(normalizeCode(pairingCode)),
      devicePublicKey,
      now,
    );
    if (!pairing) throw new Error('Mobile pairing code is invalid or expired.');
    return {
      pairingId: pairing.id,
      challenge: pairing.challenge,
      edgePublicKey: this.#identity.rawPublicKey(),
      edgeFingerprint: this.#identity.fingerprint(),
      expiresAt: pairing.expiresAt,
    };
  }

  claim(options: {
    readonly pairingId: string;
    readonly homeId: string;
    readonly devicePublicKey: string;
    readonly signature: string;
    readonly now?: number;
  }): {
    readonly endpoint: string;
    readonly accessToken: string;
    readonly edgeFingerprint: string;
    readonly expiresAt: number;
  } {
    const publicKey = validateRawEd25519PublicKey(options.devicePublicKey);
    const signature = decodeExact(options.signature, 64, 'signature');
    const now = options.now ?? Date.now();
    const pairing = this.#store.mobilePairingForClaim(
      options.pairingId,
      options.homeId,
      options.devicePublicKey,
      now,
    );
    if (!pairing) throw new Error('Mobile pairing is invalid, expired, or consumed.');
    const message = Buffer.from(
      [
        'lumensight-mobile-pair-v2',
        pairing.id,
        pairing.homeId,
        pairing.challenge,
      ].join('\0'),
      'utf8',
    );
    if (!verify(null, message, publicKey, signature)) {
      throw new Error('Mobile device proof is invalid.');
    }
    const accessToken = randomBytes(48).toString('base64url');
    const expiresAt = now + this.#sessionTtlMs;
    const consumed = this.#store.consumeMobilePairing({
      pairingId: options.pairingId,
      homeId: options.homeId,
      devicePublicKey: options.devicePublicKey,
      sessionId: randomUUID(),
      tokenHash: digest(accessToken),
      now,
      expiresAt,
    });
    if (!consumed) throw new Error('Mobile pairing was already consumed.');
    return {
      endpoint: consumed.endpoint,
      accessToken,
      edgeFingerprint: this.#identity.fingerprint(),
      expiresAt,
    };
  }

  authorize(accessToken: string, now = Date.now()): string | undefined {
    return this.#store.mobileSessionHome(digest(accessToken), now);
  }

  sessions(homeId: string, now = Date.now()): MobileSessionSummary[] {
    if (!this.#store.home(homeId)) throw new Error(`Unknown home: ${homeId}`);
    return this.#store.mobileSessions(homeId).map((session) => ({
      sessionId: session.id,
      deviceFingerprint: digest(session.devicePublicKey),
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      ...(session.revokedAt === undefined
        ? {}
        : {revokedAt: session.revokedAt}),
      active: session.revokedAt === undefined && session.expiresAt > now,
    }));
  }

  revoke(
    homeId: string,
    sessionId: string,
    now = Date.now(),
  ): MobileSessionSummary | undefined {
    if (!this.#store.home(homeId)) throw new Error(`Unknown home: ${homeId}`);
    const session = this.#store.revokeMobileSession(homeId, sessionId, now);
    if (!session) return undefined;
    return {
      sessionId: session.id,
      deviceFingerprint: digest(session.devicePublicKey),
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      revokedAt: session.revokedAt ?? now,
      active: false,
    };
  }
}

function validateRawEd25519PublicKey(value: string): ReturnType<typeof createPublicKey> {
  const raw = decodeExact(value, 32, 'device_public_key');
  const key = createPublicKey({
    key: Buffer.concat([ed25519SpkiPrefix, raw]),
    format: 'der',
    type: 'spki',
  });
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Device public key must be Ed25519.');
  }
  return key;
}

function decodeExact(value: string, length: number, label: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/u.test(value) || value.includes('=')) {
    throw new Error(`${label} must be unpadded base64url.`);
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== length || decoded.toString('base64url') !== value) {
    throw new Error(`${label} has an invalid length or encoding.`);
  }
  return decoded;
}

function readableCode(): string {
  const entropy = randomBytes(8);
  const characters = Array.from(
    entropy,
    (value) => codeAlphabet[value % codeAlphabet.length]!,
  ).join('');
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}

function normalizeCode(value: string): string {
  const code = value.trim().toUpperCase();
  if (!/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/u.test(code)) {
    throw new Error('Mobile pairing code is invalid or expired.');
  }
  return code;
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function secureEndpoint(value: string): string {
  const endpoint = new URL(value);
  if (
    endpoint.protocol !== 'https:' ||
    !endpoint.hostname ||
    endpoint.username ||
    endpoint.password ||
    (endpoint.pathname !== '' && endpoint.pathname !== '/') ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error('Advertised mobile edge endpoint must be a clean HTTPS URL.');
  }
  endpoint.pathname = '';
  return endpoint.toString().replace(/\/$/u, '');
}
