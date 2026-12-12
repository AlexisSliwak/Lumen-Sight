import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type {PoseDetection, RawVideoFrame} from '../types.js';

// The approved RTMO model has 17 keypoints per person. Allow coordinates
// slightly outside the image at its edges, but reject nonsensical geometry.
const maxReply = 512 * 1024;
const maxPeople = 256;
const record = (value: unknown): value is Record<string,unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const unit = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 1;
const pixel = (value: unknown): value is number =>
  typeof value === 'number' && Math.abs(value) <= 4096;

function pose(value: unknown): PoseDetection {
  if (!record(value) || !unit(value.score) || !Array.isArray(value.bounds) ||
      value.bounds.length !== 4 || !Array.isArray(value.keypoints) || value.keypoints.length !== 17) {
    throw new Error('Unexpected cloud pose shape.');
  }
  const [x0,y0,x1,y1]: unknown[] = value.bounds;
  if (!pixel(x0) || !pixel(y0) || !pixel(x1) || !pixel(y1) || x1 <= x0 || y1 <= y0) {
    throw new Error('Invalid cloud detection bounds.');
  }
  const keypoints = value.keypoints.map((key: unknown) => {
    if (!record(key) || !pixel(key.x) || !pixel(key.y) || !unit(key.confidence)) {
      throw new Error('Invalid cloud pose keypoint.');
    }
    return {x:key.x, y:key.y, confidence:key.confidence};
  });
  return {score:value.score, bounds:[x0,y0,x1,y1], keypoints};
}

async function readDetections(response: Response, home: string, camera: string, sequence: number) {
  if (!response.body || !/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '') ||
      Number(response.headers.get('content-length')) > maxReply) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Invalid or oversized cloud response.');
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxReply);
  let used = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength > maxReply - used) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Oversized cloud inference response.');
      }
      bytes.set(chunk.value, used);
      used += chunk.value.byteLength;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));
    } catch {
      throw new Error('Invalid cloud inference response.');
    }
    if (!record(payload) || payload.home_id !== home || payload.camera_id !== camera ||
        payload.frame_sequence !== sequence || !Array.isArray(payload.detections) ||
        payload.detections.length > maxPeople) {
      throw new Error('Cloud inference did not match the requested frame.');
    }
    return payload.detections.map(pose);
  } finally {
    bytes.fill(0,0,used);
    reader.releaseLock();
  }
}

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
    if (this.#endpoint.protocol !== 'https:' || this.#endpoint.username || this.#endpoint.password ||
        this.#endpoint.hash || this.#endpoint.search) {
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
    signal?: AbortSignal,
  ): Promise<readonly PoseDetection[]> {
    signal?.throwIfAborted();
    if (frame.width !== 640 || frame.height !== 640) {
      throw new Error('Cloud inference fallback requires a normalized 640x640 frame.');
    }
    if (frame.rgb.byteLength !== frame.width * frame.height * 3) {
      throw new Error('Cloud inference fallback frame size is invalid.');
    }
    if (frame.cameraId !== cameraId || !Number.isSafeInteger(frame.sequence) || frame.sequence < 0) {
      throw new Error('Cloud inference requires the selected camera and a valid frame sequence.');
    }
    this.#consumeBandwidth(frame.rgb.length);
    const response = await fetch(this.#endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${this.#accessToken}`,
        'x-lumen-edge-id': this.#edgeId,
        'content-type': 'application/json',
        'cache-control': 'no-store',
      },
      body: this.#encryptedBody(homeId, cameraId, frame),
      signal: AbortSignal.any([AbortSignal.timeout(this.#requestTimeoutMs), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Cloud inference fallback failed with HTTP ${response.status}.`);
    }
    const detections = await readDetections(response, homeId, cameraId, frame.sequence);
    signal?.throwIfAborted();
    return detections;
  }

  #encryptedBody(homeId: string, cameraId: string, frame: RawVideoFrame): string {
    const ephemeral = generateKeyPairSync('x25519');
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const aad = Buffer.from(`${homeId}\0${cameraId}\0${frame.sequence}`, 'utf8');
    const shared = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: this.#workerPublicKey,
    });
    let key: Buffer | undefined;
    let ciphertext: Buffer | undefined;
    let tag: Buffer | undefined;
    try {
      key = Buffer.from(hkdfSync('sha256', shared, salt, 'lumensight-frame-v2', 32));
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(aad);
      ciphertext = cipher.update(frame.rgb);
      // AES-GCM has no buffered tail. Finalize before reading the authentication tag.
      cipher.final();
      tag = cipher.getAuthTag();
      return JSON.stringify({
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
      });
    } finally {
      shared.fill(0);
      salt.fill(0);
      key?.fill(0);
      nonce.fill(0);
      aad.fill(0);
      tag?.fill(0);
      ciphertext?.fill(0);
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
