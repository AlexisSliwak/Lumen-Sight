import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {availableParallelism} from 'node:os';
import type {InferenceSession, Tensor} from 'onnxruntime-node';
import type {PoseDetection, PoseKeypoint, RawVideoFrame} from '../types.js';

export const RTMO_INPUT_EXTENT = 640;
export const RTMO_SCORE_THRESHOLD = 0.05;

export interface PoseInference {
  infer(frame: RawVideoFrame): Promise<readonly PoseDetection[]>;
}

export interface RtmoOptions {
  readonly modelPath: string;
  readonly expectedSha256: string;
  readonly inputName?: string;
}

interface InputPool {
  readonly idle: Float32Array[];
  trimPending: boolean;
}

function releaseInput(pool: InputPool, input: Float32Array): void {
  input.fill(0);
  // Keep at most 9.375 MiB idle per session. Overflow runs never wait for a slot.
  if (pool.idle.length >= 2) return;
  pool.idle.push(input);
  if (pool.trimPending) return;
  // One fixed sweep also releases surplus buffers while another camera stays busy.
  pool.trimPending = true;
  setTimeout(() => {
    pool.idle.length = 0;
    pool.trimPending = false;
  }, 30_000).unref();
}

export async function sha256File(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

export async function verifyModel(
  path: string,
  expectedSha256: string,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/iu.test(expectedSha256)) {
    throw new Error('Expected model SHA-256 must contain exactly 64 hexadecimal characters.');
  }
  const actual = await sha256File(path);
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(`Pose model SHA-256 mismatch (expected ${expectedSha256}, got ${actual}).`);
  }
  return actual;
}

export class RtmoInference implements PoseInference {
  readonly #session: InferenceSession;
  readonly #inputName: string;
  readonly #tensorFactory: typeof Tensor;
  readonly #inputs: InputPool = {idle: [], trimPending: false};

  private constructor(
    session: InferenceSession,
    tensorFactory: typeof Tensor,
    inputName: string,
  ) {
    this.#session = session;
    this.#tensorFactory = tensorFactory;
    this.#inputName = inputName;
  }

  static async create(options: RtmoOptions): Promise<RtmoInference> {
    await verifyModel(options.modelPath, options.expectedSha256);
    const runtime = await import('onnxruntime-node');
    const session = await runtime.InferenceSession.create(options.modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      // A host-sized pool can starve the decoder and control loop under a CPU quota.
      intraOpNumThreads: Math.min(4, availableParallelism()),
    });
    const inputName = options.inputName ?? session.inputNames[0];
    if (!inputName) throw new Error('RTMO model exposes no input tensor.');
    return new RtmoInference(session, runtime.Tensor, inputName);
  }

  async infer(frame: RawVideoFrame): Promise<readonly PoseDetection[]> {
    if (
      frame.width !== RTMO_INPUT_EXTENT ||
      frame.height !== RTMO_INPUT_EXTENT
    ) {
      throw new Error('RTMO inference requires one 640x640 RGB frame.');
    }
    checkRgbLength(frame.rgb, frame.width, frame.height);
    const input = this.#inputs.idle.pop() ?? new Float32Array(frame.rgb.length);
    try {
      writeRtmoInput(frame.rgb, input);
      const tensor = new this.#tensorFactory(
        'float32',
        input,
        [1, 3, frame.height, frame.width],
      );
      const outputs = await this.#session.run({[this.#inputName]: tensor});
      return decodeRtmoOutputs(
        outputs as unknown as Readonly<Record<string, TensorLike>>,
      );
    } finally {
      releaseInput(this.#inputs, input);
    }
  }
}

/**
 * The reviewed MMPose SDK pipeline declares mean=0, std=1 and to_rgb=false.
 * FFmpeg deliberately emits RGB24, so convert RGB interleaved bytes to the
 * model's BGR planar float input without scaling away the 0..255 range.
 */
export function prepareRtmoInput(
  rgb: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  checkRgbLength(rgb, width, height);
  const result = new Float32Array(rgb.length);
  writeRtmoInput(rgb, result);
  return result;
}

function checkRgbLength(rgb: Uint8Array, width: number, height: number): void {
  if (rgb.length !== width * height * 3) {
    throw new Error('RGB frame byte length does not match its dimensions.');
  }
}

function writeRtmoInput(rgb: Uint8Array, result: Float32Array): void {
  const pixels = result.length / 3;
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const source = pixel * 3;
    result[pixel] = rgb[source + 2] ?? 0;
    result[pixels + pixel] = rgb[source + 1] ?? 0;
    result[pixels * 2 + pixel] = rgb[source] ?? 0;
  }
}

interface TensorLike {
  readonly dims: readonly number[];
  readonly data: ArrayLike<number | bigint | string>;
}

/** The pinned SDK emits input-image pixels, including fractional border coordinates. */
export function decodeRtmoOutputs(
  outputs: Readonly<Record<string, TensorLike>>,
): PoseDetection[] {
  const tensors = Object.values(outputs);
  const combined = tensors.find((tensor) => {
    const stride = tensor.dims.at(-1) ?? 0;
    return stride >= 11 && (stride - 5) % 3 === 0;
  });
  if (combined) return decodeCombined(combined);

  const boxes = tensors.find((tensor) => {
    const stride = tensor.dims.at(-1) ?? 0;
    return stride === 5 || stride === 6;
  });
  const keypoints = tensors.find((tensor) => {
    const stride = tensor.dims.at(-1) ?? 0;
    return (
      (stride >= 9 && stride % 3 === 0) ||
      (stride === 3 && tensor.dims.length >= 3)
    );
  });
  if (!boxes || !keypoints) {
    throw new Error('Unsupported RTMO output tensor layout.');
  }
  return decodeSplit(boxes, keypoints);
}

function decodeCombined(
  tensor: TensorLike,
): PoseDetection[] {
  const stride = tensor.dims.at(-1) ?? 0;
  const data = tensor.data;
  const detections: PoseDetection[] = [];
  for (let offset = 0; offset + stride <= data.length; offset += stride) {
    const score = Number(data[offset + 4]);
    if (!Number.isFinite(score) || score < RTMO_SCORE_THRESHOLD) continue;
    const keypoints: PoseKeypoint[] = [];
    for (let index = offset + 5; index + 2 < offset + stride; index += 3) {
      keypoints.push({
        x: Number(data[index]),
        y: Number(data[index + 1]),
        confidence: Number(data[index + 2]),
      });
    }
    detections.push({
      score,
      bounds: [
        Number(data[offset]),
        Number(data[offset + 1]),
        Number(data[offset + 2]),
        Number(data[offset + 3]),
      ],
      keypoints,
    });
  }
  return detections;
}

function decodeSplit(
  boxes: TensorLike,
  keypoints: TensorLike,
): PoseDetection[] {
  const boxStride = boxes.dims.at(-1) ?? 0;
  // Filter scores before materializing keypoints; keep tensor buffers in place.
  const boxData = boxes.data;
  const keypointData = keypoints.data;
  const boxCount = Math.floor(boxData.length / boxStride);
  const keypointStride = boxCount > 0
    ? Math.floor(keypointData.length / boxCount)
    : 0;
  if (keypointStride < 3 || keypointStride % 3 !== 0) {
    throw new Error('RTMO keypoint output does not contain x/y/confidence triples.');
  }
  const count = Math.min(boxCount, Math.floor(keypointData.length / keypointStride));
  const result: PoseDetection[] = [];
  for (let row = 0; row < count; row += 1) {
    const boxOffset = row * boxStride;
    const keypointOffset = row * keypointStride;
    const score = Number(boxData[boxOffset + 4]);
    if (!Number.isFinite(score) || score < RTMO_SCORE_THRESHOLD) continue;
    const points: PoseKeypoint[] = [];
    for (let index = 0; index + 2 < keypointStride; index += 3) {
      points.push({
        x: Number(keypointData[keypointOffset + index]),
        y: Number(keypointData[keypointOffset + index + 1]),
        confidence: Number(keypointData[keypointOffset + index + 2]),
      });
    }
    result.push({
      score,
      bounds: [
        Number(boxData[boxOffset]),
        Number(boxData[boxOffset + 1]),
        Number(boxData[boxOffset + 2]),
        Number(boxData[boxOffset + 3]),
      ],
      keypoints: points,
    });
  }
  return result;
}
