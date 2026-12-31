import {
  createHash,
  createPrivateKey,
} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {once} from 'node:events';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {availableParallelism} from 'node:os';
import * as onnx from 'onnxruntime-node';
import {decryptFrame} from './frame-crypto.js';
import {AdmissionError, WorkerAdmission} from './admission.js';
import {InputPool} from './input-pool.js';
import {workerListener} from './listener.js';
import {OnnxSession} from './onnx-providers.js';
import {createWorkerServer} from './server.js';
import {
  decodeRtmoOutputs,
  prepareRtmoInput,
  RTMO_INPUT_EXTENT,
} from './rtmo.js';

interface EncryptedFrame {
  readonly home_id: string;
  readonly camera_id: string;
  readonly frame_sequence: number;
  readonly width: number;
  readonly height: number;
  readonly ephemeral_public_key: string;
  readonly salt: string;
  readonly nonce: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface WorkerContext {
  readonly session: OnnxSession;
  readonly inputs: InputPool;
  readonly inputName: string;
  readonly privateKey: ReturnType<typeof createPrivateKey>;
  readonly authorizationUrl: URL;
  readonly internalSecret: string;
  readonly maximumBody: number;
  readonly authorizationTimeout: number;
  readonly ioAdmission: WorkerAdmission;
  readonly admission: WorkerAdmission;
}

const modelHash =
  'd0703d40d19f3921da51ae725402d5fdae4d2478c7442072d3101bd396f370d8';

async function main(stop: AbortSignal): Promise<void> {
  const modelPath = required('LUMEN_RTMO_MODEL_PATH');
  const actualHash = await sha256File(modelPath);
  if (actualHash !== modelHash) {
    throw new Error(`RTMO model SHA-256 mismatch (expected ${modelHash}, got ${actualHash}).`);
  }
  if (stop.aborted) return;
  const privateKey = createPrivateKey(required('LUMEN_WORKER_X25519_PRIVATE_KEY'));
  if (privateKey.asymmetricKeyType !== 'x25519') {
    throw new Error('LUMEN_WORKER_X25519_PRIVATE_KEY must be an X25519 private key.');
  }
  const session = await OnnxSession.create(onnx, modelPath, {
    graphOptimizationLevel: 'all',
    // Match the edge's bounded CPU pool for the same single-frame RTMO graph.
    intraOpNumThreads: Math.min(4, availableParallelism()),
    interOpNumThreads: 1,
  });
  try {
    if (!stop.aborted) await serve(session, privateKey, stop);
  } finally {
    await session.release();
  }
}

async function serve(
  session: OnnxSession,
  privateKey: ReturnType<typeof createPrivateKey>,
  stop: AbortSignal,
): Promise<void> {
  const inputName = session.inputNames[0];
  if (!inputName) throw new Error('RTMO model exposes no input tensor.');
  const maxConcurrent = positiveInteger('LUMEN_WORKER_MAX_CONCURRENT', 2);
  const maxRate = positiveInteger('LUMEN_WORKER_MAX_REQUESTS_PER_EDGE_MINUTE', 600);
  const inputs = new InputPool(
    RTMO_INPUT_EXTENT * RTMO_INPUT_EXTENT * 3,
    Math.max(2, maxConcurrent),
  );
  // Compile a GPU graph before listening, so no request waits for it.
  await session.warmUp({[inputName]: rtmoTensor(new Float32Array(RTMO_INPUT_EXTENT * RTMO_INPUT_EXTENT * 3))});
  if (stop.aborted) return;
  const authorizationUrl = new URL(required('LUMEN_CONTROL_PLANE_AUTHORIZE_URL'));
  if (authorizationUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
    throw new Error('Inference authorization endpoint must use HTTPS in production.');
  }
  const internalSecret = required('LUMEN_INFERENCE_WORKER_SECRET');
  const maximumBody = positiveInteger(
    'LUMEN_WORKER_MAX_BODY_BYTES',
    20 * 1024 * 1024,
  );
  const authorizationTimeout = positiveInteger(
    'LUMEN_WORKER_AUTHORIZATION_TIMEOUT_MS',
    5_000,
  );
  // Separate I/O + authorization admission from narrow ONNX compute slots so
  // slow WAN uploads and auth round-trips never starve the inference engine.
  const ioAdmission = new WorkerAdmission(
    positiveInteger('LUMEN_WORKER_MAX_IO_CONCURRENT', Math.max(16, maxConcurrent * 8)),
    maxRate,
  );
  const admission = new WorkerAdmission(maxConcurrent, maxRate);
  const context: WorkerContext = {
    session, inputs, inputName, privateKey, authorizationUrl, internalSecret, maximumBody,
    authorizationTimeout, ioAdmission, admission,
  };
  const {server, close} = createWorkerServer((request, response, deadline) =>
    handle(request, response, context, deadline),
  );
  server.requestTimeout = positiveInteger('LUMEN_WORKER_REQUEST_TIMEOUT_MS', 20_000);
  server.headersTimeout = positiveInteger('LUMEN_WORKER_HEADERS_TIMEOUT_MS', 10_000);
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  const {host, port} = workerListener();
  server.listen(port, host);
  await once(server, 'listening');
  process.stdout.write(`LumenSight memory-only inference worker listening on ${host}:${port}.\n`);
  if (!stop.aborted) await once(stop, 'abort');
  await close();
}

function rtmoTensor(input: Float32Array): onnx.Tensor {
  return new onnx.Tensor('float32', input, [1, 3, RTMO_INPUT_EXTENT, RTMO_INPUT_EXTENT]);
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  context: WorkerContext,
  deadline: AbortSignal,
): Promise<void> {
  const {
    session, inputs, inputName, privateKey, authorizationUrl, internalSecret, maximumBody,
    authorizationTimeout, ioAdmission, admission,
  } = context;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('pragma', 'no-cache');
  let releaseIo: (() => void) | undefined;
  let releaseCompute: (() => void) | undefined;
  try {
    if (request.url === '/health/live') return send(response, 200, {status: 'ok'});
    if (request.method !== 'POST' || request.url !== '/api/v2/infer') {
      return send(response, 404, {error: 'not_found'});
    }
    releaseIo = ioAdmission.acquire();
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maximumBody) {
      throw new Error('Encrypted frame exceeds the worker limit.');
    }
    const edgeCredential = bearer(request);
    const edgeId = header(request, 'x-lumen-edge-id');
    const encodedBody = await body(request, maximumBody);
    let encrypted: EncryptedFrame;
    try {
      encrypted = JSON.parse(encodedBody.toString('utf8')) as EncryptedFrame;
    } finally {
      encodedBody.fill(0);
    }
    validateFrame(encrypted);
    await authorize(
      authorizationUrl,
      internalSecret,
      edgeCredential,
      edgeId,
      encrypted.home_id,
      encrypted.camera_id,
      AbortSignal.any([deadline, AbortSignal.timeout(authorizationTimeout)]),
    );
    deadline.throwIfAborted();
    admission.chargeAuthorizedEdge(edgeId);
    releaseCompute = admission.acquire();
    const rgb = decryptFrame(encrypted, privateKey);
    try {
      if (rgb.length !== encrypted.width * encrypted.height * 3) {
        throw new Error('Decrypted RGB frame size does not match dimensions.');
      }
      const input = inputs.acquire();
      try {
        prepareRtmoInput(rgb, encrypted.width, encrypted.height, input);
        const outputs = await session.run({[inputName]: rtmoTensor(input)});
        const detections = decodeRtmoOutputs(
          outputs,
        );
        return send(response, 200, {
          home_id: encrypted.home_id, camera_id: encrypted.camera_id,
          frame_sequence: encrypted.frame_sequence, detections,
        });
      } finally {
        inputs.release(input);
      }
    } finally {
      rgb.fill(0);
    }
  } catch (error) {
    if (error instanceof AdmissionError) {
      response.setHeader('retry-after', error.status === 429 ? '60' : '1');
      return send(response, error.status, {
        error: error.code,
        message: error.message,
      });
    }
    const unauthorized =
      error instanceof Error && error.message === 'not_authorized';
    return send(response, unauthorized ? 403 : 400, {
      error: unauthorized ? 'not_authorized' : 'inference_failed',
      message: unauthorized
        ? 'Cloud inference is not authorized for this camera.'
        : error instanceof Error
          ? error.message
          : 'Inference failed.',
    });
  } finally {
    releaseCompute?.();
    releaseIo?.();
  }
}

async function authorize(
  url: URL,
  internalSecret: string,
  edgeCredential: string,
  edgeId: string,
  homeId: string,
  cameraId: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${internalSecret}`,
      'content-type': 'application/json',
      'x-lumen-edge-id': edgeId,
      'x-lumen-edge-credential': edgeCredential,
      'cache-control': 'no-store',
    },
    body: JSON.stringify({homeId, cameraId, edgeId}),
    signal,
  });
  if (!response.ok) throw new Error('not_authorized');
  const result = await response.json() as {readonly allowed?: boolean};
  if (result.allowed !== true) throw new Error('not_authorized');
}

function validateFrame(frame: EncryptedFrame): void {
  if (
    !frame ||
    typeof frame.home_id !== 'string' ||
    typeof frame.camera_id !== 'string' ||
    !Number.isSafeInteger(frame.frame_sequence) ||
    !Number.isInteger(frame.width) ||
    !Number.isInteger(frame.height) ||
    frame.width < 1 ||
    frame.height < 1 ||
    frame.width !== RTMO_INPUT_EXTENT ||
    frame.height !== RTMO_INPUT_EXTENT
  ) {
    throw new Error('Encrypted frame metadata must describe one 640x640 RTMO input.');
  }
}

function bearer(request: IncomingMessage): string {
  const value = request.headers.authorization;
  if (!value?.startsWith('Bearer ') || value.length <= 7) {
    throw new Error('not_authorized');
  }
  return value.slice(7);
}

function header(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  if (typeof value !== 'string' || !value) throw new Error('not_authorized');
  return value;
}

async function body(request: IncomingMessage, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of request) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += value.length;
      if (length > maximum) {
        value.fill(0);
        throw new Error('Encrypted frame exceeds the worker limit.');
      }
      chunks.push(value);
    }
    if (chunks.length === 1) {
      // Detach ownership from chunks so finally does not zero the returned buffer.
      return chunks.pop()!;
    }
    return Buffer.concat(chunks, length);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status;
  response.end(JSON.stringify(value));
}

async function sha256File(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

const stop = new AbortController();
process.on('SIGINT', () => stop.abort());
process.on('SIGTERM', () => stop.abort());

main(stop.signal).catch((error: unknown) => {
  process.stderr.write(
    `LumenSight inference worker failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
