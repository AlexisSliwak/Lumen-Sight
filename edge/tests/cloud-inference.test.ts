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
    assert.equal(init?.redirect, 'error');
    return Response.json({home_id:'home-1', camera_id:'camera-1', frame_sequence:17, detections:[]});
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

test('worker replies must be opaque to logs, bounded and match the camera, frame and RTMO shape', async t => {
  const key = generateKeyPairSync('x25519').publicKey;
  const options = {endpoint:'https://worker.example/infer', edgeId:'controller',
    accessToken:'fixture', workerPublicKeyPem:String(key.export({type:'spki',format:'pem'})),
    maximumBytesPerMinute:64 * 1024 * 1024};
  for (const endpoint of ['http://worker.example','https://user@worker.example','https://worker.example?secret=1']) {
    assert.throws(() => new CloudInferenceClient({...options,endpoint}), /requires HTTPS/u);
  }
  const client = new CloudInferenceClient(options);
  const frame = {cameraId:'cam', sequence:9, capturedAtMonotonicNs:0n,
    width:640,height:640,rgb:new Uint8Array(640 * 640 * 3)};
  const infer = () => client.infer('home','cam',frame);
  const keypoint = {x:-0.25,y:20,confidence:0.96};
  const detection = {score:0.8, bounds:[-0.5,0,300,320], keypoints:Array(17).fill(keypoint)};
  const payload = {home_id:'home',camera_id:'cam',frame_sequence:9,detections:[detection]};
  let reply = Response.json(payload);
  const transport = t.mock.method(globalThis,'fetch',async () => reply);
  await assert.rejects(client.infer('home','other',frame),/selected camera/u);
  assert.equal(transport.mock.callCount(),0);
  assert.deepEqual(await infer(), [detection]);
  for (const body of [{...payload,home_id:'different'},{...payload,camera_id:'different'},
    {...payload,frame_sequence:8},{...payload,detections:Array(257).fill(null)}]) {
    reply = Response.json(body);
    await assert.rejects(infer(),/did not match/u);
  }
  for (const change of [{bounds:[0,0,0,0]}, {score:2},{keypoints:[]},
    {keypoints:Array(17).fill({...keypoint,confidence:-1})},
    {keypoints:Array(17).fill({...keypoint,x:'10'})}]) {
    reply = Response.json({...payload,detections:[{...detection,...change}]});
    await assert.rejects(infer(),/cloud (detection|pose)/u);
  }
  reply = new Response('PRIVATE DIAGNOSTIC', {headers:{'content-type':'application/json'}});
  await assert.rejects(infer(), error => error instanceof Error &&
    error.message === 'Invalid cloud inference response.');
  for (const announced of [false,true]) {
    let cancelled = false;
    reply = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(65537)); },
      cancel() {cancelled=true;},
    }),{headers:{'content-type':'application/json',...(announced ? {'content-length':'524289'} : {})}});
    await assert.rejects(infer(),/oversized/iu);
    assert.ok(cancelled);
  }
});
