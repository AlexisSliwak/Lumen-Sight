import {spawn} from 'node:child_process';
import {stat} from 'node:fs/promises';
import type {InferenceSession, Tensor} from 'onnxruntime-node';
import {sha256File} from './inference.js';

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

interface DepthAnythingSession {
  readonly inputNames: readonly string[];
  run(feeds: Readonly<Record<string, Tensor>>): Promise<
    Readonly<Record<string, Tensor>>
  >;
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
  readonly #session: DepthAnythingSession;
  readonly #inputName: string;
  readonly #tensorFactory: typeof Tensor;

  private constructor(
    session: DepthAnythingSession,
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
  ): Promise<DepthAnythingV2SmallInference> {
    await verifyDepthAnythingArtifact(modelPath, expectedSha256);
    const runtime = await import('onnxruntime-node');
    const session = await runtime.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
    });
    const inputName = session.inputNames[0];
    if (!inputName) {
      throw new Error('Depth Anything V2 Small exposes no input tensor.');
    }
    return new DepthAnythingV2SmallInference(
      session as InferenceSession,
      runtime.Tensor,
      inputName,
    );
  }

  async infer(frame: DecodedRgbFrame): Promise<RelativeInverseDepth> {
    const input = prepareDepthAnythingInput(frame);
    const tensor = new this.#tensorFactory(
      'float32',
      input,
      [1, 3, DEPTH_ANYTHING_INPUT_SIZE, DEPTH_ANYTHING_INPUT_SIZE],
    );
    try {
      const output = await this.#session.run({[this.#inputName]: tensor});
      return decodeDepthAnythingOutput(
        output as unknown as Readonly<Record<string, TensorLike>>,
      );
    } finally {
      input.fill(0);
    }
  }
}

export function prepareDepthAnythingInput(
  frame: DecodedRgbFrame,
): Float32Array {
  validateRgb(frame.width, frame.height, frame.rgb);
  const size = DEPTH_ANYTHING_INPUT_SIZE;
  const pixels = size * size;
  const result = new Float32Array(pixels * 3);
  const mean = [0.485, 0.456, 0.406] as const;
  const standardDeviation = [0.229, 0.224, 0.225] as const;
  for (let y = 0; y < size; y += 1) {
    const sourceY = ((y + 0.5) * frame.height) / size - 0.5;
    for (let x = 0; x < size; x += 1) {
      const sourceX = ((x + 0.5) * frame.width) / size - 0.5;
      const target = y * size + x;
      for (let channel = 0; channel < 3; channel += 1) {
        const value = bicubicRgb(
          frame.rgb,
          frame.width,
          frame.height,
          sourceX,
          sourceY,
          channel,
        ) / 255;
        result[channel * pixels + target] =
          (value - mean[channel]!) / standardDeviation[channel]!;
      }
    }
  }
  return result;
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
    child.stdin.end(encoded);
    const code = await new Promise<number>((resolvePromise, reject) => {
      child.once('error', reject);
      child.once('close', (value) => resolvePromise(value ?? 1));
    }).finally(() => clearTimeout(timer));
    if (code !== 0 || overflow || bytes !== expectedBytes) {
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
  readonly decoded: DecodedRgbFrame;
  readonly inverseDepth: RelativeInverseDepth;
  readonly luma: Float32Array;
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
    const prepared: PreparedFrame[] = [];
    let inferenceFailure = false;
    for (const frame of selected) {
      let pose: CameraPose;
      let intrinsics: Intrinsics;
      try {
        pose = cameraPose(frame.transformColumnMajor);
        intrinsics = cameraIntrinsics(frame.intrinsicsColumnMajor);
      } catch {
        continue;
      }
      try {
        const decoded = await this.#decoder.decode(
          frame.encodedRgb,
          frame.width,
          frame.height,
        );
        const inverseDepth = await this.#inference.infer(decoded);
        validateRelativeDepth(inverseDepth);
        prepared.push({
          source: frame,
          decoded,
          inverseDepth,
          luma: rgbToLuma(decoded),
          pose,
          intrinsics,
        });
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
      const depthMeters = new Float32Array(frame.inverseDepth.values.length);
      let valid = 0;
      for (let index = 0; index < depthMeters.length; index += 1) {
        const inverse = frame.inverseDepth.values[index]!;
        const depth = scaleMeters / inverse;
        if (
          Number.isFinite(depth) &&
          depth >= MIN_METRIC_DEPTH &&
          depth <= MAX_METRIC_DEPTH
        ) {
          depthMeters[index] = depth;
          valid += 1;
        } else {
          depthMeters[index] = Number.NaN;
        }
      }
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

function estimateScale(
  source: PreparedFrame,
  target: PreparedFrame,
): ScaleAttempt {
  const sourceTexture = standardDeviation(source.luma);
  const targetTexture = standardDeviation(target.luma);
  if (
    sourceTexture < MIN_LUMA_STANDARD_DEVIATION ||
    targetTexture < MIN_LUMA_STANDARD_DEVIATION
  ) {
    return {failure: 'photometric'};
  }
  const candidates: Array<ScaleEstimate & {readonly index: number}> = [];
  const scaleCount = 57;
  const minimumScale = 0.08;
  const maximumScale = 32;
  for (let index = 0; index < scaleCount; index += 1) {
    const fraction = index / (scaleCount - 1);
    const scaleMeters =
      minimumScale * Math.pow(maximumScale / minimumScale, fraction);
    const score = photometricScore(source, target, scaleMeters);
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

function photometricScore(
  source: PreparedFrame,
  target: PreparedFrame,
  scaleMeters: number,
): Omit<ScaleEstimate, 'scaleMeters'> | undefined {
  const depth = source.inverseDepth;
  const stepX = Math.max(1, Math.floor(depth.width / 20));
  const stepY = Math.max(1, Math.floor(depth.height / 15));
  let error = 0;
  let samples = 0;
  let potential = 0;
  for (let y = stepY; y < depth.height - stepY; y += stepY) {
    for (let x = stepX; x < depth.width - stepX; x += stepX) {
      const inverse = depth.values[y * depth.width + x]!;
      if (!Number.isFinite(inverse) || inverse <= 1e-6) continue;
      potential += 1;
      const metricDepth = scaleMeters / inverse;
      if (
        metricDepth < MIN_METRIC_DEPTH ||
        metricDepth > MAX_METRIC_DEPTH
      ) {
        continue;
      }
      const sourceX =
        ((x + 0.5) * source.decoded.width) / depth.width - 0.5;
      const sourceY =
        ((y + 0.5) * source.decoded.height) / depth.height - 0.5;
      const projected = projectBetweenViews(
        sourceX,
        sourceY,
        metricDepth,
        source.pose,
        source.intrinsics,
        target.pose,
        target.intrinsics,
      );
      if (!projected) continue;
      const sourceLuma = bilinearScalar(
        source.luma,
        source.decoded.width,
        source.decoded.height,
        sourceX,
        sourceY,
      );
      const targetLuma = bilinearScalar(
        target.luma,
        target.decoded.width,
        target.decoded.height,
        projected[0],
        projected[1],
      );
      if (sourceLuma === undefined || targetLuma === undefined) continue;
      error += Math.abs(sourceLuma - targetLuma);
      samples += 1;
    }
  }
  if (samples === 0 || potential === 0) return undefined;
  return {
    error: error / samples,
    validSamples: samples,
    validFraction: samples / potential,
  };
}

function projectBetweenViews(
  pixelX: number,
  pixelY: number,
  depthMeters: number,
  sourcePose: CameraPose,
  sourceIntrinsics: Intrinsics,
  targetPose: CameraPose,
  targetIntrinsics: Intrinsics,
): readonly [number, number] | undefined {
  const cameraPoint: readonly [number, number, number] = [
    ((pixelX - sourceIntrinsics.cx) / sourceIntrinsics.fx) * depthMeters,
    -((pixelY - sourceIntrinsics.cy) / sourceIntrinsics.fy) * depthMeters,
    -depthMeters,
  ];
  const rotated = multiplyRotation(sourcePose.rotation, cameraPoint);
  const world: readonly [number, number, number] = [
    rotated[0] + sourcePose.translation[0],
    rotated[1] + sourcePose.translation[1],
    rotated[2] + sourcePose.translation[2],
  ];
  const relative: readonly [number, number, number] = [
    world[0] - targetPose.translation[0],
    world[1] - targetPose.translation[1],
    world[2] - targetPose.translation[2],
  ];
  const targetCamera = multiplyRotationTranspose(
    targetPose.rotation,
    relative,
  );
  const forward = -targetCamera[2];
  if (!Number.isFinite(forward) || forward <= MIN_METRIC_DEPTH) {
    return undefined;
  }
  const x =
    targetIntrinsics.fx * (targetCamera[0] / forward) +
    targetIntrinsics.cx;
  const y =
    targetIntrinsics.fy * (-targetCamera[1] / forward) +
    targetIntrinsics.cy;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return [x, y];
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
      if (
        baseline < MIN_BASELINE_METERS ||
        baseline > MAX_BASELINE_METERS
      ) {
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
    translation: [transform[12]!, transform[13]!, transform[14]!],
  };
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

function rgbToLuma(frame: DecodedRgbFrame): Float32Array {
  validateRgb(frame.width, frame.height, frame.rgb);
  const result = new Float32Array(frame.width * frame.height);
  for (let index = 0; index < result.length; index += 1) {
    const offset = index * 3;
    result[index] =
      (
        0.2126 * frame.rgb[offset]! +
        0.7152 * frame.rgb[offset + 1]! +
        0.0722 * frame.rgb[offset + 2]!
      ) / 255;
  }
  return result;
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

function standardDeviation(values: Float32Array): number {
  let sum = 0;
  let sumSquared = 0;
  for (const value of values) {
    sum += value;
    sumSquared += value * value;
  }
  const mean = sum / values.length;
  return Math.sqrt(Math.max(0, sumSquared / values.length - mean * mean));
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

function bicubicRgb(
  rgb: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  channel: number,
): number {
  const baseX = Math.floor(x);
  const baseY = Math.floor(y);
  let sum = 0;
  let weightSum = 0;
  for (let row = -1; row <= 2; row += 1) {
    const sourceY = Math.max(0, Math.min(height - 1, baseY + row));
    const weightY = cubicWeight(y - (baseY + row));
    for (let column = -1; column <= 2; column += 1) {
      const sourceX = Math.max(0, Math.min(width - 1, baseX + column));
      const weight = weightY * cubicWeight(x - (baseX + column));
      sum += rgb[(sourceY * width + sourceX) * 3 + channel]! * weight;
      weightSum += weight;
    }
  }
  return Math.max(0, Math.min(255, sum / weightSum));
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

function multiplyRotation(
  rotation: CameraPose['rotation'],
  point: readonly [number, number, number],
): readonly [number, number, number] {
  return [
    rotation[0] * point[0] + rotation[1] * point[1] + rotation[2] * point[2],
    rotation[3] * point[0] + rotation[4] * point[1] + rotation[5] * point[2],
    rotation[6] * point[0] + rotation[7] * point[1] + rotation[8] * point[2],
  ];
}

function multiplyRotationTranspose(
  rotation: CameraPose['rotation'],
  point: readonly [number, number, number],
): readonly [number, number, number] {
  return [
    rotation[0] * point[0] + rotation[3] * point[1] + rotation[6] * point[2],
    rotation[1] * point[0] + rotation[4] * point[1] + rotation[7] * point[2],
    rotation[2] * point[0] + rotation[5] * point[1] + rotation[8] * point[2],
  ];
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
