import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from 'node:crypto';
import test from 'node:test';
import {CloudInferenceClient} from '../services/cloud-inference.js';

test('cloud fallback encrypts one normalized frame directly to the worker', async () => {
  const worker = generateKeyPairSync('x25519');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls += 1;
    assert.equal(String(input), 'https://worker.example/api/v2/infer');
    assert.equal(init?.method, 'POST');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer edge-credential');
    assert.equal(headers.get('x-lumen-edge-id'), 'edge-1');
    const envelope = JSON.parse(String(init?.body)) as {
      home_id: string;
      camera_id: string;
      frame_sequence: number;
      ephemeral_public_key: string;
      salt: string;
      nonce: string;
      tag: string;
      ciphertext: string;
    };
    const ephemeral = createPublicKey({
      key: Buffer.from(envelope.ephemeral_public_key, 'base64'),
      type: 'spki',
      format: 'der',
    });
    const shared = diffieHellman({
      privateKey: worker.privateKey,
      publicKey: ephemeral,
    });
    const key = Buffer.from(
      hkdfSync(
        'sha256',
        shared,
        Buffer.from(envelope.salt, 'base64'),
        'lumensight-frame-v2',
        32,
      ),
    );
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(envelope.nonce, 'base64'),
    );
    decipher.setAAD(
      Buffer.from(
        `${envelope.home_id}\0${envelope.camera_id}\0${envelope.frame_sequence}`,
        'utf8',
      ),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]);
    assert.equal(plaintext.length, 640 * 640 * 3);
    assert.equal(plaintext.every((value) => value === 7), true);
    plaintext.fill(0);
    key.fill(0);
    shared.fill(0);
    return Response.json({detections: []});
  };
  try {
    const client = new CloudInferenceClient({
      endpoint: 'https://worker.example/api/v2/infer',
      workerPublicKeyPem: worker.publicKey.export({
        type: 'spki',
        format: 'pem',
      }) as string,
      accessToken: 'edge-credential',
      edgeId: 'edge-1',
    });
    const detections = await client.infer('home-1', 'camera-1', {
      cameraId: 'camera-1',
      sequence: 17,
      capturedAtMonotonicNs: 123n,
      width: 640,
      height: 640,
      rgb: new Uint8Array(640 * 640 * 3).fill(7),
    });
    assert.deepEqual(detections, []);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('cloud fallback rejects non-RTMO shapes before transmitting', async () => {
  const worker = generateKeyPairSync('x25519');
  const client = new CloudInferenceClient({
    endpoint: 'https://worker.example/api/v2/infer',
    workerPublicKeyPem: worker.publicKey.export({
      type: 'spki',
      format: 'pem',
    }) as string,
    accessToken: 'edge-credential',
    edgeId: 'edge-1',
  });
  await assert.rejects(
    client.infer('home-1', 'camera-1', {
      cameraId: 'camera-1',
      sequence: 1,
      capturedAtMonotonicNs: 1n,
      width: 1,
      height: 1,
      rgb: new Uint8Array(3),
    }),
    /normalized 640x640 frame/,
  );
});
