import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type {PoseDetection, RawVideoFrame} from '../types.js';

export interface CloudInferenceOptions {
  readonly endpoint: string;
  readonly workerPublicKeyPem: string;
  readonly accessToken: string;
  readonly edgeId: string;
  readonly maximumBytesPerMinute?: number;
  readonly requestTimeoutMs?: number;
}

export class CloudInferenceClient {
  readonly #endpoint: URL;
  readonly #workerPublicKey: ReturnType<typeof createPublicKey>;
  readonly #accessToken: string;
  readonly #edgeId: string;
  readonly #maximumBytesPerMinute: number;
  readonly #requestTimeoutMs: number;
  #windowStartedAt = 0;
  #windowBytes = 0;

  constructor(options: CloudInferenceOptions) {
    this.#endpoint = new URL(options.endpoint);
    if (this.#endpoint.protocol !== 'https:') {
      throw new Error('Cloud inference fallback requires HTTPS.');
    }
    this.#workerPublicKey = createPublicKey(options.workerPublicKeyPem);
    if (this.#workerPublicKey.asymmetricKeyType !== 'x25519') {
      throw new Error('Cloud inference worker key must be X25519.');
    }
    this.#accessToken = options.accessToken;
    this.#edgeId = options.edgeId;
    this.#maximumBytesPerMinute = options.maximumBytesPerMinute ?? 12 * 1024 * 1024;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
  }

  async infer(
    homeId: string,
    cameraId: string,
    frame: RawVideoFrame,
  ): Promise<readonly PoseDetection[]> {
    if (frame.width !== 640 || frame.height !== 640) {
      throw new Error('Cloud inference fallback requires a normalized 640x640 frame.');
    }
    if (frame.rgb.byteLength !== frame.width * frame.height * 3) {
      throw new Error('Cloud inference fallback frame size is invalid.');
    }
    this.#consumeBandwidth(frame.rgb.length);
    const ephemeral = generateKeyPairSync('x25519');
    const shared = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: this.#workerPublicKey,
    });
    const salt = randomBytes(16);
    const key = Buffer.from(hkdfSync('sha256', shared, salt, 'lumensight-frame-v2', 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const aad = Buffer.from(`${homeId}\0${cameraId}\0${frame.sequence}`, 'utf8');
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(frame.rgb),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    try {
      const response = await fetch(this.#endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#accessToken}`,
          'x-lumen-edge-id': this.#edgeId,
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
        body: JSON.stringify({
          home_id: homeId,
          camera_id: cameraId,
          frame_sequence: frame.sequence,
          captured_at_monotonic_ns: frame.capturedAtMonotonicNs.toString(),
          width: frame.width,
          height: frame.height,
          ephemeral_public_key: ephemeral.publicKey
            .export({type: 'spki', format: 'der'})
            .toString('base64'),
          salt: salt.toString('base64'),
          nonce: nonce.toString('base64'),
          tag: tag.toString('base64'),
          ciphertext: ciphertext.toString('base64'),
        }),
        signal: AbortSignal.timeout(this.#requestTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`Cloud inference fallback failed with HTTP ${response.status}.`);
      }
      const payload = await response.json() as {readonly detections?: PoseDetection[]};
      if (!Array.isArray(payload.detections)) {
        throw new Error('Cloud inference fallback returned no pose detections.');
      }
      return payload.detections;
    } finally {
      shared.fill(0);
      salt.fill(0);
      key.fill(0);
      nonce.fill(0);
      aad.fill(0);
      tag.fill(0);
      ciphertext.fill(0);
    }
  }

  #consumeBandwidth(bytes: number): void {
    const now = Date.now();
    if (now - this.#windowStartedAt >= 60_000) {
      this.#windowStartedAt = now;
      this.#windowBytes = 0;
    }
    if (this.#windowBytes + bytes > this.#maximumBytesPerMinute) {
      throw new Error('Cloud inference fallback bandwidth limit reached.');
    }
    this.#windowBytes += bytes;
  }
}
