import {spawn} from 'node:child_process';
import {stat} from 'node:fs/promises';
import {availableParallelism} from 'node:os';
import type {Tensor} from 'onnxruntime-node';
import {sha256File} from './inference.js';
import {InputPool} from './input-pool.js';
import {OnnxSession, type ExecutionProvider} from './onnx-providers.js';

export const DEPTH_ANYTHING_V2_SMALL_SHA256 =
  'd2b11a11c1d4a12b47608fa65a17ee9a4c605b55ee1730c8e3b526304f2562be';
export const DEPTH_ANYTHING_V2_SMALL_BYTES = 99_373_606;
export const DEPTH_ANYTHING_INPUT_SIZE = 518;

const MAX_RGB_PIXELS = 12 * 1024 * 1024;
const MAX_ENCODED_RGB_BYTES = 16 * 1024 * 1024;
const MAX_FALLBACK_FRAMES = 32;
const MIN_POSE_CONFIDENCE = 0.8;
const MIN_BASELINE_METERS = 0.15;
const MAX_BASELINE_METERS = 3.0;
const MIN_VALID_SAMPLES = 48;
const MIN_VALID_SAMPLE_FRACTION = 0.30;
const MIN_LUMA_STANDARD_DEVIATION = 0.035;
const MAX_PHOTOMETRIC_ERROR = 0.12;
const MIN_SCALE_SEPARATION = 0.004;
const MIN_METRIC_DEPTH = 0.05;
const MAX_METRIC_DEPTH = 30.0;

export interface DecodedRgbFrame {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

export interface RelativeInverseDepth {
  readonly kind: 'relative_inverse_depth';
  readonly width: number;
  readonly height: number;
  readonly values: Float32Array;
}

export interface RelativeDepthInference {
  infer(frame: DecodedRgbFrame): Promise<RelativeInverseDepth>;
}

export interface RgbImageDecoder {
  decode(
    encoded: Uint8Array,
    width: number,
    height: number,
  ): Promise<DecodedRgbFrame>;
}

export interface RgbFallbackFrame {
  readonly frameId: string;
  readonly frameSequence: number;
  readonly timestampNs: number;
  readonly width: number;
  readonly height: number;
  readonly encodedRgb: Uint8Array;
  readonly poseConfidence: number;
  readonly transformColumnMajor: readonly number[];
  readonly intrinsicsColumnMajor: readonly number[];
}

export interface MetricFallbackFrame {
  readonly frameId: string;
  readonly frameSequence: number;
  readonly timestampNs: number;
  readonly rgbWidth: number;
  readonly rgbHeight: number;
  readonly depthWidth: number;
  readonly depthHeight: number;
  readonly poseConfidence: number;
  readonly transformColumnMajor: readonly number[];
  readonly intrinsicsColumnMajor: readonly number[];
  readonly depthMeters: Float32Array;
  readonly scaleMeters: number;
  readonly photometricError: number;
}

export interface RgbFallbackResult {
  readonly frames: readonly MetricFallbackFrame[];
  readonly reasons: readonly string[];
}

interface TensorLike {
  readonly dims: readonly number[];
  readonly data: ArrayLike<number | bigint | string>;
}

export async function verifyDepthAnythingArtifact(
  path: string,
  expectedSha256 = DEPTH_ANYTHING_V2_SMALL_SHA256,
  expectedBytes = DEPTH_ANYTHING_V2_SMALL_BYTES,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/iu.test(expectedSha256)) {
    throw new Error(
      'Expected Depth Anything SHA-256 must contain exactly 64 hexadecimal characters.',
    );
  }
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
    throw new Error('Expected Depth Anything artifact size is invalid.');
  }
  const information = await stat(path);
  if (!information.isFile() || information.size !== expectedBytes) {
    throw new Error(
      `Depth Anything V2 Small artifact size mismatch ` +
      `(expected ${expectedBytes}, got ${information.size}).`,
    );
  }
  const actual = await sha256File(path);
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `Depth Anything V2 Small SHA-256 mismatch ` +
      `(expected ${expectedSha256}, got ${actual}).`,
    );
  }
  return actual;
}

export class DepthAnythingV2SmallInference implements RelativeDepthInference {
  readonly #session: OnnxSession;
  readonly #inputName: string;
  readonly #tensorFactory: typeof Tensor;
  readonly #inputs = new InputPool(DEPTH_ANYTHING_INPUT_SIZE * DEPTH_ANYTHING_INPUT_SIZE * 3);

  private constructor(
    session: OnnxSession,
    tensorFactory: typeof Tensor,
    inputName: string,
  ) {
    this.#session = session;
    this.#tensorFactory = tensorFactory;
    this.#inputName = inputName;
  }

  static async create(
    modelPath: string,
    expectedSha256 = DEPTH_ANYTHING_V2_SMALL_SHA256,
    providers?: readonly ExecutionProvider[],
  ): Promise<DepthAnythingV2SmallInference> {
    await verifyDepthAnythingArtifact(modelPath, expectedSha256);
    const runtime = await import('onnxruntime-node');
    const session = await OnnxSession.create(runtime, modelPath, {
      graphOptimizationLevel: 'all',
      // Mapping shares the host with live camera inference and lighting.
      intraOpNumThreads: Math.min(4, availableParallelism()),
      interOpNumThreads: 1,
    }, providers);
    const inputName = session.inputNames[0];
    if (!inputName) {
      throw new Error('Depth Anything V2 Small exposes no input tensor.');
    }
    return new DepthAnythingV2SmallInference(session, runtime.Tensor, inputName);
  }

  /** Run once at startup, so GPU compilation cannot stall lighting during a pass. */
  async warmUp(): Promise<void> {
    const input = this.#inputs.acquire();
    try {
      await this.#session.warmUp({[this.#inputName]: this.#tensor(input)});
    } finally {
      this.#inputs.release(input);
    }
  }

  #tensor(input: Float32Array): Tensor {
    return new this.#tensorFactory(
      'float32',
      input,
      [1, 3, DEPTH_ANYTHING_INPUT_SIZE, DEPTH_ANYTHING_INPUT_SIZE],
    );
  }

  async infer(frame: DecodedRgbFrame): Promise<RelativeInverseDepth> {
    validateRgb(frame.width, frame.height, frame.rgb);
    const input = this.#inputs.acquire();
    try {
      writeDepthAnythingInput(frame, input);
      const output = await this.#session.run({[this.#inputName]: this.#tensor(input)});
      return decodeDepthAnythingOutput(
        output as unknown as Readonly<Record<string, TensorLike>>,
      );
    } finally {
      this.#inputs.release(input);
    }
  }
}

export function prepareDepthAnythingInput(
  frame: DecodedRgbFrame,
): Float32Array {
  validateRgb(frame.width, frame.height, frame.rgb);
  const result = new Float32Array(DEPTH_ANYTHING_INPUT_SIZE * DEPTH_ANYTHING_INPUT_SIZE * 3);
  writeDepthAnythingInput(frame, result);
  return result;
}

const channelMean = [0.485, 0.456, 0.406] as const;
const channelDeviation = [0.229, 0.224, 0.225] as const;

function normalizeChannel(value: number, channel: 0 | 1 | 2): number {
  return (Math.max(0, Math.min(255, value)) / 255 - channelMean[channel]) / channelDeviation[channel];
}

// A frame already at the model size samples each pixel with weight one.
let identityLevels: readonly Float32Array[] | undefined;

function writeUnscaledInput(rgb: Uint8Array, result: Float32Array): void {
  identityLevels ??= ([0, 1, 2] as const).map(channel =>
    Float32Array.from({length: 256}, (_, value) => normalizeChannel(value, channel)));
  const pixels = result.length / 3;
  for (let channel = 0; channel < 3; channel += 1) {
    const levels = identityLevels[channel]!;
    const offset = channel * pixels;
    for (let index = 0, source = channel; index < pixels; index += 1, source += 3) {
      result[offset + index] = levels[rgb[source]!]!;
    }
  }
}

// Two-pass sums differ from the reviewed 4x4 sums by less than 1e-13 after
// normalization. Outside this margin both must round to the same Float32.
const ROUNDING_MARGIN = 1e-12;

/** Separable form of the reviewed cubic resize, with identical Float32 output. */
function writeDepthAnythingInput({width, height, rgb}: DecodedRgbFrame, result: Float32Array): void {
  const size = DEPTH_ANYTHING_INPUT_SIZE;
  if (width === size && height === size) return writeUnscaledInput(rgb, result);
  const horizontal = cubicTaps(width);
  const vertical = cubicTaps(height);
  // Neighbouring output rows share source rows. Four slots hold every row in use.
  const rows = [0, 1, 2, 3].map(() => new Float64Array(size * 3));
  const loaded = [-1, -1, -1, -1];
  const resizedRow = (index: number): Float64Array => {
    const slot = index & 3;
    const row = rows[slot]!;
    if (loaded[slot] !== index) {
      loaded[slot] = index;
      resizeRow(rgb, index * width * 3, horizontal, row);
    }
    return row;
  };
  const planeSize = size * size;
  const plane1 = planeSize;
  const plane2 = planeSize * 2;
  for (let y = 0; y < size; y += 1) {
    const tap = y * 4;
    const first = resizedRow(vertical.indices[tap]!);
    const second = resizedRow(vertical.indices[tap + 1]!);
    const third = resizedRow(vertical.indices[tap + 2]!);
    const fourth = resizedRow(vertical.indices[tap + 3]!);
    const rowStart = y * size;
    const undecidedMask = blendRowsRgb(
      first, second, third, fourth, vertical.normalized, tap, result,
      rowStart, plane1 + rowStart, plane2 + rowStart,
    );
    if (undecidedMask === 0) continue;
    for (const channel of [0, 1, 2] as const) {
      if ((undecidedMask & (1 << channel)) === 0) continue;
      const start = channel * planeSize + rowStart;
      for (let x = 0; x < size; x += 1) {
        if (Number.isNaN(result[start + x])) {
          result[start + x] = sampleReference(rgb, width, horizontal, vertical, x, y, channel);
        }
      }
    }
  }
}

function resizeRow(rgb: Uint8Array, start: number, taps: CubicTaps, row: Float64Array): void {
  const {indices, normalized} = taps;
  for (let tap = 0, target = 0; target < row.length; tap += 4, target += 3) {
    const a = start + indices[tap]! * 3;
    const b = start + indices[tap + 1]! * 3;
    const c = start + indices[tap + 2]! * 3;
    const d = start + indices[tap + 3]! * 3;
    const wa = normalized[tap]!;
    const wb = normalized[tap + 1]!;
    const wc = normalized[tap + 2]!;
    const wd = normalized[tap + 3]!;
    row[target] = rgb[a]! * wa + rgb[b]! * wb + rgb[c]! * wc + rgb[d]! * wd;
    row[target + 1] = rgb[a + 1]! * wa + rgb[b + 1]! * wb + rgb[c + 1]! * wc + rgb[d + 1]! * wd;
    row[target + 2] = rgb[a + 2]! * wa + rgb[b + 2]! * wb + rgb[c + 2]! * wc + rgb[d + 2]! * wd;
  }
}

const SCALE_0 = 1 / (255 * channelDeviation[0]);
const SHIFT_0 = channelMean[0] / channelDeviation[0];
const SCALE_1 = 1 / (255 * channelDeviation[1]);
const SHIFT_1 = channelMean[1] / channelDeviation[1];
const SCALE_2 = 1 / (255 * channelDeviation[2]);
const SHIFT_2 = channelMean[2] / channelDeviation[2];

/** Fused 3-channel vertical cubic blend. Writes NaN and sets a channel bit
 * where the rounding margin cannot decide a value. */
function blendRowsRgb(
  first: Float64Array, second: Float64Array, third: Float64Array, fourth: Float64Array,
  weights: Float64Array, tap: number, result: Float32Array,
  start0: number, start1: number, start2: number,
): number {
  const wa = weights[tap]!;
  const wb = weights[tap + 1]!;
  const wc = weights[tap + 2]!;
  const wd = weights[tap + 3]!;
  let undecidedMask = 0;
  const len = first.length;
  for (let source = 0, x = 0; source < len; source += 3, x += 1) {
    const sum0 = first[source]! * wa + second[source]! * wb + third[source]! * wc + fourth[source]! * wd;
    const clamped0 = sum0 < 0 ? 0 : sum0 > 255 ? 255 : sum0;
    const val0 = clamped0 * SCALE_0 - SHIFT_0;
    const r0 = Math.fround(val0 - ROUNDING_MARGIN);
    if (r0 === Math.fround(val0 + ROUNDING_MARGIN)) {
      result[start0 + x] = r0;
    } else {
      result[start0 + x] = Number.NaN;
      undecidedMask |= 1;
    }

    const s1 = source + 1;
    const sum1 = first[s1]! * wa + second[s1]! * wb + third[s1]! * wc + fourth[s1]! * wd;
    const clamped1 = sum1 < 0 ? 0 : sum1 > 255 ? 255 : sum1;
    const val1 = clamped1 * SCALE_1 - SHIFT_1;
    const r1 = Math.fround(val1 - ROUNDING_MARGIN);
    if (r1 === Math.fround(val1 + ROUNDING_MARGIN)) {
      result[start1 + x] = r1;
    } else {
      result[start1 + x] = Number.NaN;
      undecidedMask |= 2;
    }

    const s2 = source + 2;
    const sum2 = first[s2]! * wa + second[s2]! * wb + third[s2]! * wc + fourth[s2]! * wd;
    const clamped2 = sum2 < 0 ? 0 : sum2 > 255 ? 255 : sum2;
    const val2 = clamped2 * SCALE_2 - SHIFT_2;
    const r2 = Math.fround(val2 - ROUNDING_MARGIN);
    if (r2 === Math.fround(val2 + ROUNDING_MARGIN)) {
      result[start2 + x] = r2;
    } else {
      result[start2 + x] = Number.NaN;
      undecidedMask |= 4;
    }
  }
  return undecidedMask;
}

/** The reviewed accumulation order, for values on a Float32 rounding boundary. */
function sampleReference(
  rgb: Uint8Array, width: number, horizontal: CubicTaps, vertical: CubicTaps,
  x: number, y: number, channel: 0 | 1 | 2,
): number {
  let sum = 0;
  let weightSum = 0;
  for (let row = y * 4; row < y * 4 + 4; row += 1) {
    for (let column = x * 4; column < x * 4 + 4; column += 1) {
      const weight = vertical.weights[row]! * horizontal.weights[column]!;
      sum += rgb[(vertical.indices[row]! * width + horizontal.indices[column]!) * 3 + channel]! * weight;
      weightSum += weight;
    }
  }
  return normalizeChannel(sum / weightSum, channel);
}

export function decodeDepthAnythingOutput(
  outputs: Readonly<Record<string, TensorLike>>,
): RelativeInverseDepth {
  const expected = DEPTH_ANYTHING_INPUT_SIZE * DEPTH_ANYTHING_INPUT_SIZE;
  const tensor = Object.values(outputs).find((candidate) => {
    const dimensions = candidate.dims;
    return (
      (
        dimensions.length === 3 &&
        dimensions[0] === 1 &&
        dimensions[1] === DEPTH_ANYTHING_INPUT_SIZE &&
        dimensions[2] === DEPTH_ANYTHING_INPUT_SIZE
      ) ||
      (
        dimensions.length === 4 &&
        dimensions[0] === 1 &&
        dimensions[1] === 1 &&
        dimensions[2] === DEPTH_ANYTHING_INPUT_SIZE &&
        dimensions[3] === DEPTH_ANYTHING_INPUT_SIZE
      )
    );
  });
  if (!tensor || tensor.data.length !== expected) {
    throw new Error(
      'Depth Anything V2 Small output must be exactly 1x518x518.',
    );
  }
  const values = new Float32Array(expected);
  let positive = 0;
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < expected; index += 1) {
    const value = Number(tensor.data[index]);
    if (!Number.isFinite(value)) {
      throw new Error('Depth Anything V2 Small returned a non-finite value.');
    }
    if (value > 1e-6) {
      values[index] = value;
      positive += 1;
      minimum = Math.min(minimum, value);
      maximum = Math.max(maximum, value);
    } else {
      values[index] = Number.NaN;
    }
  }
  if (
    positive < Math.floor(expected * 0.95) ||
    !Number.isFinite(minimum) ||
    maximum - minimum < 1e-6
  ) {
    throw new Error(
      'Depth Anything V2 Small returned a degenerate relative-depth map.',
    );
  }
  return {
    kind: 'relative_inverse_depth',
    width: DEPTH_ANYTHING_INPUT_SIZE,
    height: DEPTH_ANYTHING_INPUT_SIZE,
    values,
  };
}

export class FfmpegJpegDecoder implements RgbImageDecoder {
  readonly #executable: string;
  readonly #argumentsPrefix: readonly string[];

  constructor(
    executable = 'ffmpeg',
    argumentsPrefix: readonly string[] = [],
  ) {
    this.#executable = executable;
    this.#argumentsPrefix = [...argumentsPrefix];
  }

  async decode(
    encoded: Uint8Array,
    width: number,
    height: number,
  ): Promise<DecodedRgbFrame> {
    validateDimensions(width, height);
    if (encoded.byteLength === 0 || encoded.byteLength > MAX_ENCODED_RGB_BYTES) {
      throw new Error('Encoded mapping RGB frame exceeds its byte bound.');
    }
    const expectedBytes = width * height * 3;
    const child = spawn(
      this.#executable,
      [
        ...this.#argumentsPrefix,
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '1',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        `scale=${width}:${height}:flags=bicubic`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        'pipe:1',
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflow = false;
    let inputError = false;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > expectedBytes) {
        overflow = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4096);
    });
    const timer = setTimeout(() => child.kill(), 15_000);
    timer.unref();
    child.stdin.on('error', () => {
      inputError = true;
      child.kill();
    });
    child.stdin.end(encoded);
    const code = await new Promise<number>((resolvePromise, reject) => {
      child.once('error', reject);
      child.once('close', (value) => resolvePromise(value ?? 1));
    }).finally(() => clearTimeout(timer));
    if (code !== 0 || overflow || inputError || bytes !== expectedBytes) {
      throw new Error(
        `FFmpeg could not decode the bounded mapping JPEG${
          stderr.trim() ? `: ${stderr.trim()}` : '.'
        }`,
      );
    }
    return {
      width,
      height,
      rgb: Buffer.concat(chunks, expectedBytes),
    };
  }
}

interface PreparedFrame {
  readonly source: RgbFallbackFrame;
  readonly decoded: Pick<DecodedRgbFrame, 'width' | 'height'>;
  readonly inverseDepth: RelativeInverseDepth;
  readonly luma: Float32Array;
  texture?: number;
  samples?: ScaleSamples;
  readonly pose: CameraPose;
  readonly intrinsics: Intrinsics;
}

interface CameraPose {
  readonly rotation: readonly [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
  readonly translation: readonly [number, number, number];
}

interface Intrinsics {
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
}

interface ScaleEstimate {
  readonly scaleMeters: number;
  readonly error: number;
  readonly validSamples: number;
  readonly validFraction: number;
}

interface ScaleAttempt {
  readonly estimate?: ScaleEstimate;
  readonly failure?: 'photometric' | 'scale_quality';
}

export class RgbOnlyDepthFallback {
  readonly #decoder: RgbImageDecoder;
  readonly #inference: RelativeDepthInference;

  constructor(
    decoder: RgbImageDecoder,
    inference: RelativeDepthInference,
  ) {
    this.#decoder = decoder;
    this.#inference = inference;
  }

  async reconstruct(
    frames: readonly RgbFallbackFrame[],
  ): Promise<RgbFallbackResult> {
    const qualified = frames.filter((frame) => {
      return (
        frame.poseConfidence >= MIN_POSE_CONFIDENCE &&
        frame.poseConfidence <= 1 &&
        frame.transformColumnMajor.length === 16 &&
        frame.intrinsicsColumnMajor.length === 9 &&
        frame.transformColumnMajor.every(Number.isFinite) &&
        frame.intrinsicsColumnMajor.every(Number.isFinite)
      );
    });
    if (qualified.length < 2) {
      return {frames: [], reasons: ['rgb_pose_quality_insufficient']};
    }
    const selected = evenlyBoundedFrames(qualified, MAX_FALLBACK_FRAMES);
    const parsedFrames: Array<{
      readonly frame: RgbFallbackFrame;
      readonly pose: CameraPose;
      readonly intrinsics: Intrinsics;
    }> = [];
    for (const frame of selected) {
      try {
        parsedFrames.push({
          frame,
          pose: cameraPose(frame.transformColumnMajor),
          intrinsics: cameraIntrinsics(frame.intrinsicsColumnMajor),
        });
      } catch {
        continue;
      }
    }
    const canHaveBaseline = selected.length <= 2 || hasPotentialBaseline(selected);
    const prepared: PreparedFrame[] = [];
    let inferenceFailure = false;
    let nextDecode: Promise<DecodedRgbFrame> | undefined;
    for (let i = 0; i < parsedFrames.length; i += 1) {
      const {frame, pose, intrinsics} = parsedFrames[i]!;
      const decodePromise = nextDecode ?? this.#decoder.decode(
        frame.encodedRgb,
        frame.width,
        frame.height,
      );
      nextDecode = undefined;
      try {
        const decoded = await decodePromise;
        // Overlap decoding of frame i+1 with Depth Anything inference on frame i
        // whenever we know the early-exit after two frames will not stop the loop.
        const nextEntry = parsedFrames[i + 1];
        if (nextEntry && (canHaveBaseline || prepared.length === 0)) {
          nextDecode = this.#decoder.decode(
            nextEntry.frame.encodedRgb,
            nextEntry.frame.width,
            nextEntry.frame.height,
          );
          // Prevent unhandled rejection if inference throws before nextDecode is awaited.
          nextDecode.catch(() => undefined);
        }
        const inverseDepth = await this.#inference.infer(decoded);
        validateRelativeDepth(inverseDepth);
        const {luma, texture} = rgbToLumaWithTexture(decoded);
        prepared.push({
          source: frame,
          decoded: {width: decoded.width, height: decoded.height},
          inverseDepth,
          luma,
          texture,
          pose,
          intrinsics,
        });
        // Two usable images distinguish lack of parallax from decode/model failure.
        // If no selected camera positions can form a pair, more inference cannot help.
        if (prepared.length === 2 && !canHaveBaseline) break;
      } catch {
        inferenceFailure = true;
      }
    }
    if (prepared.length < 2) {
      return {
        frames: [],
        reasons: [
          inferenceFailure
            ? 'rgb_depth_inference_failed'
            : 'rgb_pose_quality_insufficient',
        ],
      };
    }

    const baselines = translatedPairs(prepared);
    if (baselines.length === 0) {
      return {frames: [], reasons: ['rgb_multiview_baseline_insufficient']};
    }

    const accepted = new Map<PreparedFrame, ScaleEstimate[]>();
    let sawPhotometricFailure = false;
    let sawScaleFailure = false;
    for (const [first, second] of baselines) {
      const forward = estimateScale(first, second);
      const reverse = estimateScale(second, first);
      if (!forward.estimate || !reverse.estimate) {
        if (
          forward.failure === 'scale_quality' ||
          reverse.failure === 'scale_quality'
        ) {
          sawScaleFailure = true;
        } else {
          sawPhotometricFailure = true;
        }
        continue;
      }
      const forwardMedian = medianMetricDepth(
        first.inverseDepth.values,
        forward.estimate.scaleMeters,
      );
      const reverseMedian = medianMetricDepth(
        second.inverseDepth.values,
        reverse.estimate.scaleMeters,
      );
      const ratio =
        Math.max(forwardMedian, reverseMedian) /
        Math.max(1e-6, Math.min(forwardMedian, reverseMedian));
      if (!Number.isFinite(ratio) || ratio > 4) {
        sawScaleFailure = true;
        continue;
      }
      appendEstimate(accepted, first, forward.estimate);
      appendEstimate(accepted, second, reverse.estimate);
    }

    if (accepted.size < 2) {
      return {
        frames: [],
        reasons: [
          sawScaleFailure
            ? 'rgb_multiview_scale_quality_failed'
            : sawPhotometricFailure
              ? 'rgb_photometric_consistency_failed'
              : 'rgb_multiview_scale_unavailable',
        ],
      };
    }

    const result: MetricFallbackFrame[] = [];
    for (const frame of prepared) {
      const estimates = accepted.get(frame);
      if (!estimates?.length) continue;
      const scaleMeters = median(estimates.map((value) => value.scaleMeters));
      const photometricError = median(estimates.map((value) => value.error));
      const {depthMeters, valid} = metricDepth(frame.inverseDepth.values, scaleMeters);
      if (valid < Math.floor(depthMeters.length * 0.75)) continue;
      result.push({
        frameId: frame.source.frameId,
        frameSequence: frame.source.frameSequence,
        timestampNs: frame.source.timestampNs,
        rgbWidth: frame.source.width,
        rgbHeight: frame.source.height,
        depthWidth: frame.inverseDepth.width,
        depthHeight: frame.inverseDepth.height,
        poseConfidence: frame.source.poseConfidence,
        transformColumnMajor: frame.source.transformColumnMajor,
        intrinsicsColumnMajor: frame.source.intrinsicsColumnMajor,
        depthMeters,
        scaleMeters,
        photometricError,
      });
    }
    if (result.length < 2) {
      return {
        frames: [],
        reasons: ['rgb_multiview_scale_quality_failed'],
      };
    }
    return {frames: result, reasons: []};
  }
}

function metricDepth(inverseDepth: Float32Array, scaleMeters: number) {
  const depthMeters = new Float32Array(inverseDepth.length);
  let valid = 0;
  for (let index = 0; index < depthMeters.length; index += 1) {
    const depth = scaleMeters / inverseDepth[index]!;
    // NaN fails both comparisons.
    if (depth >= MIN_METRIC_DEPTH && depth <= MAX_METRIC_DEPTH) {
      depthMeters[index] = depth;
      valid += 1;
    } else {
      depthMeters[index] = Number.NaN;
    }
  }
  return {depthMeters, valid};
}

function estimateScale(
  source: PreparedFrame,
  target: PreparedFrame,
): ScaleAttempt {
  if (
    frameTexture(source) < MIN_LUMA_STANDARD_DEVIATION ||
    frameTexture(target) < MIN_LUMA_STANDARD_DEVIATION
  ) {
    return {failure: 'photometric'};
  }
  const candidates: Array<ScaleEstimate & {readonly index: number}> = [];
  const samples = source.samples ?? (source.samples = scaleSamples(source));
  const scaleCount = 57;
  const minimumScale = 0.08;
  const maximumScale = 32;
  for (let index = 0; index < scaleCount; index += 1) {
    const fraction = index / (scaleCount - 1);
    const scaleMeters =
      minimumScale * Math.pow(maximumScale / minimumScale, fraction);
    const score = photometricScore(samples, target, scaleMeters);
    if (score) candidates.push({...score, scaleMeters, index});
  }
  candidates.sort((left, right) => {
    if (left.error !== right.error) return left.error - right.error;
    return left.scaleMeters - right.scaleMeters;
  });
  const best = candidates[0];
  if (
    !best ||
    best.validSamples < MIN_VALID_SAMPLES ||
    best.validFraction < MIN_VALID_SAMPLE_FRACTION ||
    best.error > MAX_PHOTOMETRIC_ERROR
  ) {
    return {failure: 'photometric'};
  }
  if (best.index <= 1 || best.index >= scaleCount - 2) {
    return {failure: 'scale_quality'};
  }
  const separated = candidates.find(
    (value) => Math.abs(value.index - best.index) >= 3,
  );
  if (
    !separated ||
    separated.error - best.error < MIN_SCALE_SEPARATION
  ) {
    return {failure: 'scale_quality'};
  }
  return {estimate: best};
}

/** Source pixels that every candidate scale projects into the target view. */
interface ScaleSamples {
  readonly source: CameraPose;
  readonly potential: number;
  readonly count: number;
  readonly inverseDepths: Float64Array;
  readonly raysX: Float64Array;
  readonly raysY: Float64Array;
  readonly lumas: Float64Array;
}

function scaleSamples(source: PreparedFrame): ScaleSamples {
  const depth = source.inverseDepth;
  const {width, height} = source.decoded;
  const {fx, fy, cx, cy} = source.intrinsics;
  const stepX = Math.max(1, Math.floor(depth.width / 20));
  const stepY = Math.max(1, Math.floor(depth.height / 15));
  const capacity = Math.ceil(depth.width / stepX) * Math.ceil(depth.height / stepY);
  const inverseDepths = new Float64Array(capacity);
  const raysX = new Float64Array(capacity);
  const raysY = new Float64Array(capacity);
  const lumas = new Float64Array(capacity);
  let potential = 0;
  let count = 0;
  for (let y = stepY; y < depth.height - stepY; y += stepY) {
    for (let x = stepX; x < depth.width - stepX; x += stepX) {
      const inverse = depth.values[y * depth.width + x]!;
      if (!Number.isFinite(inverse) || inverse <= 1e-6) continue;
      potential += 1;
      const pixelX = ((x + 0.5) * width) / depth.width - 0.5;
      const pixelY = ((y + 0.5) * height) / depth.height - 0.5;
      const luma = bilinearScalar(source.luma, width, height, pixelX, pixelY);
      if (luma === undefined) continue;
      inverseDepths[count] = inverse;
      raysX[count] = (pixelX - cx) / fx;
      raysY[count] = -((pixelY - cy) / fy);
      lumas[count] = luma;
      count += 1;
    }
  }
  return {source: source.pose, potential, count, inverseDepths, raysX, raysY, lumas};
}

function photometricScore(
  samples: ScaleSamples,
  target: PreparedFrame,
  scaleMeters: number,
): Omit<ScaleEstimate, 'scaleMeters'> | undefined {
  const {inverseDepths, raysX, raysY, lumas} = samples;
  const [r0, r1, r2, r3, r4, r5, r6, r7, r8] = samples.source.rotation;
  const [sourceX, sourceY, sourceZ] = samples.source.translation;
  const [t0, t1, t2, t3, t4, t5, t6, t7, t8] = target.pose.rotation;
  const [targetX, targetY, targetZ] = target.pose.translation;
  const {fx, fy, cx, cy} = target.intrinsics;
  const {width, height} = target.decoded;
  let error = 0;
  let valid = 0;
  for (let index = 0; index < samples.count; index += 1) {
    const depth = scaleMeters / inverseDepths[index]!;
    if (depth < MIN_METRIC_DEPTH || depth > MAX_METRIC_DEPTH) continue;
    // Go through world coordinates in the reviewed order. Combining the two
    // rotations beforehand would change the last bits of the accepted error.
    const cameraX = raysX[index]! * depth;
    const cameraY = raysY[index]! * depth;
    const cameraZ = -depth;
    const x = r0 * cameraX + r1 * cameraY + r2 * cameraZ + sourceX - targetX;
    const y = r3 * cameraX + r4 * cameraY + r5 * cameraZ + sourceY - targetY;
    const z = r6 * cameraX + r7 * cameraY + r8 * cameraZ + sourceZ - targetZ;
    const forward = -(t2 * x + t5 * y + t8 * z);
    if (!Number.isFinite(forward) || forward <= MIN_METRIC_DEPTH) continue;
    const projectedX = fx * ((t0 * x + t3 * y + t6 * z) / forward) + cx;
    const projectedY = fy * (-(t1 * x + t4 * y + t7 * z) / forward) + cy;
    if (!Number.isFinite(projectedX) || !Number.isFinite(projectedY)) continue;
    const luma = bilinearScalar(target.luma, width, height, projectedX, projectedY);
    if (luma === undefined) continue;
    error += Math.abs(lumas[index]! - luma);
    valid += 1;
  }
  if (valid === 0) return undefined;
  return {
    error: error / valid,
    validSamples: valid,
    validFraction: valid / samples.potential,
  };
}

function isUsableBaseline(meters: number): boolean {
  return meters >= MIN_BASELINE_METERS && meters <= MAX_BASELINE_METERS;
}

function hasPotentialBaseline(frames: readonly RgbFallbackFrame[]): boolean {
  const origins = frames.map((frame) => cameraTranslation(frame.transformColumnMajor));
  return origins.some((first, index) =>
    origins.some((second, other) => other > index && isUsableBaseline(distance(first, second))));
}

function translatedPairs(
  frames: readonly PreparedFrame[],
): Array<readonly [PreparedFrame, PreparedFrame]> {
  const candidates: Array<{
    readonly first: PreparedFrame;
    readonly second: PreparedFrame;
    readonly sequenceGap: number;
    readonly baseline: number;
  }> = [];
  for (let firstIndex = 0; firstIndex < frames.length; firstIndex += 1) {
    for (
      let secondIndex = firstIndex + 1;
      secondIndex < frames.length;
      secondIndex += 1
    ) {
      const first = frames[firstIndex]!;
      const second = frames[secondIndex]!;
      const baseline = distance(
        first.pose.translation,
        second.pose.translation,
      );
      if (!isUsableBaseline(baseline)) {
        continue;
      }
      candidates.push({
        first,
        second,
        sequenceGap: Math.abs(
          first.source.frameSequence - second.source.frameSequence,
        ),
        baseline,
      });
    }
  }
  candidates.sort((left, right) => {
    if (left.sequenceGap !== right.sequenceGap) {
      return left.sequenceGap - right.sequenceGap;
    }
    if (left.baseline !== right.baseline) {
      return left.baseline - right.baseline;
    }
    return left.first.source.frameSequence - right.first.source.frameSequence;
  });
  const result: Array<readonly [PreparedFrame, PreparedFrame]> = [];
  const useCount = new Map<PreparedFrame, number>();
  for (const candidate of candidates) {
    if (
      (useCount.get(candidate.first) ?? 0) >= 2 ||
      (useCount.get(candidate.second) ?? 0) >= 2
    ) {
      continue;
    }
    result.push([candidate.first, candidate.second]);
    useCount.set(candidate.first, (useCount.get(candidate.first) ?? 0) + 1);
    useCount.set(candidate.second, (useCount.get(candidate.second) ?? 0) + 1);
  }
  return result;
}

function cameraPose(transform: readonly number[]): CameraPose {
  if (
    transform.length !== 16 ||
    !transform.every(Number.isFinite) ||
    Math.abs(transform[3]!) > 1e-5 ||
    Math.abs(transform[7]!) > 1e-5 ||
    Math.abs(transform[11]!) > 1e-5 ||
    Math.abs(transform[15]! - 1) > 1e-5
  ) {
    throw new Error('RGB fallback camera pose is not a finite rigid transform.');
  }
  const rotation = [
    transform[0]!, transform[4]!, transform[8]!,
    transform[1]!, transform[5]!, transform[9]!,
    transform[2]!, transform[6]!, transform[10]!,
  ] as const;
  const rowNorms = [
    Math.hypot(rotation[0], rotation[1], rotation[2]),
    Math.hypot(rotation[3], rotation[4], rotation[5]),
    Math.hypot(rotation[6], rotation[7], rotation[8]),
  ];
  const rowDots = [
    rotation[0] * rotation[3] +
      rotation[1] * rotation[4] +
      rotation[2] * rotation[5],
    rotation[0] * rotation[6] +
      rotation[1] * rotation[7] +
      rotation[2] * rotation[8],
    rotation[3] * rotation[6] +
      rotation[4] * rotation[7] +
      rotation[5] * rotation[8],
  ];
  const determinant =
    rotation[0] * (
      rotation[4] * rotation[8] - rotation[5] * rotation[7]
    ) -
    rotation[1] * (
      rotation[3] * rotation[8] - rotation[5] * rotation[6]
    ) +
    rotation[2] * (
      rotation[3] * rotation[7] - rotation[4] * rotation[6]
    );
  if (
    rowNorms.some((value) => Math.abs(value - 1) > 0.02) ||
    rowDots.some((value) => Math.abs(value) > 0.02) ||
    Math.abs(determinant - 1) > 0.03
  ) {
    throw new Error('RGB fallback camera rotation is not normalized.');
  }
  return {
    rotation,
    translation: cameraTranslation(transform),
  };
}

function cameraTranslation(transform: readonly number[]): CameraPose['translation'] {
  return [transform[12]!, transform[13]!, transform[14]!];
}

function cameraIntrinsics(values: readonly number[]): Intrinsics {
  if (values.length !== 9 || !values.every(Number.isFinite)) {
    throw new Error('RGB fallback intrinsics are invalid.');
  }
  const result = {
    fx: values[0]!,
    fy: values[4]!,
    cx: values[6]!,
    cy: values[7]!,
  };
  if (
    result.fx <= 0 ||
    result.fy <= 0 ||
    result.cx < 0 ||
    result.cy < 0
  ) {
    throw new Error('RGB fallback intrinsics are not physically valid.');
  }
  return result;
}

function rgbToLumaWithTexture(frame: DecodedRgbFrame): {
  readonly luma: Float32Array;
  readonly texture: number;
} {
  validateRgb(frame.width, frame.height, frame.rgb);
  const {rgb} = frame;
  const count = frame.width * frame.height;
  const luma = new Float32Array(count);
  let sum = 0;
  let sumSquared = 0;
  const inv255 = 1 / 255;
  for (let index = 0, offset = 0; index < count; index += 1, offset += 3) {
    // Round to Float32 before accumulating so texture matches Float32Array reads bit-for-bit.
    const v = Math.fround(
      (0.2126 * rgb[offset]! + 0.7152 * rgb[offset + 1]! + 0.0722 * rgb[offset + 2]!) * inv255,
    );
    luma[index] = v;
    sum += v;
    sumSquared += v * v;
  }
  const mean = sum / count;
  const texture = Math.sqrt(Math.max(0, sumSquared / count - mean * mean));
  return {luma, texture};
}

function validateRgb(
  width: number,
  height: number,
  rgb: Uint8Array,
): void {
  validateDimensions(width, height);
  if (rgb.byteLength !== width * height * 3) {
    throw new Error('Decoded mapping RGB byte length does not match dimensions.');
  }
}

function validateDimensions(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 16 ||
    height < 16 ||
    width * height > MAX_RGB_PIXELS
  ) {
    throw new Error('Mapping RGB dimensions exceed the inference bound.');
  }
}

function validateRelativeDepth(depth: RelativeInverseDepth): void {
  if (
    depth.kind !== 'relative_inverse_depth' ||
    !Number.isSafeInteger(depth.width) ||
    !Number.isSafeInteger(depth.height) ||
    depth.width < 16 ||
    depth.height < 16 ||
    depth.width * depth.height > 1024 * 1024 ||
    depth.values.length !== depth.width * depth.height
  ) {
    throw new Error('Relative-depth inference output exceeds its bound.');
  }
}

function evenlyBoundedFrames<T>(
  frames: readonly T[],
  maximum: number,
): T[] {
  if (frames.length <= maximum) return [...frames];
  const selected: T[] = [];
  for (let index = 0; index < maximum; index += 1) {
    const source = Math.round((index * (frames.length - 1)) / (maximum - 1));
    selected.push(frames[source]!);
  }
  return selected;
}

function appendEstimate(
  estimates: Map<PreparedFrame, ScaleEstimate[]>,
  frame: PreparedFrame,
  estimate: ScaleEstimate,
): void {
  const current = estimates.get(frame) ?? [];
  current.push(estimate);
  estimates.set(frame, current);
}

function medianMetricDepth(
  inverseDepth: Float32Array,
  scaleMeters: number,
): number {
  const values: number[] = [];
  const step = Math.max(1, Math.floor(inverseDepth.length / 2048));
  for (let index = 0; index < inverseDepth.length; index += step) {
    const inverse = inverseDepth[index]!;
    const value = scaleMeters / inverse;
    if (
      Number.isFinite(value) &&
      value >= MIN_METRIC_DEPTH &&
      value <= MAX_METRIC_DEPTH
    ) {
      values.push(value);
    }
  }
  return median(values);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

function frameTexture(frame: PreparedFrame): number {
  // Zero is a cached result too; stationary frames never need this scan.
  if (frame.texture !== undefined) {
    return frame.texture;
  }
  const values = frame.luma;
  let sum = 0;
  let sumSquared = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    sum += value;
    sumSquared += value * value;
  }
  const mean = sum / values.length;
  frame.texture = Math.sqrt(Math.max(0, sumSquared / values.length - mean * mean));
  return frame.texture;
}

function bilinearScalar(
  values: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number | undefined {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) {
    return undefined;
  }
  const left = Math.floor(x);
  const top = Math.floor(y);
  const right = Math.min(width - 1, left + 1);
  const bottom = Math.min(height - 1, top + 1);
  const fractionX = x - left;
  const fractionY = y - top;
  const topValue =
    values[top * width + left]! * (1 - fractionX) +
    values[top * width + right]! * fractionX;
  const bottomValue =
    values[bottom * width + left]! * (1 - fractionX) +
    values[bottom * width + right]! * fractionX;
  return topValue * (1 - fractionY) + bottomValue * fractionY;
}

/** Four source positions and weights for each model input position. */
interface CubicTaps {
  readonly indices: Int32Array;
  readonly weights: Float64Array;
  /** The same weights scaled to sum to one. */
  readonly normalized: Float64Array;
}

const MAX_CACHED_TAPS = 16;
const cachedTaps = new Map<number, CubicTaps>();

function cubicTaps(extent: number): CubicTaps {
  const cached = cachedTaps.get(extent);
  if (cached) return cached;
  const outputExtent = DEPTH_ANYTHING_INPUT_SIZE;
  const indices = new Int32Array(outputExtent * 4);
  const weights = new Float64Array(outputExtent * 4);
  const normalized = new Float64Array(outputExtent * 4);
  for (let index = 0; index < outputExtent; index += 1) {
    const coordinate = ((index + 0.5) * extent) / outputExtent - 0.5;
    const base = Math.floor(coordinate);
    let sum = 0;
    for (let tap = 0; tap < 4; tap += 1) {
      const source = base + tap - 1;
      const weight = cubicWeight(coordinate - source);
      indices[index * 4 + tap] = Math.max(0, Math.min(extent - 1, source));
      weights[index * 4 + tap] = weight;
      sum += weight;
    }
    for (let tap = index * 4; tap < index * 4 + 4; tap += 1) normalized[tap] = weights[tap]! / sum;
  }
  // Captures reuse one or two sizes. Drop the oldest beyond a small bound.
  if (cachedTaps.size >= MAX_CACHED_TAPS) {
    for (const oldest of cachedTaps.keys()) {
      cachedTaps.delete(oldest);
      break;
    }
  }
  const taps = {indices, weights, normalized};
  cachedTaps.set(extent, taps);
  return taps;
}

function cubicWeight(value: number): number {
  const absolute = Math.abs(value);
  // Match OpenCV INTER_CUBIC's Keys coefficient used by the reviewed
  // exporter reference instead of relying on a platform image library.
  const coefficient = -0.75;
  if (absolute <= 1) {
    return (
      (coefficient + 2) * absolute ** 3 -
      (coefficient + 3) * absolute ** 2 +
      1
    );
  }
  if (absolute < 2) {
    return (
      coefficient * absolute ** 3 -
      5 * coefficient * absolute ** 2 +
      8 * coefficient * absolute -
      4 * coefficient
    );
  }
  return 0;
}

function distance(
  first: readonly [number, number, number],
  second: readonly [number, number, number],
): number {
  return Math.hypot(
    first[0] - second[0],
    first[1] - second[1],
    first[2] - second[2],
  );
}
