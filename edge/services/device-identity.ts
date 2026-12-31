import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import type {SecretStore} from './secret-store.js';

export class DeviceIdentity {
  readonly publicKey: string;
  readonly #privateKey: KeyObject;
  readonly #rawPublicKey: string;
  readonly #fingerprint: string;

  private constructor(publicKey: string, privateKey: KeyObject) {
    this.publicKey = publicKey;
    this.#privateKey = privateKey;
    const rawBytes = createPublicKey(publicKey)
      .export({type: 'spki', format: 'der'})
      .subarray(-32);
    this.#rawPublicKey = rawBytes.toString('base64url');
    this.#fingerprint = createHash('sha256').update(rawBytes).digest('hex');
  }

  static async loadOrCreate(
    secrets: SecretStore,
    reference = 'edge-device-identity',
  ): Promise<DeviceIdentity> {
    try {
      const encoded = JSON.parse(await secrets.get(reference)) as {
        readonly publicKey: string;
        readonly privateKey: string;
      };
      const privateKey = createPrivateKey(encoded.privateKey);
      return new DeviceIdentity(encoded.publicKey, privateKey);
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof Error && !('code' in error && error.code === 'ENOENT'))
      ) {
        throw error;
      }
      const generated = generateKeyPairSync('ed25519', {
        publicKeyEncoding: {type: 'spki', format: 'pem'},
        privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
      });
      await secrets.set(reference, JSON.stringify({
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
      }));
      return new DeviceIdentity(generated.publicKey, createPrivateKey(generated.privateKey));
    }
  }

  signChallenge(challenge: Uint8Array): string {
    if (challenge.length < 16 || challenge.length > 4096) {
      throw new Error('Pairing challenge must contain 16 to 4096 bytes.');
    }
    return sign(null, challenge, this.#privateKey).toString('base64url');
  }

  rawPublicKey(): string {
    return this.#rawPublicKey;
  }

  fingerprint(): string {
    return this.#fingerprint;
  }
}
