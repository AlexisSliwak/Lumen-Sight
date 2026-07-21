import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import type {SecretStore} from './secret-store.js';

export class DeviceIdentity {
  readonly publicKey: string;
  readonly #privateKey: string;

  private constructor(publicKey: string, privateKey: string) {
    this.publicKey = publicKey;
    this.#privateKey = privateKey;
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
      createPrivateKey(encoded.privateKey);
      return new DeviceIdentity(encoded.publicKey, encoded.privateKey);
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
      return new DeviceIdentity(generated.publicKey, generated.privateKey);
    }
  }

  signChallenge(challenge: Uint8Array): string {
    if (challenge.length < 16 || challenge.length > 4096) {
      throw new Error('Pairing challenge must contain 16 to 4096 bytes.');
    }
    return sign(null, challenge, createPrivateKey(this.#privateKey))
      .toString('base64url');
  }

  rawPublicKey(): string {
    return createPublicKey(this.publicKey)
      .export({type: 'spki', format: 'der'})
      .subarray(-32)
      .toString('base64url');
  }

  fingerprint(): string {
    return createHash('sha256')
      .update(Buffer.from(this.rawPublicKey(), 'base64url'))
      .digest('hex');
  }
}
